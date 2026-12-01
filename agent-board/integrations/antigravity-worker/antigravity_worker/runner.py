"""Listener-compatible runner; no board credentials or board writes in the model child."""
from . import contract
import hashlib
from .child import budget_for
import json
import os
from pathlib import Path
import queue
import signal
import socket
import subprocess
import threading
import time
import uuid

from board_listener import exclusive_lock
from codex_runner import CodexRunner
from safe_detail import text


class AntigravityRunner(CodexRunner):
    """Reuse only CodexRunner's version-pinned sanitized record writer/observer.

    All process, protocol, dispatch, status and shutdown methods are replaced.
    No Codex process or account is used. cfg.codex_home is the legacy viewer's
    field name for this worker's private artifact directory.
    """

    def __init__(self, cfg, runtime=None):
        runtime = runtime if runtime is not None else cfg["local_runtime"]
        self.cancelled = False
        self.pending_question = None
        self.permission_requested = False
        self.checkpoint = None
        self.checkpoint_binding = None
        self.cfg = dict(cfg)
        self.runtime = dict(runtime)
        workspace = Path(cfg['workspace']).resolve(strict=True)
        state = Path(cfg['codex_home']).resolve()
        model = Path(runtime['model_path']).resolve(strict=True)
        python = Path(runtime['python']).resolve(strict=True)
        lock = Path(runtime['gpu_lock']).resolve()
        source = Path(__file__).resolve().parent
        if not workspace.is_dir() or not model.is_file() or not python.is_file():
            raise ValueError('Workspace/model/interpreter is invalid.')
        if any(p.is_relative_to(workspace) for p in (state, model, python, lock, source)):
            raise ValueError('Runtime, state, model and GPU lock must be outside the agent workspace.')
        if workspace.is_relative_to(state):
            raise ValueError('Private state must not contain the agent workspace.')
        if cfg.get('mode') not in ('review', 'execute'):
            raise ValueError('Mode must be review or execute.')
        if not cfg.get('authorization', '').strip():
            raise ValueError('Local authorization is required.')
        if type(cfg.get('turn_timeout_seconds')) is not int or not 10 <= cfg['turn_timeout_seconds'] <= 3600:
            raise ValueError('Timeout must be 10..3600 seconds.')
        required = {'python', 'model_path', 'gpu_lock'}
        if not required <= set(runtime) or set(runtime)-required-{'execution_profile','tool_mode'}:
            raise ValueError('Unexpected runtime settings.')
        if 'tool_mode' in runtime:
            if runtime['tool_mode'] != 'review': raise ValueError('Runtime may only restrict tool mode.')
            self.cfg['mode'] = 'review'
        self.execution_profile = runtime.get('execution_profile','smoke')
        self.budget = budget_for(self.execution_profile)
        if cfg['turn_timeout_seconds'] > self.budget['max_seconds']:
            raise ValueError('Timeout exceeds selected local execution profile.')
        self.last_tool_signature, self.repeated_tools = None, 0
        self.cfg.update(workspace=str(workspace), codex_home=str(state))
        self.runtime.update(python=str(python), model_path=str(model), gpu_lock=str(lock))
        state.mkdir(parents=True, exist_ok=True)
        self.process = self.reader = self.job = self.gpu_guard = None
        self.spawned = self.contained = False
        self.live = {}
        self.metadata = {}
        self.thread = self.turn = self.attempt = None
        self.answer = ''
        self.result = None
        self.started = None
        self.events = []
        self.sensitive_items = set()
        self.incoming = queue.Queue(maxsize=128)
        self.reader_stop = threading.Event()

    def start(self, message, attempt, saved_thread=None):
        # A new task receives a fresh conversation. Peer input cannot choose it.
        del saved_thread
        if self.process is not None:
            self.close()
        self.cancelled = False
        self.spawned = self.contained = False
        self.result, self.answer = None, ''
        self.sensitive_items = set()
        self.attempt = str(uuid.UUID(attempt))
        self.last_tool_signature, self.repeated_tools = None, 0
        self.thread, self.turn = str(uuid.uuid4()), str(uuid.uuid4())
        self.metadata = {'harness': 'antigravity', 'producer': 'listener',
                         'attribution': 'worker-turn',
                         'backend': 'gpu', 'executionProfile': self.execution_profile}
        if self.cfg.get('configured_model'):
            self.metadata['configuredModel'] = self.cfg['configured_model']
        self.live = dict(attempt=attempt, status='starting', answer='', items=[],
                         source=message.get('id'), sender=message.get('sender'),
                         request=text(message.get('body', ''), 8000),
                         started_at=time.time(), mode=self.cfg['mode'],
                         scope=text(self.cfg['authorization']), host=socket.gethostname(),
                         thread=self.thread, turn=self.turn,
                         task=message.get('authorized_task', {}).get('id'),
                         label='Request ^' + str(message.get('id', '?')))
        self.publish_live()
        self.gpu_guard = exclusive_lock(self.runtime['gpu_lock'])
        try:
            self.gpu_guard.__enter__()
        except Exception:
            self.gpu_guard = None
            self.save_result('needs-attention')
            raise RuntimeError('GPU slot busy; no model started. Reconcile dispatch before retry.') from None
        try:
            allowed = {'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP',
                       'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMFILES', 'PROGRAMDATA'}
            env = {k: v for k, v in os.environ.items() if k.upper() in allowed}
            env.update(PYTHONUTF8='1', PYTHONIOENCODING='utf-8')
            child = str(Path(__file__).with_name('child.py'))
            # Private operator diagnostics, never served in live telemetry.
            with (Path(self.cfg['codex_home']) / (self.attempt + '.stderr.log')).open('xb') as diagnostics:
                self.process = subprocess.Popen([self.runtime['python'], '-I', '-u', child],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=diagnostics,
                    text=True, encoding='utf-8', env=env, cwd=self.cfg['workspace'],
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
                    start_new_session=os.name != 'nt')
            self.spawned = True
            # Child waits for stdin before importing/starting the SDK. Attach the
            # job first so shutdown kills its entire harness tree, even on failure.
            if os.name == 'nt':
                import win32api
                import win32job
                self.job = win32job.CreateJobObject(None, '')
                info = win32job.QueryInformationJobObject(self.job, win32job.JobObjectExtendedLimitInformation)
                info['BasicLimitInformation']['LimitFlags'] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                win32job.SetInformationJobObject(self.job, win32job.JobObjectExtendedLimitInformation, info)
                handle = win32api.OpenProcess(0x0100 | 0x0001, False, self.process.pid)
                try:
                    win32job.AssignProcessToJobObject(self.job, handle)
                    self.contained = True
                finally:
                    handle.Close()
            self.incoming = queue.Queue(maxsize=128)
            self.reader_stop.clear()
            self.reader = threading.Thread(target=self._read, daemon=True)
            self.reader.start()
            payload = dict(task_outcomes=self.cfg.get('task_outcomes'),
                           scope_planning=self.cfg.get('scope_planning', False),
                           task_paths=self.cfg.get('task_paths'), workspace=self.cfg['workspace'], state=self.cfg['codex_home'],
                           model_path=self.runtime['model_path'], mode=self.cfg['mode'],
                           authorization=self.cfg['authorization'], conversation=self.thread,
                           message=message, timeout=self.cfg['turn_timeout_seconds'],
                           execution_profile=self.execution_profile)
            contract.validate_job(payload)
            payload['message'] = self.restore_context(message)
            self.process.stdin.write(json.dumps(payload) + '\n')
            self.process.stdin.flush()
            self.process.stdin.close()
            self.started = time.monotonic()
            self.live['status'] = 'running'
            self.publish_live()
            return self.thread, self.turn
        except Exception:
            self.close()
            raise

    def _read(self):
        while not self.reader_stop.is_set():
            line = self.process.stdout.readline(262145)
            if not line:
                break
            try:
                event = json.loads(line) if len(line) <= 262144 else {'event': 'failed'}
            except ValueError:
                event = {'event': 'failed'}
            while not self.reader_stop.is_set():
                try:
                    self.incoming.put(event, timeout=0.1)
                    break
                except queue.Full:
                    pass

    def _drain(self):
        while True:
            if self.result == 'failed':
                return
            try:
                event = self.incoming.get_nowait()
            except queue.Empty:
                return
            if not isinstance(event, dict):
                self.result = 'failed'
                continue
            kind = event.get('event')
            if kind == 'item':
                item = event.get('item', {})
                self.observe({'method': 'item/' + event.get('phase', 'completed'),
                              'params': {'item': item}})
                if self.budget['repeat_limit'] and event.get('phase') == 'started' and item.get('type') == 'dynamicToolCall':
                    signature = json.dumps([item.get('tool'),item.get('arguments')], sort_keys=True)
                    self.repeated_tools = self.repeated_tools+1 if signature == self.last_tool_signature else 1
                    self.last_tool_signature = signature
                    if self.repeated_tools > self.budget['repeat_limit']:
                        self.metadata['stopReason'] = 'REPEATED_IDENTICAL_TOOL_CALL'
                        self.result = 'failed'
                        return
            elif kind == 'stop_reason':
                reason = event.get('reason')
                if isinstance(reason,str) and len(reason)<=100 and reason.replace('_','').isalnum():
                    self.metadata['stopReason'] = reason
                else:
                    self.result = 'failed'
            elif kind == 'report_recovery':
                state = event.get('status')
                if state not in ('started', 'completed'):
                    self.result = 'failed'
                    continue
                self.metadata['reportRecovery'] = state
                self.publish_live()
            elif kind == 'answer':
                self.answer = text(event.get('text', ''), 64000)
                self.observe({'method': 'item/completed', 'params': {
                    'item': {'type': 'agentMessage', 'id': self.turn, 'text': self.answer}}})
            elif kind == 'ready':
                if self.cfg.get('configured_model'):
                    self.metadata.update(model=self.cfg['configured_model'], modelSource='configured-checkpoint')
                self.publish_live()
            elif kind in ('completed', 'failed'):
                self.result = kind
            else:
                self.result = 'failed'

    def status(self):
        if self.cancelled:
            return 'cancelled'
        if self.process is None:
            return 'not-started'
        self._drain()
        if self.result == 'failed':
            self.save_result('needs-attention')
            self._terminate()
            return 'turn-failed'
        if time.monotonic() - self.started > self.cfg['turn_timeout_seconds']:
            self.save_result('interrupted')
            self._terminate()
            return 'turn-timeout'
        code = self.process.poll()
        if code is None:
            return 'running'
        self.metadata['childExitCode'] = code
        self.reader.join(timeout=1)
        self._drain()
        outcome = 'completed' if code == 0 and self.result == 'completed' else 'needs-attention'
        if outcome == 'completed':
            job = dict(self.cfg, task_outcomes=True)
            try:
                self.answer = contract.normalize_result(self.answer, job)
                if self.checkpoint is not None:
                    payload = json.dumps(dict(binding=self.checkpoint_binding, result=self.answer))
                    temporary = self.checkpoint.with_suffix('.tmp')
                    temporary.write_text(payload, encoding='utf-8')
                    temporary.replace(self.checkpoint)
            except (ValueError, OSError):
                outcome = 'needs-attention'
        self.save_result(outcome)
        self._terminate()
        return 'completed' if outcome == 'completed' else 'turn-failed'

    def _terminate(self):
        self.reader_stop.set()
        if self.job is not None:
            self.job.Close()
            self.job = None
        if self.process is not None and self.process.poll() is None:
            if os.name == 'nt':
                self.process.terminate()
            else:
                os.killpg(self.process.pid, signal.SIGTERM)
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                if os.name == 'nt':
                    self.process.kill()
                else:
                    os.killpg(self.process.pid, signal.SIGKILL)
                self.process.wait(timeout=3)
        if self.reader is not None:
            self.reader.join(timeout=1)
        if self.gpu_guard is not None:
            self.gpu_guard.__exit__(None, None, None)
            self.gpu_guard = None

    def close(self):
        """Return True only when no model process can still be running for this attempt."""
        try:
            if self.live.get('status') in ('starting', 'running'):
                self.save_result('interrupted')
        finally:
            # Broken telemetry must not leave a model or tool process alive.
            self._terminate()
            if self.process is not None:
                for stream in (self.process.stdin, self.process.stdout):
                    if stream and not stream.closed:
                        stream.close()
                self.process = None
        # A closed kill-on-close job ended the whole tree; a child that was never spawned
        # (a busy GPU slot) ran nothing. A POSIX session kill proves neither.
        return not self.spawned or self.contained

    def restore_context(self, message):
        task = message.get('authorized_task', {}).get('id')
        if type(task) is not int or task < 1:
            raise ValueError('A scheduler-owned task is required.')
        binding = {k: self.cfg.get(k) for k in ('workspace', 'task_paths', 'authorization', 'scope_planning')}
        # Reassignment is a new authority boundary even when writable paths match.
        # Legacy checkpoints fail closed instead of importing an earlier holder's context.
        binding.update(task=task, assignment_epoch=message.get('assignment_epoch'),
                       principal=message.get('principal'))
        self.checkpoint_binding = hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()
        self.checkpoint = Path(self.cfg['codex_home']) / ('task-' + str(task) + '.json')
        result = dict(message)
        # Only a local checkpoint with matching scope can become continuation context.
        result.pop('previous_result', None)
        if self.checkpoint.is_file():
            if self.checkpoint.stat().st_size > 65536:
                raise ValueError('Continuation checkpoint exceeds its bound.')
            saved = json.loads(self.checkpoint.read_text(encoding='utf-8'))
            if saved.get('binding') == self.checkpoint_binding:
                result['previous_result'] = contract.normalize_result(saved['result'], self.cfg)
        return result

    def interrupt(self):
        # A stop is confirmed only after the child and its process tree have exited.
        self._terminate()
        self.cancelled = True
        self.save_result('cancelled')

    def steer(self, *args):
        raise RuntimeError('Live steering is not supported; use a task clarification reply.')

    def answer_question(self, *args):
        raise RuntimeError('Clarifications resume through the scheduler on a new turn.')
