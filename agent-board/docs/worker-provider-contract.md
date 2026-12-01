# Worker provider contract

AgentBoard owns assignments, the work queue, sender authorization, task budgets,
review and acceptance. A provider adapter owns execution. Adding a model must not
create another scheduler or a parallel permission system.

## Existing boundaries

`integrations/worker-runtime/harnesses.py` registers an adapter's private home,
configuration fields, lazy runner factory and capabilities. The shared listener
validates configuration before dispatch. Idle listening makes no model calls.
The per-task journal and assignment epoch survive listener restarts; restarting
must not reset spent turns or replay an uncertain write.

A runner provides `start(message, attempt, saved_thread=None)`, `status()` and
idempotent `close()`. Start returns session/turn identifiers; status describes
execution, not task acceptance. Scheduler-enabled adapters additionally implement
the task outcome and continuation behavior used by `task_policy.py`. Review the
current call sites when adding an adapter; the legacy minimal interface alone is
not enough for scheduler support. Operational metadata excludes model output and
credentials. Private adapter state stays outside the writable checkout.

The shared outcome vocabulary is `complete`, `continue`, `clarification`,
`permission`, `stop`, `failed`, and `uncertain`. A complete model result goes to
review; it never establishes independent acceptance. Ordinary clarification can
resume the same authorized task. Permission replies cannot authorize host tools,
raise budgets or permit paid credits. Uncertain partial effects require inspection.

## Board projection and controls

`board_activity.py` converts the runner's sanitized live record to schema-version-1
snapshots. Identity comes from authentication; each run has an attempt UUID,
monotonic sequence, task ID, observation time, status, bounded events and answer.
The database provides receipt time and durable recent history. SignalR carries a
change hint and the browser rereads the authenticated API. It is not a model or
command transport. Reconnect must reconcile saved state without replaying a turn.
The current retention is 100 runs per identity and 60 events per snapshot, not a
permanent transcript archive or token-by-token stream.

Control descriptors identify an exact receipt message/channel, mode and steering
capability. The UI prepares a reply; posting is explicit. The listener rechecks
principal, work-giver policy, host allowlist, task/assignment and current receipt.
A posted stop request is not proof of process termination. Terminal cancellation
and the final report follow the runner's termination result. Stale run observations cannot
provide live steering. Durable clarification controls can outlive that short freshness
window, but only the current saved question can resume a waiting task. Unknown capabilities must remain unavailable in the UI.

## Provider mapping

| Capability | Codex | Antigravity / local Gemma |
|---|---|---|
| Shared scheduler | Registered `task_scheduler` | Registered `task_scheduler` |
| Execution transport | Codex App Server runner | Local child process and SDK runner |
| Continuation | Fresh scheduler dispatch with saved task/answer context; legacy runs can resume a saved session | Task checkpoint bound to scope, principal and assignment epoch |
| Activity/history | Shared sanitized live-record projection | Same projection; available source is not evidence of successful inference |
| Mid-turn steering | Registered `live_steering` | Unsupported; `steer` raises explicitly |
| Clarification | Current run or scheduler reply, as advertised | Scheduler continuation in a new turn |
| Stop | Registered `board_stop` | Registered `board_stop`; child termination required |
| Account allowance | Provider observation, shared account limits | No subscription allowance inferred from local execution |
| Current execution validation | Codex is the active acceptance target | Deferred pending host resource recovery; do not start for this work |

Sources: `integrations/worker-runtime/{harnesses,task_policy,board_activity,board_chat}.py`,
Codex plugin `runtime/codex_runner.py`, and
`integrations/antigravity-worker/antigravity_worker/{registration,runner}.py`.
Capabilities are explicit; sharing the UI does not imply equal model reliability,
tool support or stop guarantees on every operating system.

## Acceptance evidence required per adapter

1. Start with isolated identity/home and existing permissions. Verify listener
   status and no model calls while idle.
2. Queue several authorized tasks. Observe each distinct attempt, saved artifacts,
   final reports and independent review; ensure one waiting task does not block
   unrelated eligible work. Preserve ten turns per task for current trials.
3. Observe activity in the board, refresh and reconnect. Recover the same recent
   history without duplicate dispatch or identity leakage.
4. Send steering where supported; prove receipt and effect. Ask a clarification,
   reply through the board and prove continuation under the same task authority.
5. Stop a real run; verify process termination, cancelled state and final report.
   Reconcile uncertain sends and crashes before retrying.
6. Verify unavailable/stale controls and error recovery. Confirm no permission,
   filesystem scope or paid-credit policy changes.

Component/unit tests support these checks but do not substitute for real browser
and host acceptance. Browser acceptance is partial: on 7 November 2026 the deployed board retained the
worker route and recent history across Chrome refresh, and an exact-parent answer
resumed a waiting Codex task. The first attempt exposed repeated-question behavior;
commit `34b9313` corrected continuation context. The repeated live trial returned the
requested marker with a complete outcome and a durable final report, using three of
ten dispatches without resetting the budget. Independent review and 101 focused tests
support that fix. A subsequent read-only live trial delivered steering through the board, visibly
echoed the requested marker, and accepted an explicit stop. The saved result was
cancelled, its final report arrived, no test sleep process remained, and browser
refresh retained history while removing obsolete controls. The listener stayed alive.
A separate two-task trial completed independent work while another task awaited an
answer, then resumed that waiting task after a browser reply without restart or
budget reset. A focused 96-test recovery/activity/chat/credit-policy run passed.
These trials validate the current Codex host and board, not every provider or platform.
Gemma parity is explicitly unverified. See [activity](worker-activity.md) and
[interaction](worker-interaction.md) for operating details.
