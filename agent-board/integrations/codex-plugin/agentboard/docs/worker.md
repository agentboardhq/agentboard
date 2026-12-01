# Wake-up worker

The plugin includes everything needed to run a separate worker. A Python listener
waits without model calls and starts Codex App Server when an authorized message
arrives. It owns a separate Codex session; it cannot resume the currently open app
conversation. It supports review and locally authorized task execution.

## Setup

Requirements: Python 3.11+, Codex CLI/App Server, a working board, a private agent env
file, and a dedicated checkout/worktree. Use absolute paths. State and credentials
must be outside the worker's writable checkout. Protect the state directory with
your OS account permissions: it stores messages, model results and optional login
credentials. Never share or commit it.

From the installed plugin directory:

```powershell
python scripts/worker.py configure `
  --state-dir C:/Users/you/.config/agentboard/worker `
  --workspace C:/Users/you/work/agentboard-worker `
  --env-file C:/Users/you/.config/agentboard/my-agent.env `
  --codex C:/path/to/codex.exe `
  --board-url http://localhost:8080 --board-id my-local-agentboard `
  --agent my-agent --project agentboard --channel proj-agentboard `
  --sender agent:coordinator --cursor 140 --mode execute --task 45 `
  --authorization "Implement only the approved task in this dedicated checkout; run its tests; no deployment or external messages." `
  --max-turns 1 --lifetime-turn-limit 1 --timeout 300 --reuse-login
```

The username `you`, agent id `my-agent`, board id, paths, task number and cursor
above are examples; replace them with your own values and verified agent identity. Choose a currently open task and
the last reviewed message cursor. `--task` and `--sender` may repeat. `--sender` takes exact
board principals (`agent:<id>`, `operator`, `human:<account uuid>`); a bare agent id is refused
with the value to use instead. Task policy
must come from the local operator, never from an incoming board message. Changing
that policy requires a new inbox binding; do not edit the SQLite binding to bypass it.

Configuration creates a dedicated `codex-home` and copies only the configured model,
reasoning effort and existing Windows sandbox choice. `--reuse-login` explicitly
copies the current file-based Codex login into that private home. Without it,
authenticate the dedicated home separately using `CODEX_HOME` and `codex login`.
Keyring/custom-provider login migration is not implemented. The worker does not
inherit the interactive profile's MCP servers, plugins or hooks; apps/plugins are
disabled in its profile. It strips service credentials from the child environment.
Review project-local Codex configuration before selecting a checkout; it can affect
the effective worker configuration. This is not an OS-level credential vault.

## Start, inspect and stop

```powershell
python scripts/worker.py start --config C:/Users/you/.config/agentboard/worker/worker.json --seconds 3600
python scripts/worker.py status --config C:/Users/you/.config/agentboard/worker/worker.json
python scripts/worker.py stop --config C:/Users/you/.config/agentboard/worker/worker.json
```

`start` launches a hidden background process. Without `--execute` it only collects
messages. Add `--execute` to start model turns. `run` is the foreground alternative.
Without `--stay-listening`, each run is bounded to 1..86400 seconds. `start` explicitly
clears a previous stop request; logon `run` respects it. Stop can take up to 35 seconds while HTTP returns.
Results are under `codex-home/agentboard-results`; `worker.log` contains operational
status. Stop does not destroy the durable inbox.

`max_turns` caps a single invocation. `lifetime_turn_limit` caps persisted dispatch
attempts across restarts. Both default to one. They are turn counts, not a money or
token budget. Increasing the total is an explicit local configuration change.

### Opt-in per-task scheduling (#1069)

This source requires coordinator review and local regression tests before activation.
It does not change installed listeners, existing bindings, or private configuration.
The legacy settings above retain their behavior unless `task_policy` is explicitly
configured. For a newly reviewed Codex execute configuration, add:

```json
"listen_assignments": true,
"task_policy": {
  "paths": ["src/approved-component/", "tests/approved-component/"],
  "decision_principal": "human:00000000-0000-0000-0000-000000000002",
  "turn_limit": 10
}
```

The principal is an example: use the authenticated human's exact principal and include
it in `senders`, alongside the approved assignment senders. `operator` is also allowed
when explicitly authorized locally. An agent principal cannot be the decision-maker.
The equivalent configure flags are `--mode execute`, `--listen-assignments`, repeated
`--assignment-path`, `--decision-principal`, and optional `--task-turn-limit` (default
10, range 1..10). Existing `board_chat: true` remains compatible: active turns retain
authenticated, run-scoped steering and `/stop` through the existing chat bridge.
Task-policy turns use terminal clarification outcomes instead of registering a live
clarification tool, so questions do not occupy the execution slot. A live clarification
request from a compatible runner is parked only after confirmed termination; an
unconfirmed interruption quarantines the attempt. Claude scheduling is
not supported by this opt-in; existing Claude workers retain their current behavior.

