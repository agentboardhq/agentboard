"""Direct conversation host. No legacy listener imports, queue changes or scheduler.

Each configured worker retains its own account home and workspace. A new App Server
thread belongs only to this host. Board credentials never enter the model process.
"""
import argparse
import datetime
import errno
import math
import json
import os
import pathlib
import queue
import re
import signal
import socket
import ssl
import subprocess
import threading
import time
import tomllib
import urllib.error
import urllib.request
import uuid


IDLE_RETRY_DELAYS = (1, 2, 4, 8, 15, 30)


class RecoveryCancelled(Exception):
    pass


class ExecutionLimitReached(RuntimeError):
    pass


class StopConfirmationTimedOut(RuntimeError):
    pass


def transient_board_error(error):
    # TLS, identity, fencing and protocol failures require inspection, not a loop
    # that makes broken configuration look like a temporarily unavailable board.
    if isinstance(error, urllib.error.HTTPError):
        return error.code in (408, 429, 500, 502, 503, 504)
    reason = error.reason if isinstance(error, urllib.error.URLError) else error
    if isinstance(reason, ssl.SSLError):
        return False
    if isinstance(reason, socket.gaierror):
        return reason.errno == socket.EAI_AGAIN
    return isinstance(reason, (TimeoutError, ConnectionError)) or (
        isinstance(reason, OSError) and reason.errno in (
            errno.ECONNREFUSED, errno.ECONNRESET, errno.ECONNABORTED,
            errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ETIMEDOUT, errno.EPIPE))


def failure_diagnostic(error, stage, retries_exhausted=False):
    # Exception text, HTTP bodies and even custom type names can carry private
    # input. Only protocol numbers and this fixed vocabulary reach operators.
    stage = stage if stage in ("startup", "idle", "active") else "unknown stage"
    if isinstance(error, ExecutionLimitReached):
        label = "Execution time limit reached (30 minutes)"
        detail = "Inspect partial work in the workspace before explicitly resuming."
    elif isinstance(error, StopConfirmationTimedOut):
        label = "Stop confirmation timed out"
        detail = "The host did not receive stop confirmation within 15 seconds. Inspect partial work in the workspace before explicitly resuming."
    elif isinstance(error, urllib.error.HTTPError):
        code = error.code if type(error.code) is int and 100 <= error.code <= 599 else None
        label = "HTTP " + str(code) if code is not None else "HTTP failure"
        if code in (401, 403):
            detail = "Authorization rejected. Verify the configured worker identity, credential validity and board permissions; no permissions were changed."
        elif code == 409:
            detail = "Board conflict. Another host may own this worker, or another state conflict occurred. Check active host ownership and board state before restarting; ownership is not confirmed by HTTP 409 alone."
        elif transient_board_error(error):
            detail = "Temporary board HTTP failure. Check board availability and connectivity before restarting."
        else:
            detail = "Board request rejected. Check board configuration and host/board protocol compatibility before restarting."
    else:
        reason = error.reason if isinstance(error, urllib.error.URLError) else error
        if isinstance(reason, ssl.SSLError):
            label, detail = "TLS failure", "Verify the board certificate and TLS configuration; do not disable certificate verification."
        elif transient_board_error(error):
            label, detail = "Network failure", "Check board availability, networking and DNS before restarting."
        elif isinstance(reason, socket.gaierror):
            label, detail = "DNS failure", "Verify the configured board hostname and DNS configuration before restarting."
        elif isinstance(error, (ValueError, TypeError, KeyError)):
            label, detail = "Protocol/configuration failure", "Check host/board/App Server compatibility and local configuration before restarting."
        else:
            label, detail = "Host failure", "Inspect local host, board and App Server state before restarting."
    retry_note = " Bounded idle/startup retries exhausted." if retries_exhausted else ""
    active_note = " Inspect workspace changes before resending work." if stage == "active" else ""
    return f"Host stopped during {stage}: {label}. {detail}{retry_note} No automatic dispatch retry.{active_note}"


BOARD_TOOLS = ['whoami', 'list_agents', 'read_wiki_bundle', 'read_wiki_page', 'list_tasks',
    'read_task', 'claim_task', 'heartbeat_task', 'release_task',
    'complete_task', 'create_task', 'update_task', 'set_task_paths', 'post_message', 'read_messages', 'list_channels']

