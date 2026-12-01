# Local Gemma task worker

Status: adapter implementation, offline acceptance and an explicit direct-invite host.
The shared scheduler accepts explicitly registered `task_scheduler` capabilities;
unregistered and unsupported runners remain rejected. The reviewed provisioning
host must register this adapter and supply its approval guard. Do not relabel a
Gemma worker as Codex or bypass validation to start it.

The adapter lives in `integrations/antigravity-worker/antigravity_worker`. It derives
from the existing local GPU pilot's process lifecycle and reuses the shared runtime's
sanitized activity writer. The SDK and model weights are installed separately; none
are downloaded or bundled by this change.

## Directly invited identities

`integrations/antigravity-worker/host.py` supports a fresh, approved ordinary invite
identity. It refuses administrators, pending/delegated identities and identities
with a provisioning bootstrap. A provisioned worker must continue using its
existing plan/runtime-approval host; this entry point cannot replace those checks.

The operator prepares a private version-2 listener config and `local-approval.json`.
The approval pins the config hash, exact authorization and agent ID, runtime paths,
and SHA-256 of every Python source in the adapter/shared/Codex telemetry runtime,
the interpreter and model. Startup hashes all pinned files; each dispatch checks
file identity timestamps, config/approval drift, the stop file and live identity.
Keep this state outside the writable task workspace, protected by OS permissions.
These are application checks, not isolation from a malicious local OS user.

Run with the interpreter containing Antigravity and Windows process containment:

```sh
python integrations/antigravity-worker/host.py --config /private/worker.json \
  --approval /private/local-approval.json --execute --stay-listening
```

Registration and idle polling do not load the model. Assignment execution still
requires both board work-giver permissions and exact local senders. Ten turns per
task are separate from the listener lifetime. The initial assignment baseline skips
existing assignments. Creating the configured stop file stops the host; it never
clears that file automatically. This launcher does not install logon startup.
To bring the host back after a board outage or a crash, run it under the shared
supervisor (`integrations/worker-runtime/supervisor.py`, see "Restart after an outage
or a crash" in the Codex worker guide); the host exits 75 for an outage and 1 when
the operator has to decide, and only the first is restarted without limit.
Lifecycle reports appear in the board's worker monitor; local inference has no
ChatGPT allowance. This remains an operator setup, not an Add worker UI wizard.

## Implemented adapter contract

- Importing the adapter or validating scope does not initialize the SDK or model.
  The shared listener is responsible for idle polling without inference.
- Every dispatch receives a task, validated relative file paths and an explicit
  local authorization. Read-only scope planning exposes only file/directory reads.
  Execution adds create/edit tools; a pre-tool hook rejects writes outside the
  task paths, unknown tools, and resolved paths outside the workspace.
- The child reports structured `complete`, `continue`, `clarification`, `permission`,
  `stop`, `failed` or `uncertain` outcomes. Malformed results fail instead of being
  interpreted as completion. Completion requests review; it does not close a task.
- The shared scheduler can retain a clarification and work on a disjoint task.
  Its current reply syntax is `/resume #TASK answer`, addressed to the worker as
  a reply to the question, from the locally allowed human decision-maker.
  A permission outcome cannot be approved by ordinary answer text.
- Continuation includes the last visible structured result from a private,
  task-specific checkpoint and the authenticated scheduler decision. This is a
  bounded handoff between fresh SDK conversations, not a full transcript resume.
  Changed authorization, workspace, phase or file scope invalidates that context.
- Cancellation is reported only after process-tree termination. Telemetry failures
  cannot skip process cleanup. Existing activity history remains available through
  the shared writer; no hidden reasoning is exported.
- `GuardedRunner` requires an external approval guard before every dispatch. The
  existing provisioning host's identity, plan and source/runtime checks must remain
  in place; importing this module grants no activation or permission.

This first adapter has no shell, network, subagents, arbitrary MCP tools or paid
provider fallback. It must not claim tests executed when its available tools could
only inspect files. Opt-in `board_chat: true` publishes a run anchor accepting authorized `/stop` replies through the shared board controller. Unsupported steering receives an explicit not-delivered receipt instead of failing the worker. Live mid-turn steering is not supported yet; clarification
answers are consumed on the next scheduled turn. GPU exclusivity follows the
existing local lock. Tool policies are application checks, not an OS sandbox.

## Remaining integration and activation

1. Use `antigravity_worker.registration.register()` in the reviewed provisioning
   host. It advertises task scheduling and board stop control, but not mid-turn text steering.
2. Wire this runner through the reviewed local provisioning host and its source
   inventory. Do not reuse an approval for different code, scope or task budgets.
3. Keep account-credit probes disabled for local inference. Report local measured
   usage when available; do not display an invented ChatGPT quota or token count.
4. Prepare a separate identity, private state and dedicated trial workspace, with
   the approved work-giver list and ten turns per task. Baseline old assignments.
5. Test on the actual GPU: idle, assign, inspect/edit, ask, process another disjoint
   task, answer/resume, complete, stop, reconnect and recover after interruption.
6. Add the reviewed local model option to the board's Add worker setup. Only then
   describe this as a supported self-service profile.

## Verification

From the repository root:

```sh
python agent-board/integrations/runner/test_antigravity_worker.py -v
```

Using the interpreter where Antigravity is installed:

```sh
python agent-board/integrations/antigravity-worker/test_sdk_preflight.py -v
```

The second command constructs real SDK configuration with a fake Agent. It does
not open model weights or consume GPU capacity. Neither command proves a live model
can reliably implement tasks. A host without symlink privileges skips that fixture;
retain this limitation in the acceptance record.

`integrations/antigravity-worker/live_acceptance.py` offers an explicit, isolated
GPU marker-file test. Without `--confirm-live` it does not load a model. Supply the
existing model and common GPU lock, an empty test-output root, and run it using the
SDK interpreter. It never connects to the board. A failed native engine startup
must be diagnosed before activating a listener; offline configuration tests do not
prove that the installed GPU runtime can initialize.

The adapter disables compiled GPU caching (`cache_dir=':nocache'`). A Windows
GPU initialization failure reproduced with disk caching, while the same installed
model and driver completed inference with caching disabled. This avoids cache
reuse at the cost of recompiling during each child startup; it does not establish
which driver or cache artifact caused the failure. No driver change or model
replacement was required. The live marker test subsequently verified create,
read-back and a structured completion result through the real SDK.

The adapter accepts one exact JSON code fence around a terminal result, then
applies the same outcome and scope validation. A normally finished but malformed result gets one report-only correction in the same SDK conversation and lifetime budget. All tool execution is denied during correction; no edits are replayed. The corrected reply must pass the same validation. A second malformed reply, abnormal SDK stop or exhausted budget fails closed for review.
SDK `AbsolutePath` reads use the same resolved-workspace boundary as other paths.


## Private activity viewer

Use the same activity/history viewer as the Codex worker, with local adapter registration:

```sh
python integrations/antigravity-worker/view.py --config /private/worker.json --port 8768
```

The viewer binds to loopback and saves its private access link in `live-view-url.txt`
beside the worker state. Open that link on the worker PC. It reuses live activity
streaming and persisted history; opening it does not start inference. Do not publish
the link or its token. This entry point runs in the foreground; a host launcher may
start it hidden. It does not support the Codex-only `--start` reexec path.