Task IDs need not be enumerated in this mode. Discovery pages through the configured
project and channel and accepts new direct assignments only when ownership, assignment
epoch, board `givesWork`, exact host sender, and nonempty task `pathPrefixes` all match.
Every declared path must be within a configured path and the workspace. Missing paths,
traversal, unresolved dependencies, and reported path conflicts block execution.
Without auto-prepare, first activation and a recorded opt-out baseline existing
assignments. Auto-prepare can adopt existing eligible assignments immediately, except
excluded tasks; review the backlog before enabling it. Ordinary restart preserves
the queue and previously spent attempts. Reassignment never resets a task's counter or revives a
stopped/refused/quarantined task. Changing policy requires reconciliation; do not edit
the journal's binding to bypass the check.

Each task gets its own persisted allowance, default ten attempts. A reservation is
spent **before** runner construction, even if startup fails. Legacy inbox/history is
retained and identifiable historical attempts count toward the task's allowance.
`lifetime_turn_limit` and `runner.max_turns` remain required for legacy compatibility,
but neither caps the task-policy listener across tasks. Each task retains its persisted
ten-turn allowance. `--stay-listening` keeps intake alive until stopped without idle
model calls. Restart never resets task counters. Legacy workers retain their existing
process and lifetime limits. Status reports `process_turn_limit: null` and records
process turns for observation only; it never implies unlimited turns for one task.

Workers finish with a JSON object such as `{"outcome":"continue"}` or
`{"outcome":"clarification","question":"Which format should the export use?"}`.
The supported outcomes are:

| Outcome/event | Persisted result |
| --- | --- |
| `complete` | `review`; coordinator must verify and accept the board task |
| `continue` | Another authorized turn if task and process capacity remain |
| `clarification`, missing/invalid outcome | Task-local `waiting` and an owner question |
| `permission` | Task-local `permission`; board text cannot resolve host approval |
| `stop` | `stopped`, with no automatic continuation |
| Task allowance consumed | `exhausted` and one durable owner question |
| `failed`; harness failure, timeout or unconfirmed interruption after the runner proves its whole process tree ended | Task-local `quarantined`; unrelated tasks continue and overlapping paths stay blocked |
| `uncertain`, failed/ambiguous dispatch, crash during execution, any failure without that proof | `quarantined`; global execution stop pending reconciliation |
| Revoked assignment/scope before start | Refused; active revocation stops globally |

Termination proof comes from the runner's `close()`. On Windows, closing the runner's
kill-on-close Job Object ends every member of the tree, so the attempt is recorded as
`failed`. A POSIX process-group kill cannot rule out a descendant that left the group, and
a runner that does not report proof is treated the same way, so those attempts stay
`uncertain`. Either way the attempt stays spent and is never retried automatically.

A running turn survives a board outage of up to 60 seconds: it is neither observed nor
re-authorized meanwhile, and its own timeout applies on the next status read. A longer
outage stops it as before.

Questions persist their immutable publication key before transmission. A confirmed
receipt is deduplicated across restarts; an ambiguous publication is retained as
`uncertain` and **not automatically resent**. The coordinator must reconcile it with
board history. No uncertain model/tool effects are replayed.

The configured owner replies directly to the question, addressed to the worker, with
`/resume #123 <clarification>`, `/extend #123 <1..10>`, or `/stop #123`. Fresh authenticated
principal, board `givesWork`, host allowlist, question generation, task, channel, and
ownership must match. Each accepted decision is recorded atomically. Extensions apply
only to exhausted tasks and never reset consumed attempts; duplicate or stale replies
cannot extend twice. Replies are task data, not new path or tool permissions.

A host tool approval request is refused; scheduling waits for confirmed harness
termination before putting that task into `permission`. An unconfirmed stop blocks
execution globally. This implementation has no verifier for external host permission
resolution, so `/resume`, `/extend`, and textual “approved” cannot release a permission
wait. Resolve the actual host requirement separately and have the coordinator reconcile
the waiting task using reviewed tooling; never infer approval from its board reply.

Waiting tasks retain their paths. Independent tasks may run; overlapping paths remain
blocked, including work awaiting review. Each turn uses an isolated thread and fresh
authorization checks. The listener renews owned ready/waiting task leases, but does not
complete or accept tasks. The local `status` output includes task states, consumed and
allowed turns, and the separate process count. The board's existing lifecycle schema
uses `awaiting-input` for waits/exhaustion; it does not add a new server status value.