DIRECT_INSTRUCTIONS = """You are the direct workspace assistant in AgentBoard. Work on the user's request in the configured workspace. Show concise progress and results. Ask for clarification when needed. Do not manage legacy workers, their state, credentials or scheduling. Do not deploy or publish unless the current user explicitly requests it. Never expose credentials or private reasoning. A completed turn is not acceptance of a board task.
When AgentBoard tools are available, use them to read task references such as #1194 instead of asking the user to paste the task. Before board work, call whoami, list_agents and read_wiki_bundle(path='onboarding'), and follow the board covenant and coordination instructions. Your authenticated identity is the tool's whoami identity. Read the full task and its current permissions before acting. An 'Assigned task' request is dispatched from an authorized board assignment: carry out that task and stream progress into this chat. Keep claims heartbeated during work and report or release unfinished claims before stopping. Never mark a task complete merely because the chat turn ended. The repository, when provisioned, is in the repository subfolder of your workspace. It is your isolated checkout; use it for code work and do not alter another worker's checkout. Declare task paths relative to that checkout. Inspect available files before claiming the repository is missing."""


def board_mcp_settings(config, credential_file):
    # Docker reads the existing per-worker secret file; no bearer value appears in
    # App Server arguments, its inherited environment, or the workspace.
    for key in ('image', 'network', 'url'):
        if not isinstance(config.get(key), str) or not config[key]:
            raise ValueError('boardMcp requires image, network and url')
    value = {'command': 'docker', 'args': ['run', '--rm', '-i', '--network', config['network'],
        '--env-file', str(credential_file), '-e', 'BOARD_URL='+config['url'], config['image']],
        'enabled': True, 'required': True, 'startup_timeout_sec': 30,
        'enabled_tools': BOARD_TOOLS}
    def toml(v):
        if isinstance(v, bool): return str(v).lower()
        return json.dumps(v)
    return 'mcp_servers.agentboard_direct={' + ','.join(k+'='+toml(v) for k,v in value.items()) + '}'


def read_json(path):
    return json.loads(pathlib.Path(path).read_text(encoding="utf-8-sig"))


def save_json(path, value):
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value), encoding="utf-8")
    os.replace(temporary, path)


def scrub(text, secrets=()):
    text = str(text)
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[credential removed]")
    text = re.sub(r"(?i)(Bearer\s+)[A-Za-z0-9._~+/-]{16,}", r"\1[removed]", text)
    text = re.sub(r"\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "[token removed]", text)
    return text[:64000]


def quota_snapshot(value):
    # Publish only bounded allowance windows, never provider identity or credit data.
    windows, seen = [], set()
    buckets = value.get("rateLimitsByLimitId")
    if not isinstance(buckets, dict):
        single = value.get("rateLimits") or {}
        buckets = {single.get("limitId") or "codex": single}
    for key, bucket in list(buckets.items())[:32]:
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}", key) or not isinstance(bucket, dict):
            continue
        for slot in ("primary", "secondary"):
            row = bucket.get(slot) or {}
            if not isinstance(row, dict):
                continue
            duration, used, reset = row.get("windowDurationMins"), row.get("usedPercent"), row.get("resetsAt")
            if type(duration) is not int or not 1 <= duration <= 525600 or type(used) not in (int, float) or not math.isfinite(used) or not 0 <= used <= 100 or (key, duration) in seen:
                continue
            stamp = None
            if type(reset) is int and reset >= 0:
                try:
                    stamp = datetime.datetime.fromtimestamp(reset, datetime.timezone.utc).isoformat().replace("+00:00", "Z")
                except (ValueError, OverflowError, OSError):
                    pass
            if len(windows) < 8:
                windows.append(dict(limitId=key, windowDurationMins=duration, usedPercent=used, resetsAt=stamp))
                seen.add((key, duration))
    return dict(schemaVersion=1, status="available" if windows else "unavailable",
        observedAt=datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"), windows=windows)


class Rpc:
    def __init__(self, command, home, workspace):
        env = dict(os.environ, CODEX_HOME=str(home))
        for key in list(env):
            if key.startswith("BOARD_") or key in ("OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_THREAD_ID"):
                env.pop(key)
        self.process = subprocess.Popen(command, cwd=workspace, env=env, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding="utf-8",
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        self.events = queue.Queue()
        self.pending = {}
        self.serial = 0
        self.lock = threading.Lock()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            for line in self.process.stdout:
                if len(line) > 4_000_000:
                    raise RuntimeError("Oversized App Server message")
                message = json.loads(line)
                if "method" not in message and message.get("id") in self.pending:
                    self.pending[message["id"]].put(message)
                else:
                    self.events.put(message)
        except Exception:
            pass
        finally:
            self.events.put({"method": "host/disconnected"})

    def send(self, message):
        with self.lock:
            self.process.stdin.write(json.dumps(message) + "\n")
            self.process.stdin.flush()

    def call(self, method, params, timeout=30):
        self.serial += 1
        request = self.serial
        result = queue.Queue()
        self.pending[request] = result
        try:
            self.send({"id": request, "method": method, "params": params})
            message = result.get(timeout=timeout)
            if "error" in message:
                # Error strings can contain account paths or provider diagnostics. The UI
                # gets a bounded reason; raw RPC messages are never logged or uploaded.
                raise RuntimeError(str(message["error"].get("message", "App Server request failed"))[:1000])
            return message.get("result", {})
        finally:
            self.pending.pop(request, None)

    def close(self):
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()


class Transcript:
    QUIET_ITEM = "host-public-progress-wait"
    QUIET_SECONDS = 90

    def __init__(self, secrets=(), clock=None):
        self.items = {}
        self.status = "running"
        self.error = None
        self.requests = {}
        self.secrets = secrets
        self.clock = clock or time.monotonic
        self.public_progress_at = self.clock()

    def public_progress(self):
        self.public_progress_at = self.clock()
        self.items.pop(self.QUIET_ITEM, None)

    def quiet_notice(self):
        if self.status != "running" or self.requests:
            self.public_progress()
            return
        if self.clock() - self.public_progress_at < self.QUIET_SECONDS or self.QUIET_ITEM in self.items:
            return
        # An advisory must not evict useful history or exhaust the turn's display
        # budget. Suppress it when full rather than turning silence into a failure.
        if len(self.items) >= 90:
            return
        text = ("No public progress update has arrived for at least 90 seconds. "
                "The assistant may still be processing. You can keep waiting or choose Stop explicitly.")
        try:
            value = self.item(self.QUIET_ITEM, "activity", text, store=False)
        except RuntimeError:
            return
        self.items[self.QUIET_ITEM] = value

    def command_rule(self, request):
        params = request.get("params", {})
        if request.get("method") != "item/commandExecution/requestApproval" or params.get("kind", "command") != "command":
            return None
        if params.get("networkApprovalContext") is not None:
            return None
        proposal = params.get("proposedExecpolicyAmendment")
        if not isinstance(proposal, list) or not 1 <= len(proposal) <= 32:
            return None
        # Match .NET/JavaScript string limits, including supplementary characters,
        # so an advertised native choice always fits the board's wire contract.
        def units(part):
            return len(part.encode("utf-16-le", errors="surrogatepass")) // 2
        if any(not isinstance(part, str) or not part.strip() or units(part) > 1024 or scrub(part, self.secrets) != part for part in proposal):
            return None
        if sum(map(units, proposal)) > 8192:
            return None
        decision = {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": proposal}}
        available = params.get("availableDecisions")
        # The native runtime decides whether a persistent rule is available. Never
        # infer a prefix from command text or broaden an absent capability.
        if not isinstance(available, list) or decision not in available:
            return None
        return list(proposal)

    def item(self, key, kind, text, prompt=None, store=True, rule=None):
        value = {"id": key[:200], "kind": kind, "text": scrub(text, self.secrets), "promptId": prompt}
        if rule is not None:
            value["execpolicyAmendment"] = list(rule)
        changed = self.items.get(key) != value
        if store and changed and key != self.QUIET_ITEM:
            self.items.pop(self.QUIET_ITEM, None)
        if key not in self.items and len(self.items) >= 90:
            # Preserve text and pending user decisions; activity is the expendable part.
            for old, previous_item in list(self.items.items()):
                if previous_item["kind"] == "activity":
                    self.items.pop(old)
                    break
        if len(self.items) >= 100 and key not in self.items:
            raise RuntimeError("Turn exceeded its display limit")
        if sum(len(item["text"]) for old, item in self.items.items() if old not in (key, self.QUIET_ITEM)) + len(value["text"]) > 100000:
            # Keep the last persistable snapshot so the failure itself can be saved.
            raise RuntimeError("Turn exceeded its saved transcript limit")
        encoded = json.dumps([item for old, item in self.items.items() if old not in (key, self.QUIET_ITEM)] + [value], ensure_ascii=True)
        for char in "<>&'+":
            encoded = encoded.replace(char, "\\u%04x" % ord(char))
        if len(encoded) > 450000:
            raise RuntimeError("Turn exceeded its saved transcript byte limit")
        if store:
            self.items[key] = value
            if changed and key != self.QUIET_ITEM:
                self.public_progress()
        return value

    def resolved_item(self, key, outcome):
        # Reuse only the display-safe request, never the raw RPC or user answer.
        # Bound retained context so approvals cannot consume the whole history.
        summary = self.items["request:" + key]["text"]
        if len(summary) > 2000:
            summary = summary[:1999] + "…"
        return self.item("request:" + key, "activity", outcome + "\n\n" + summary, store=False)

    def snapshot(self):
        self.quiet_notice()
        if sum(len(item["text"]) for item in self.items.values()) > 100000:
            raise RuntimeError("Turn exceeded its saved transcript limit")
        return {"status": self.status, "items": list(self.items.values()), "error": self.error}

    def plan(self, params, turn_id):
        # A public plan is advisory progress, never proof that a turn completed or
        # that an outstanding approval was answered. Ignore late/invalid updates.
        if not turn_id or params.get("turnId") != turn_id or self.status not in ("running", "waiting"):
            return
        steps, explanation = params.get("plan"), params.get("explanation")
        if not isinstance(steps, list) or (explanation is not None and not isinstance(explanation, str)):
            return
        labels = {"pending": "Pending", "inProgress": "In progress", "completed": "Completed"}
        visible = steps[:20]
        if any(not isinstance(step, dict) or not isinstance(step.get("step"), str)
               or not isinstance(step.get("status"), str) or step["status"] not in labels for step in visible):
            return

        def brief(text, limit):
            # Scrub before truncating: cutting a token first could expose a prefix
            # that no longer matches the credential. One line keeps labels clear.
            text = " ".join(scrub(text, self.secrets).split())
            return text if len(text) <= limit else text[:limit-1] + "…"

        lines = ["Plan"]
        if explanation:
            lines.append(brief(explanation, 500))
        lines.extend(f"{index}. {labels[step['status']]}: {brief(step['step'], 400)}"
                     for index, step in enumerate(visible, 1))
        if not steps:
            lines.append("No steps reported.")
        if len(steps) > len(visible):
            lines.append("Additional steps omitted from this view.")
        self.item("turn-plan", "activity", "\n".join(lines))

    def event(self, message, thread_id, turn_id):
        method, p = message.get("method", ""), message.get("params", {})
        if method == "host/disconnected":
            raise RuntimeError("App Server disconnected. Inspect the workspace before retrying.")
        if method == "turn/plan/updated" and not isinstance(p, dict):
            return
        if p.get("threadId") != thread_id:
            return
        if p.get("turnId") and turn_id and p["turnId"] != turn_id:
            return
        if method == "turn/completed" and p.get("turn", {}).get("id") and p["turn"]["id"] != turn_id:
            return
        if "id" in message:
            request_id = str(message["id"])
            if method not in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/tool/requestUserInput", "tool/requestUserInput"):
                raise RuntimeError("Unsupported approval/tool request; stopped without granting access: " + method)
            if "request:" + request_id in self.items:
                return
            if method in ("item/commandExecution/requestApproval", "item/fileChange/requestApproval"):
                summary = p.get("command") or p.get("reason") or "Review the proposed file change in activity."
                if p.get("cwd"):
                    summary += "\nWorkspace: " + p["cwd"]
                if p.get("grantRoot"):
                    summary += "\nRequested root: " + p["grantRoot"]
                if p.get("networkApprovalContext"):
                    summary += "\nNetwork: " + json.dumps(p["networkApprovalContext"])
                if p.get("additionalPermissions"):
                    summary += "\nRequested permissions: " + json.dumps(p["additionalPermissions"])
                self.requests[request_id] = message
                self.item("request:" + request_id, "approval", summary, request_id, rule=self.command_rule(message))
            elif method in ("item/tool/requestUserInput", "tool/requestUserInput"):
                questions = p.get("questions", [])
                summary = "\n\n".join(q.get("question", "") + "\n" + "\n".join(o.get("label", "") for o in q.get("options", []) or []) for q in questions)
                self.requests[request_id] = message
                self.item("request:" + request_id, "question", summary, request_id)
            self.status = "waiting"
        elif method == "turn/plan/updated":
            self.plan(p, turn_id)
        elif method == "item/agentMessage/delta":
            key = p.get("itemId", "reply")
            self.item(key, "text", self.items.get(key, {}).get("text", "") + p.get("delta", ""))
        elif method in ("item/started", "item/completed"):
            item = p.get("item", {})
            key, kind = item.get("id", "activity"), item.get("type", "")
            if kind == "agentMessage" and item.get("text") is not None:
                self.item(key, "text", item["text"])
            elif kind in ("commandExecution", "fileChange", "mcpToolCall", "webSearch", "dynamicToolCall"):
                label = {"commandExecution": "Command", "fileChange": "Files", "mcpToolCall": "Tool", "webSearch": "Search", "dynamicToolCall": "Tool"}[kind]
                detail = item.get("command") or item.get("tool") or item.get("query") or ""
                if kind == "fileChange":
                    detail = "\n".join(c.get("path", "") + "\n" + c.get("diff", "")[:4000] for c in item.get("changes", []))
                output = item.get("aggregatedOutput", "")
                self.item(key, "activity", label + ": " + str(detail) + " · " + item.get("status", "working") + ("\n" + output[-4000:] if output else ""))
        elif method == "serverRequest/resolved":
            key = str(p.get("requestId"))
            if key in self.requests:
                self.items["request:" + key] = self.resolved_item(key, "Resolved externally.")
                self.public_progress()
            self.requests.pop(key, None)
            if not self.requests and self.status in ("running", "waiting"):
                self.status = "running"
        elif method == "turn/completed":
            state = p.get("turn", {})
            self.status = state.get("status", "failed")
            if self.status not in ("completed", "interrupted", "failed"):
                self.status = "failed"
            error = state.get("error")
            if error:
                self.error = scrub(error.get("message", "Turn failed"), self.secrets)[:2000]
            self.requests.clear()
        elif method == "error" and not p.get("willRetry", False):
            self.error = scrub(p.get("error", {}).get("message", "Assistant error"), self.secrets)[:2000]

    def answer(self, control, rpc):
        if control.get("action") != "approveRule" and control.get("execpolicyAmendment") is not None:
            return
        key = control.get("promptId")
        request = self.requests.get(key)
        if not request:
            return
        method = request["method"]
        if method.endswith("requestApproval"):
            if control["action"] == "approveRule":
                rule = self.command_rule(request)
                displayed = self.items.get("request:" + key, {}).get("execpolicyAmendment")
                if rule is None or control.get("execpolicyAmendment") != rule or displayed != rule:
                    return
                result = {"decision": {"acceptWithExecpolicyAmendment": {"execpolicy_amendment": rule}}}
            elif control["action"] in ("approve", "decline"):
                result = {"decision": "accept" if control["action"] == "approve" else "decline"}
            else:
                return
        else:
            if control["action"] != "answer":
                return
            questions = request["params"].get("questions", [])
            result = {"answers": {q["id"]: {"answers": [control.get("text", "")]} for q in questions}}
        outcome = {"approve": "Approved once.", "approveRule": "Approved with a remembered command rule requested.", "decline": "Declined.", "answer": "Answer sent."}[control["action"]]
        if control["action"] == "approveRule":
            outcome += "\nCommand prefix: " + json.dumps(rule, ensure_ascii=True)
        # Validate the saved history before granting anything; a failed send must
        # leave the prompt pending rather than claiming a decision was delivered.
        resolved = self.resolved_item(key, outcome)
        rpc.send({"id": request["id"], "result": result})
        self.requests.pop(key, None)
        self.items["request:" + key] = resolved
        self.public_progress()
        self.status = "waiting" if self.requests else "running"


class Worker:
    def __init__(self, entry, executable):
        self.config = read_json(entry["workerConfig"])
        self.agent = self.config["agent_id"]
        self.runner = self.config["runner"]
        self.home = pathlib.Path(self.runner["codex_home"]).resolve()
        self.workspace = pathlib.Path(entry.get("workspace", self.runner["workspace"])).resolve()
        if not self.workspace.is_dir() or not self.home.is_dir():
            raise ValueError("Existing account home and workspace are required")
        self.allowed = entry["allowedPrincipals"]
        self.auto_start_tasks = entry.get("autoStartTasks", False) is True
        if self.auto_start_tasks and not entry.get("boardMcp"):
            raise ValueError("Automatic tasks require the authenticated board connection")
        if not self.allowed or any(not p.startswith(("human:", "agent:", "operator")) for p in self.allowed):
            raise ValueError("An explicit principal allowlist is required")
        credentials = {}
        for line in pathlib.Path(self.config["credential_file"]).read_text(encoding="utf-8-sig").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                credentials[k.strip()] = v.strip().strip('"')
        self.token = credentials[self.config.get("token_env", "BOARD_API_TOKEN")]
        self.url = self.config["board_url"].rstrip("/")
        if not self.url.startswith("https://"):
            raise ValueError("Assistant host requires verified HTTPS")
        self.ssl = ssl.create_default_context(cafile=self.config.get("ca_file"))
        self.state_file = pathlib.Path(entry["stateDirectory"]) / "thread.json"
        self.instance = str(uuid.uuid4())
        self.command = [executable, "app-server", "--stdio"]
        cfg_path = self.home / "config.toml"
        cfg = tomllib.loads(cfg_path.read_text(encoding="utf-8-sig")) if cfg_path.exists() else {}
        # Keep the account's sandbox setup but disable inherited tools that would make
        # a separate direct session also become an old worker or connector agent.
        for name in cfg.get("mcp_servers", {}):
            self.command += ["-c", f'mcp_servers.{name}.enabled=false']
        if entry.get("boardMcp"):
            self.command += ["-c", board_mcp_settings(entry["boardMcp"], self.config["credential_file"])]
        for name in ("hooks", "apps", "remote_plugin", "multi_agent", "memories"):
            self.command += ["-c", f"features.{name}=false"]
        self.command += ["-c", 'web_search="disabled"']
        if os.name == "nt":
            self.command += ["-c", 'windows.sandbox="mxc"']
        # Select a process-local profile; never rewrite the shared account config.
        # Restricted reads keep sibling workspaces and board credentials outside tools.
        for setting in (
            'default_permissions="agentboard-direct"',
            'permissions.agentboard-direct={ filesystem = { ":minimal" = "read", ":workspace_roots" = { "." = "write", ".git" = "read", ".agents" = "read", ".codex" = "read", ".aws" = "read" } }, network = { enabled = false } }',
        ):
            self.command += ["-c", setting]
        self.rpc = None
        self.thread_id = None
        self.turn_id = None
        self.current = None
        self.task_id = None
        self.task_heartbeat_at = 0
        self.transcript = None
        self.handled = set()
        self.connected = False
        self.quota_at = 0

    def api(self, path, payload=None):
        request = urllib.request.Request(self.url + "/api/v1/" + path,
            data=json.dumps(payload).encode() if payload is not None else None,
            headers={"Authorization": "Bearer " + self.token, "Content-Type": "application/json"})
        with urllib.request.urlopen(request, context=self.ssl, timeout=12) as response:
            return json.load(response)

    def idle_board_api(self, path, payload, shutdown):
        self.idle_retries_exhausted = False
        for attempt in range(len(IDLE_RETRY_DELAYS) + 1):
            if shutdown.is_set():
                raise RecoveryCancelled()
            try:
                result = self.api(path, payload)
                if attempt:
                    print(self.agent + ": board connection recovered; dispatch receipts remain authoritative.", flush=True)
                return result
            except Exception as error:
                if self.current or not transient_board_error(error) or attempt == len(IDLE_RETRY_DELAYS):
                    self.idle_retries_exhausted = not self.current and transient_board_error(error) and attempt == len(IDLE_RETRY_DELAYS)
                    raise
                delay = IDLE_RETRY_DELAYS[attempt]
                # Neither exception text nor request data belongs in operational logs:
                # proxies can echo credentials, URLs or private conversation bodies.
                stage = "startup" if path == "whoami" else "idle"
                print(self.agent + f": board temporarily unavailable during {stage}; retry {attempt + 1}/{len(IDLE_RETRY_DELAYS)} in {delay}s. Check board connectivity if this persists.", flush=True)
                if shutdown.wait(delay):
                    raise RecoveryCancelled()

    def connect(self, shutdown=None):
        who = self.idle_board_api("whoami", None, shutdown) if shutdown else self.api("whoami")
        if who.get("agentId") != self.agent:
            raise RuntimeError("Worker credential does not match configured identity")
        self.rpc = Rpc(self.command, self.home, self.workspace)
        self.rpc.call("initialize", {"clientInfo": {"name": "agentboard_assistant", "title": "AgentBoard Assistant", "version": "0.1.0"}, "capabilities": {"experimentalApi": True}})
        self.rpc.send({"method": "initialized"})
        account = self.rpc.call("account/read", {"refreshToken": False})
        self.connected = account.get("account") is not None

    def start(self, work):
        self.current = work["id"]
        self.task_id = work.get("taskId")
        self.task_heartbeat_at = 0
        self.transcript = Transcript((self.token,))
        self.handled = set()
        self.stop_requested = None
        if not work["newlyClaimed"]:
            self.transcript.status = "interrupted"
            self.transcript.error = "Dispatch receipt was uncertain. No automatic replay; inspect the workspace before sending again."
            return
        config = {"model": self.runner["configured_model"], "cwd": str(self.workspace), "approvalPolicy": "on-request", "permissions": "agentboard-direct", "runtimeWorkspaceRoots": [str(self.workspace)], "developerInstructions": DIRECT_INSTRUCTIONS}
        if not self.thread_id:
            saved = read_json(self.state_file) if self.state_file.exists() else None
            if saved:
                if saved.get("workspace") != str(self.workspace) or saved.get("agent") != self.agent:
                    raise RuntimeError("Saved conversation belongs to a different workspace or identity")
                result = self.rpc.call("thread/resume", {**config, "threadId": saved["threadId"], "excludeTurns": True})
            else:
                result = self.rpc.call("thread/start", {**config, "ephemeral": False})
            self.thread_id = result["thread"]["id"]
            save_json(self.state_file, {"agent": self.agent, "workspace": str(self.workspace), "threadId": self.thread_id})
        result = self.rpc.call("turn/start", {"threadId": self.thread_id, "input": [{"type": "text", "text": work["prompt"]}],
            "cwd": str(self.workspace), "approvalPolicy": "on-request", "permissions": "agentboard-direct"})
        self.turn_id = result["turn"]["id"]
        self.started = time.monotonic()
        self.transcript.public_progress()

    def interrupt(self):
        if self.rpc and self.thread_id and self.turn_id:
            try:
                self.rpc.call("turn/interrupt", {"threadId": self.thread_id, "turnId": self.turn_id}, timeout=5)
            except Exception:
                self.rpc.close()
        if self.transcript:
            self.transcript.item("stop", "activity", "Stop requested; waiting for confirmation.")

    def heartbeat_task(self):
        if not self.task_id or time.monotonic() < self.task_heartbeat_at:
            return
        self.task_heartbeat_at = time.monotonic() + 60
        task = self.api("tasks/" + str(self.task_id))
        if task.get("state") == "done" and task.get("closedBy") == self.agent:
            return
        if task.get("assignee") != self.agent or task.get("state") != "claimed":
            raise RuntimeError("Assigned task is no longer held by this assistant")
        self.api("tasks/" + str(self.task_id) + "/heartbeat", {"agent":self.agent,"leaseSeconds":1800})

    def finish_revoked_turn(self):
        self.interrupt()
        deadline = time.monotonic() + 15
        while self.transcript.status in ("running", "waiting"):
            if time.monotonic() >= deadline:
                raise StopConfirmationTimedOut()
            try:
                event = self.rpc.events.get(timeout=1)
            except queue.Empty:
                continue
            self.transcript.event(event, self.thread_id, self.turn_id)
        # The board already recorded the interruption. Never upload a late final
        # snapshot over it, or accept another assignment before the process stopped.
        self.current = self.transcript = self.turn_id = self.task_id = None
        self.quota_at = 0

    def run(self, shutdown):
        stage = "startup"
        try:
            self.connect(shutdown)
            stage = "idle"
            while not shutdown.is_set():
                if not self.current and time.monotonic() >= self.quota_at:
                    self.quota_at = time.monotonic() + 60
                    try:
                        value = self.rpc.call("account/rateLimits/read", {}, timeout=5)
                        self.api("agents/me/worker-usage", quota_snapshot(value))
                    except Exception:
                        # Quota is advisory: failure leaves an explicitly stale report,
                        # without preventing chat or inventing remaining capacity.
                        pass
                if self.rpc:
                    while True:
                        try:
                            event = self.rpc.events.get_nowait()
                        except queue.Empty:
                            break
                        if self.current:
                            self.transcript.event(event, self.thread_id, self.turn_id)
                        elif event.get("method") == "host/disconnected":
                            raise RuntimeError("App Server disconnected")
                payload = {"instanceId": self.instance, "profile": {"workspace": str(self.workspace), "model": self.runner["configured_model"],
                    "connected": self.connected, "allowedPrincipals": self.allowed, "autoStartTasks": self.auto_start_tasks}, "turnId": self.current,
                    "state": self.transcript.snapshot() if self.transcript else None}
                # An idle exchange may already have claimed work before its response
                # was lost. Keep the same instance/payload: newlyClaimed=False then
                # interrupts the uncertain receipt in start(), never replays a turn.
                result = (self.idle_board_api("assistant-sessions/host/exchange", payload, shutdown)
                          if not self.current else self.api("assistant-sessions/host/exchange", payload))
                if self.transcript and self.transcript.status in ("completed", "interrupted", "failed"):
                    self.current = self.transcript = self.turn_id = self.task_id = None
                    self.quota_at = 0
                work = result.get("work")
                if self.current and (not work or work["id"] != self.current):
                    self.finish_revoked_turn()
                    continue
                if work and not self.current:
                    self.start(work)
                if self.current and self.transcript.status in ("running", "waiting"):
                    self.heartbeat_task()
                for row in result.get("controls", []):
                    if row["id"] in self.handled or not self.current:
                        continue
                    self.handled.add(row["id"])
                    control = row["command"]
                    if control["turnId"] != self.current:
                        continue
                    if control["action"] == "stop":
                        self.interrupt()
                        self.stop_requested = time.monotonic()
                    else:
                        self.transcript.answer(control, self.rpc)
                if self.current and self.turn_id:
                    if time.monotonic() - self.started > 1800:
                        self.interrupt()
                        raise ExecutionLimitReached()
                    if getattr(self, "stop_requested", None) and time.monotonic() - self.stop_requested > 15:
                        raise StopConfirmationTimedOut()
                shutdown.wait(1)
        except RecoveryCancelled:
            pass
        except Exception as error:
            diagnostic = failure_diagnostic(error, "active" if self.current else stage,
                getattr(self, "idle_retries_exhausted", False))
            self.interrupt()
            if self.transcript:
                self.transcript.status = "failed"
                self.transcript.error = diagnostic
                try:
                    self.api("assistant-sessions/host/exchange", {"instanceId": self.instance,
                        "profile": {"workspace": str(self.workspace), "model": self.runner["configured_model"], "connected": False, "allowedPrincipals": self.allowed, "autoStartTasks": self.auto_start_tasks},
                        "turnId": self.current, "state": self.transcript.snapshot()})
                except Exception:
                    pass
            print(self.agent + ": " + diagnostic, flush=True)
        finally:
            self.interrupt()
            if self.rpc:
                self.rpc.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    parser.add_argument("--probe", action="store_true", help="Verify account/protocol without creating a thread or model turn")
    args = parser.parse_args()
    config = read_json(args.config)
    workers = [Worker(entry, config["codexExecutable"]) for entry in config["workers"]]
    if len({w.agent for w in workers}) != len(workers):
        raise ValueError("Duplicate worker identity")
    if args.probe:
        for worker in workers:
            try:
                worker.connect()
                print(json.dumps({"agent": worker.agent, "accountConnected": worker.connected, "workspace": str(worker.workspace)}), flush=True)
            finally:
                if worker.rpc:
                    worker.rpc.close()
        return
    shutdown = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: shutdown.set())
    signal.signal(signal.SIGTERM, lambda *_: shutdown.set())
    threads = [threading.Thread(target=w.run, args=(shutdown,), daemon=True) for w in workers]
    for thread in threads:
        thread.start()
    while any(t.is_alive() for t in threads):
        time.sleep(.25)
    for thread in threads:
        thread.join(timeout=10)


if __name__ == "__main__":
    main()