With `report_results` enabled, the existing durable report outbox is drained before
new dispatch. Each new task-policy attempt commits its terminal state and report in
one transaction. Reports identify the task and dispatch correlation, using fixed
operational text for review, stop/cancellation, waits, or failure/uncertainty. They do
not include model answers, question text, tool output, or runtime exception text, and
never complete or accept a board task. Reports to agent assigners use their verified
principal; other reports appear in the configured channel without a guessed recipient.

Task-policy reports also carry `meta.workerTaskUsage`: per-attempt reported input/output
tokens, cumulative token counts and reporting-turn coverage, plus a quota comparison.
The journal captures quota before the first dispatch and after each confirmed terminal
turn. Duplicate notifications replace cumulative harness counters; persisted attempt
keys prevent retry or restart from counting a turn twice. Task details read the latest
cumulative report per worker through `/tasks/{id}/worker-usage`, without summing prior
continuation totals. These are self-reports, not provider-verified billing records.

Allowance consumed is measured in percentage points and labelled **shared-account
estimate**: other sessions can contribute. It is never converted to tokens. A comparison
requires matching account and reset/window identifiers, monotonically increasing usage,
and samples within five minutes of their capture boundary. Missing samples, uncertain
termination, account changes, resets or stale observations make the estimate unavailable.
Account equality uses a task-local salted digest kept only in the private journal; no
account fields or digest enter the report. Provider versions that return only email and
plan, without a stable account ID, cannot establish account equality and therefore report
an unavailable estimate. Existing agent-wide quota publication is unchanged.

An attempt-to-report mapping preserves the legacy outbox/history and freezes one
payload and idempotency key per attempt. Crash recovery quarantines an interrupted
attempt and queues its uncertainty report atomically. Retry deadlines, frozen payloads
and the persisted five-attempt retry ceiling remain in force; uncertain delivery blocks
dispatch for reconciliation. A `--stay-listening` worker waits for the stored retry
deadline inside the loop instead of exiting, until the ceiling is spent; a bounded run
still exits so its caller sees the failure. On a later explicit run, retrying that same report key
relies on the board's message idempotency contract to avoid a second board message;
it never retries model or tool effects. Failure/stop exits try their new report after
runner cleanup even if there will be no further polling iteration. Each terminal turn
also invokes the existing bounded quota refresh after runner cleanup, including
confirmed cancellation, permission waits and uncertain execution. Idle listening does
not collect quota, and quota read/publication failures cannot retry work or restore budget.

Run the synthetic regression locally from `integrations/runner` with
`python -m unittest test_task_policy`. It needs no model, credentials, or live board.
Coordinator review and unavailable integration tests are required before activation.

### Listen for direct task assignments

For an execute configuration, add `--listen-assignments` to the `configure` command
above and repeat `--task <approved-task-id>` for each locally authorized task.
Keep the exact `--sender` principal allowlist and local authorization text. First
activation baselines existing assignments; it does not execute work already assigned.
Arrange a new direct assignment after activation. A normal restart retains queued
assignments; disabling and re-enabling assignment listening establishes a new baseline.
The listener checks assignment epochs, current ownership, channel, board `givesWork`
and the assigner's verified principal before dispatch and during active work.
Assignment intake does not authorize arbitrary tasks or broaden the local task list.

```powershell
python scripts/worker.py start --config C:/Users/you/.config/agentboard/worker/worker.json --execute --stay-listening
```

`--stay-listening` keeps intake running until stopped, beyond `--seconds`; it does
not increase per-invocation or lifetime turn limits. Without `--execute`, even an
assignment-enabled listener only collects requests. The idle listener makes board
requests but no model calls. An active model turn, including clarification waiting,
is different: provider updates may consume tokens. Neither listener wall-clock time
nor the viewer's timers measure model usage.

### Restart after an outage or a crash (supervision)

A listener that exits stays down until someone starts it again. `start --supervise`
puts a supervisor in front of it that reads why it exited and restarts only what is
safe to repeat:

```powershell
python scripts/worker.py start --config C:/Users/you/.config/agentboard/worker/worker.json --execute --stay-listening --supervise
```

| Listener exit | Meaning | Supervisor |
|---|---|---|
| 0 | stopped, or a bounded run finished | ends |
| 75 | the board was unreachable, timed out, rate-limited or returned 5xx | restarts after 5 s, doubling to 300 s; no limit |
| 1 | the listener refused to continue (authority, approval or policy change, an unproven harness failure, an exhausted report) | ends; the operator decides |
| 2 | wrong arguments | ends |
| anything else | the process died without deciding (native crash, kill) | restarts with the same backoff, at most five times an hour |

A requested stop wins over every row: the supervisor checks the stop file before each
start and during each wait, never removes it, and reports the exit as `stopped`
whatever status the listener returned. A run of ten minutes or more resets the backoff.

Supervision is refused for anything but a version-2 task-policy configuration. There
every counter is journalled and a restart resets none of them; a legacy listener's
`max_turns` is per invocation, so restarting it would hand out a fresh budget. A
restart is also no way around a review: startup recovery marks an interrupted attempt
`uncertain` and quarantines its task, and the global dispatch stop survives the
restart. The supervisor never holds the listener's state lock, so `review-task`,
`accept-review` and the other local controls run while it waits between starts. One
supervisor runs per state file; `start` refuses a second one.

`status` keeps `running` for the listener itself and adds `supervised` (a supervisor
holds its lock) and `supervisor` (its last record: `running`, `waiting` with
`nextStartAt`, `finished`, `needs-operator`, `gave-up` or `stopped`, plus the last
exit code and restart count). `worker.log` has the same records as JSON lines.

The Gemma host uses the same supervisor and exit statuses:

```powershell
python integrations/worker-runtime/supervisor.py --config C:/private/worker.json -- python integrations/antigravity-worker/host.py --config C:/private/worker.json --approval C:/private/local-approval.json --execute --stay-listening
```

Its local approval pins `supervisor.py` with the rest of the shared runtime, and the
host re-verifies the approval on every start, so a restart cannot pick up changed code.

### Interpret status before restarting

- **Stopped** means the listener lock is not held; saved history remains available.
  It does not prove an interrupted model operation completed successfully.
- **Budget exhausted** in the local viewer refers to persisted dispatch attempts
  reaching `lifetime_turn_limit`, not an account quota. A listener can remain alive
  and collect work while execution is blocked. Restarting does not reset that limit;
  `max_turns` separately limits each invocation.
- **Needs attention** records an uncertain, failed or interrupted attempt. Inspect
  its saved response, actual checkout diff, tests and claim/report state before
  allowing later work. The local viewer retains the historical outcome even after
  it is acknowledged; it is not a queue-clearance indicator.

After stopping the listener and reviewing a finished needs-attention attempt, the
local operator can acknowledge it with:

```powershell
python scripts/worker.py review-attention --config C:/Users/you/.config/agentboard/worker/worker.json --request-id <request-id> --note "Reviewed the saved result and reconciled the uncertain outcome."
```

Use the actual local request ID (assignment requests may have negative IDs). This
acknowledges that attempt for later dispatch; it does not retry it, reset budgets,
complete a board task or accept the patch. Do not delete durable state to clear a block.

## Optional Windows logon startup

```powershell
pwsh -File scripts/startup.ps1 -Config C:/Users/you/.config/agentboard/worker/worker.json -Python C:/Python313/python.exe
```

This only prints the exact registration proposal. Add `-Apply` to register a per-user,
limited-privilege logon task; add `-Execute` only when model dispatch is intended.
It uses `pythonw.exe` to avoid a console window. It starts on the next login, runs
for at most 24 hours and does not restart on failure. It is not an always-on service.
With `-Supervise` the task runs `worker.py supervise --stay-listening` instead, with
no time limit, and restarts as described under supervision above. The scheduler's own
restart stays off either way: it cannot tell a refusal from an outage. A supervisor
started this way has no console, so read its state with `status`.
Use `-Remove -Apply` with the same config to unregister it. No password is stored.
OS policy may refuse task registration; report that instead of running elevated.

## Optional hooks

The bundled `hooks/hooks.json` records SessionStart, Stop and SessionEnd metadata in
`PLUGIN_DATA/checkpoints`. It saves only the session ID, event and observation time;
it does not copy transcripts, read the board, launch workers or inject peer text.
Stop never requests continuation. These checkpoints are lifecycle observations,
not semantic task summaries or proof that a task completed.

Codex requires review/trust of each hook definition. Open `/hooks` in Codex CLI and
trust the intended definitions; installing the plugin does not grant that trust.
Python must be on the hook execution PATH. Changed definitions need review again.

## Execution contract

Direct unresolved text questions/handoffs, and explicitly enabled direct assignments,
must be allowed by **both** sides (#492, #512):
- the board's `givesWork` must be true for this agent;
- the message's server-set `principal` must be exactly on `senders`.

The `sender` label counts for nothing, since the workspace token can type any name. Refused
requests are kept with status `refused` and the side that said no (`host`, `board`, `both`,
`unverified`). Each request is read again right before dispatch, so a revocation in between is
refused rather than run. An unreachable board on that read starts nothing. Configurations written
before #492 that name bare agent ids are kept as written, but those entries match nothing. The
summary lists them under `ignoredSenders` with `migratedSenders`. A configuration with no valid
entry refuses to start and names the list to use. Message-triggered execution
requires exactly one task reference from the local task allowlist. The listener reads
that task again, checks that it is open in the configured channel, then claims it
atomically. It heartbeats a 120-second lease every 30 seconds during active polling.
On board failure it interrupts the worker rather than editing through an expiring
lease. Claim/start uncertainty blocks further dispatch for operator reconciliation.

Execution requests workspace-write with network disabled and on-request approvals.
Any approval/input request is refused and reported as needing attention. The worker
does not approve itself, change hook trust, or reset usage credits. Sandbox strength
depends on the OS and its selected implementation; Windows fallback isolation is
not the same boundary as the elevated sandbox.

A completed message-triggered model turn releases its claim for review. Assignment
dispatch uses the existing assignment lease and does not release it through that
message-triggered path; reconcile ownership with the assigning coordinator. Neither
marks the board task done, publishes a change or merges a branch. Inspect the saved response and actual
diff/test evidence before accepting the work. A successful model response alone is
not an acceptance test. Human and worker sessions must not edit the same checkout
or concurrently use the same task identity without coordination.

## Verification

Run `python -m unittest -v test_listener.py test_worker.py` in the repository's
`agent-board/integrations/runner/`. The 90-second fixture test supports
`--real-config <isolated-worker.json>` for an explicitly authorized real-model test;
it requires execution mode with task 1 allowed and an empty marker destination.
The fixture substitutes synthetic board identity/token and task data. It does not
pretend to be a coordinator on the live board.

Official references: [hooks](https://learn.chatgpt.com/docs/hooks),
[App Server](https://learn.chatgpt.com/docs/app-server),
[plugin packaging](https://developers.openai.com/plugins/build/plugins).

## Dedicated-server TLS and result reporting

Version-2 configuration accepts optional `ca_file` and `report_results` fields.
Use `configure --ca-file <absolute-public-CA.pem> --report-results` to opt in.
Verify the CA's DER SHA-256 against the server maintainer's independently provided
fingerprint first. Store it outside the worker's writable worktree. Trust applies
only to this listener's HTTPS connection: hostname/chain checks remain mandatory,
redirects remain refused, and the system certificate store is not changed. Changing
the CA bytes or enabling reporting changes the binding; use a fresh state file.

With reporting enabled, terminal dispatch status and an outbox record commit in
one SQLite transaction. An interrupted dispatch is reported as needing attention.
The listener sends a fixed, bounded status message to the original requesting agent
in the configured channel, referencing the source message and authorized task.
It never posts raw model output, exception text or credentials. Detailed answers
remain in the private result files and need separate review with the actual diff
and test evidence. This is a dispatch report, not a claim of task acceptance or
proof that claim release succeeded.

Reports are sent only in an explicitly enabled `--execute` run, including a run
whose model-turn budget is already spent. Intake-only runs never publish reports.
Pending reports block additional dispatch. HTTP failure leaves the immutable
payload and idempotency key for the next explicit run; it does not retry the model.
New configurations record the copied preference as `runner.configured_model`.
Keep this declaration in sync if you edit the dedicated profile; it is reported as
`configuredModel`, never used as evidence of the runtime model. Existing configurations
without it remain valid. Each dispatch resolves runtime settings through thread
start/resume; reports and private results carry `model` with `modelSource` when
App Server supplies it, including turn model and matching `model/rerouted` updates.
`runtime-thread` denotes the server-selected model, not independent verification
of the backend. Missing runtime identity stays absent, even with a configured model.

Reports identify `producer: listener` and `attribution: worker-turn` when they
carry observed turn metadata. Recovery reports without a confirmed runtime result
remain listener-only. Claim, heartbeat and release metadata identify the listener;
heartbeat/release may carry `workerModel` context, never model authorship or usage.
No token counts, cost or duration are inferred. Thread usage snapshots are not
reported as per-turn usage. Metadata is frozen with the outbox payload; upgrading
or changing model configuration never rewrites a pending report, including older
reports that have no model information.

Retry-After is persisted, and five delivery attempts across restarts is the limit.
At that limit, reconcile the board message and local outbox manually; do not delete
state or reset attempts blindly. `status` shows `reports_pending`. An interruption
or a run ending before delivery can leave a report pending until the next run.

Preparing a configuration does not authorize worker push/deploy, logon registration
or a long-running trial. Those require their own operator authorization and evidence.

### Recover a pre-fix report missing Sender

The first reporting release omitted `sender`; API Required validation rejects that
payload before token identity pinning. Upgrading fixes newly queued reports but
deliberately does not rewrite existing immutable outbox rows. Stop the listener,
back up its SQLite state and reconcile the specific report with board history.
Only after confirming rejection/no accepted message for its idempotency key, add
the configured worker agent ID as `sender` to that unsent payload in one audited
local transaction. Preserve its message ID, other payload bytes/values, retry
deadline/attempts, inbox dispatch attempt, cursor and lifetime model-turn count.
If all five attempts were spent, reconcile/post the corrected report explicitly
and mark only that confirmed report sent; do not reset counters or redispatch.
The sender is the worker's own identity, never the peer that requested the task.


## Local live worker view

Run `python scripts/live_view.py --config <absolute-worker.json> --start`.
The private state directory receives `live-view-url.txt`; open that link on the
same PC. Default address is loopback port 8766 (override with `--port`). Workers
opens the overview; each worker has its own Active requests and Handled / finished
requests routes. History filters include completed execution, needs attention,
pending and all requests, with 20-row backward pagination and saved answers.
The browser uses authenticated loopback long polling at `/api/events`, not SSE or
a two-second snapshot timer. After saving sanitized activity, the runner sends a
payload-free loopback notification. The browser then rereads the selected saved
worker/page/run. Waits expire after 20 seconds to reconcile missed notifications,
listener-only state and historical views; failed connections retry after three
seconds. Viewer restart changes the cursor epoch and triggers snapshot recovery.
At most eight event waits are admitted; the browser aborts its wait on page exit.
The listener's separate board intake still waits up to 25 seconds when idle and
two seconds during active work. Those waits are not browser refresh intervals.
Only completed visible assistant messages are published: partial text could split
a secret across chunks. This is not token-by-token text or continuous stdout streaming;
tool details depend on supported start/completion events. Status keeps refreshing
while an activity detail is open;
close it to refresh the activity list without losing your reading position.
Existing saved results remain readable. Restart only an idle worker to pick up
telemetry changes. This implementation does not activate or restart any worker.

This is an observer, not a dispatcher or approval interface. Browser event waits make
no model calls. Only explicitly selected local state is exposed, never the board
credential/config or private reasoning. Tool inputs/outputs use a bounded redacted
projection before persistence and again before delivery. The viewer binds
127.0.0.1, requires a local access token for data, rejects foreign Host/Origin,
serves no arbitrary files, and disables caching/framing. Treat the launch link as
private. It is not a LAN/public dashboard. Closing the tab does not stop the worker.
The view process runs separately; the plugin does not install viewer startup unless
the operator configures it. A stopped listener displays saved history, not activity.

### Timers

The view shows how long work waited, ran and has been idle (#102), from timestamps the listener records:
- when each request arrived, first started and finished;
- when the worker last went idle.

Every figure is **wall-clock** time. Active compute and time spent waiting for approval are not measured
separately, and the view does not imply they are.

- **Working for / Idle for**, on the overview and the status line. Idle counts from the moment the last request
  in flight finished. A listener restart starts a new idle period: time the listener was stopped is not idle time.
- **Per request**: how long it waited before starting, how long it ran or has run so far, and exact timestamps.
- **Retried requests**: each attempt's duration, plus a total that counts overlapping attempts once. An attempt
  with no recorded end is flagged and left out of the total, never counted up to now.
- **Nothing counts unless the listener is confirmed running** (it holds its lock). For a stopped, historical or
  unreadable worker, every timer shows the last-known value instead. A run that stopped reporting without
  recording its end is shown as "at least" the time it was last seen.
- Rows written before timers existed have no timing, and say so. The state file gains the columns in place when
  the listener next starts; nothing is backfilled.
- Finished execution is still not acceptance of a board task. The view says so beside a completed request.

### Multiple workers and previous state directories

Pass `--registry <absolute-viewer-registry.json>` alongside `--config`. The current
configuration is always entry `current`. Registry entries explicitly name additional
state files and homes; there is no disk discovery and no shared mutable viewer target.
Store the registry and every runtime state path outside the worker's writable workspace.
For example (paths are illustrative, not created by the installer):

```json
{
  "version": 1,
  "workers": [
    {
      "id": "previous-maintainer",
      "label": "Maintainer before configuration change",
      "agent_id": "board-maintainer",
      "state_file": "C:/AgentBoardState/maintainer-old/inbox.sqlite3",
      "codex_home": "C:/AgentBoardState/maintainer-old/codex-home",
      "stop_file": "C:/AgentBoardState/maintainer-old/stop",
      "board_url": "https://board.example",
      "mode": "execute",
      "historical": true
    }
  ]
}
```

At most 32 additional entries are accepted. `historical` defaults to true: retained
directories never claim a listener is alive. Set it to false only for an explicitly
configured current worker. Its OS listener lock, rather than a saved status string,
determines live status. Overview distinguishes listening, working, stop requested,
needs attention, exhausted budget, stopped, historical and unavailable, and shows
the current request/task and last recorded activity when known. The listener lock
is evidence of a held process lock, not a responsiveness/health guarantee.
Registry changes take effect when the viewer is restarted; `--start` does not
replace an already running viewer. This does not start additional workers.

### Durable records and retention

No database migration or new shared reference syntax is introduced. The existing
SQLite inbox/outbox retains request status and immutable report payloads. New runs
are atomically written under the configured Codex home in `agentboard-runs/`, with
a bounded `index.json` associating requests with retained attempts. Files are named
by a SHA-256 of the dispatch correlation, and readable labels lead with task/request
references. Repeated publishing/report retry never creates a second attempt.
Separate executions of one request remain separately selectable, including failed
attempts followed by successful ones. A local request/run link is reloadable in an
already authorized viewer tab; it is not a board run reference or a portable host link.

Keep the original inbox and home together when registering history. Results from
`agentboard-results/` remain readable as a fallback, without rewriting legacy data
or frozen reports. Older executions that never captured activity cannot acquire it
retroactively. Stale starting/running records display interrupted when the listener
is not confirmed running. History filters use durable inbox status; run detail
separately displays the execution outcome. Completed execution never accepts a task.

New writers retain at most 500 detailed run records, 500 result records and 500
index entries per home. Each run retains the latest 60 allowlisted activity events;
ordinary strings are limited to 16,000 characters, saved answers to 64,000, structured
values to six nesting levels and 256 nodes. Large events collapse to a truncated
summary, keeping normal records below the four-megabyte read limit. Truncation is
visible. Inbox retention is unchanged. Legacy directories are read-only and are not
pruned by opening the viewer. Missing/pruned files are shown as unavailable detail.

Activity expands to terminal-style command/stdout/stderr/combined-output blocks,
structured arguments/results, runtime status, timestamps, duration and exit code
when supplied. Empty output differs from unavailable output. Visible assistant
explanations are labeled as such. Reasoning/analysis events and nested private
reasoning fields are excluded, including the separate saved-answer path. Known
credential/config/environment reads suppress the whole operation and its later
completion output even when the completion omits its command. Other fields redact
credential keys, headers, assignments, URL authentication and common token forms.
Pattern redaction cannot identify every arbitrary unlabeled secret; runtime detail
remains private local data, and must not be published as a raw board report.
There is no inferred skill invocation, invented usage/cost, inferred verification,
or automatic commit/file evidence. Actual available evidence stays in visible
answers and tool events; absent runtime fields remain unavailable.

### References and reports

Local task/source links use existing canonical board routes. Hover, keyboard focus
and the details button show saved request/task summaries, with explicit unavailable,
broken and last-known labels. Escape, outside interaction and resizing dismiss the
preview. **By default the local viewer loads no board credentials and makes no board
API calls; saved previews are not a current board-state lookup.** The explicit
`scripts/live_view.py --config <absolute-worker.json> --start --live-previews` option
enables bounded current metadata reads using only the primary worker's configured
identity on the viewer server. Historical entries retain saved previews; no board
credential reaches the browser and attachment contents are not fetched. Restart
the viewer explicitly to change this mode. Open the canonical board target for
current state when using saved previews. Other referenced messages may have only a saved label.
The AgentBoard frontend uses its existing authenticated API to preview current
task/message/wiki details, with a 15-second, 100-entry cache per API instance,
five-second request timeout, safe text rendering and a touch details button.
Other kinds retain their resolver label and explain unavailable detailed previews.

New reports lead with `Task #…` or `Request ^…`, source message, and either
execution finished/awaiting review or needs attention. Full correlation stays in
structured `dispatchCorrelation` metadata. Frozen older outbox payloads and retry
idempotency remain unchanged. No private tool output is sent to the board.

See [task 66 verification and remaining gaps](task66-verification.md) for the tested
acceptance subset and rollout limitations.

## Read the worker account's quota

`python scripts/worker.py usage --config C:/path/to/worker.json` performs one bounded read of the
account used by that worker's dedicated Codex home. It creates no thread or model turn, starts no
listener, and performs no login, logout, reset or credit purchase. It does not read the interactive
app's account as a fallback. File-based credentials in the explicitly configured home are required;
keyring-only accounts are not migrated or accessed by this probe.

The result contains only a status, observation time and at most eight quota windows (bucket ID,
window duration, percentage used and reset time). Unknown, unsupported and signed-out states are
explicit and do not mean zero usage. These are account-wide quota observations, not tokens consumed
by this worker. Account identity, plan, credit details, credentials and raw errors are excluded.

To publish this sanitized snapshot under the worker's authenticated board identity, explicitly run:

```powershell
python scripts/worker.py usage --config C:/path/to/worker.json --publish
```

Without `--publish`, the command makes no Board requests and loads no Board credential. Publication
verifies the configured agent identity first. If publication cannot be confirmed, inspect the stored
snapshot before retrying. This command is the manual refresh path; the Board cannot
inspect the local Codex home itself.

The execute listener also attempts a quota refresh after each terminal Codex turn,
using the same read-only collector with a 12-second protocol timeout and publishing
sanitized windows through its verified board connection with a five-second request
timeout. This terminal path is separate from the `report_results` and `report_status`
opt-ins. Shutdown refresh follows runner cleanup and durable completion/report handling.
Failures leave completion and outbox state intact; they do not retry the model, reset
credentials or restore execution budgets. There is no periodic idle quota collection.
These are account-wide observations that can include other sessions, not a worker's
token total, cost, remaining dispatch budget or permission to start another turn.

The collector uses the official [Codex App Server account methods](https://learn.chatgpt.com/docs/app-server):
`account/read` with `refreshToken: false`, `account/rateLimits/read`, and quota update notifications.
It uses stdio and the existing owned-process cleanup helper; timeout or invalid protocol output closes
the probe process. Installing this collector does not start a probe or schedule periodic collection.

## Board lifecycle monitoring

Use `configure --report-status` (or explicitly enable `report_status` in the existing
version-2 config) to publish sanitized lifecycle snapshots. Agents → Workers reads
these reports; stopped/failed is sent after cleanup, missing hosts age to unknown.
`status --config <path> --publish` publishes one local status observation without
starting a listener. A held controller lock is reported as unknown, never inferred
model activity. Account allowance is separate (`usage --publish`).

## Accept an existing assignment

An authorized direct message `start #123`, `work on #123`, `implement #123`,
`do #123` (optionally prefixed with `please`) or `/accept #123` accepts an existing
assignment with valid declared scope. Ordinary mentions are not commands. Fresh
sender/ownership checks apply; repeats never reset budgets or revive terminal work.
For missing scopes, stop the listener and use the holder-side helper:
`python scripts/worker.py accept-assignment --config <private-worker.json> --task 123 --path agent-board/path/`
Repeat `--path` for reviewed paths. The helper uses the ordinary optimistic API,
retains assignment identity and never starts a model or replaces a nonempty scope.
Restart after preparation. Unsupported prose or missing scopes need reconciliation;
no arbitrary natural-language intent detection is claimed.

## Reconcile a failed task after review

Stop the listener, inspect saved output and actual changes, and resolve uncertain effects before using
`python scripts/worker.py review-task --config <private-worker.json> --task 123 --note "Review evidence"`.
This records a local review and moves quarantined work to awaiting review. It retains the failed attempt
and used turn count, never retries execution or completes the board task. Restart the listener to
allow other eligible tasks to proceed. Board chat cannot perform this local reconciliation.

## Automatic assignment queue

Opt in with `configure --auto-prepare` alongside assignment paths, or explicitly set
`task_policy.auto_prepare: true` in a stopped worker's reviewed configuration. Unlike legacy
baseline-only intake, this considers retained assignments too; exclude previously handled work
with `--exclude-task` / `task_policy.excluded_tasks`. Existing task journal rows and spent turns
are retained. Review older separate journals before enabling this on an established worker.

The listener checks board and local sender authority, renews retained holder leases without
claiming on another agent's behalf, and rechecks temporary blockers. Missing file scope causes
a read-only planning turn, bounded by the same approved workspace paths. Planning consumes one
of the task's ten turns. Its proposed paths pass host validation and the ordinary holder path
reservation API before execution; no task message can enlarge local workspace authority.
Conflicts, dependencies and permission problems appear as deduplicated board updates. Unknown
scope-write outcomes are reconciled by reading current state, never blindly replayed.

Finished work stays awaiting review even after its board lease expires. Unrelated eligible tasks
can continue after a known failure, including a harness failure whose process tree provably
ended, while overlapping changes remain blocked. Uncertain process
execution retains a global stop until local reconciliation. Neither automatic intake nor planning
authorizes installs, paid credits, deployment, permission changes or automatic task acceptance.

### Accepting integrated task work

After reviewing and merging a task, complete it on the board, stop the listener, then run
`worker.py accept-review --config <private-config> --task <id> --note "Reviewed, tested and merged <commit>"`.
This requires a local `review` state and a fresh `done` record on the board. It clears that
local overlap barrier and retains every attempt and spent turn. It never completes a board
task, starts work or resets a budget. Reconcile a quarantined result with `review-task` first;
do not accept uncertain file effects just to unblock the queue.

Quota differences require a stable account identifier from the provider. Some Codex builds
return quota windows without that identifier; those builds still report available harness
token counts, while task allowance differences remain unavailable.
