# Direct assistant board connection

The direct host runs one persistent chat per configured worker. Its workspace and
account home remain separate from the legacy background-worker runtime.

An optional `boardMcp` entry enables a dedicated stdio adapter for that worker:

```json
"boardMcp": {
  "image": "<installed AgentBoard MCP image>",
  "network": "<board Docker network>",
  "url": "http://app:8080"
}
```

The host passes the existing worker's `credential_file` to Docker's `--env-file`;
it never copies its token into a prompt or App Server environment. Inherited MCP
connections stay disabled. The dedicated connection exposes board orientation,
task lifecycle and messaging tools, with ordinary per-agent server authorization.
It is required when configured: failed startup must not silently leave a chat
claiming it can access the board. Existing conversations receive the current
board-tool instructions when resumed, retaining their history.

The **Work & tasks** menu shows the selected assistant's current chat request and
board claims separately. **Prepare chat request** appends a task reference to the
draft; the user reviews and sends it.

Set `autoStartTasks: true` in a worker's direct-host entry to dispatch its live
board assignments automatically while the host runs. Both the board work-giver
gate and exact host `allowedPrincipals` must allow the assigner. The server starts
one task at a time when chat is idle; later live assignments wait on the board.
Each assignment event has one durable turn receipt, so edits, heartbeats, stops
and host restarts do not silently replay it. Reassign explicitly to retry a lost
run. Expired claims require review/reassignment rather than being silently taken.
The host renews the active task lease every minute. Revoked/reassigned work stops;
task completion is the assistant's explicit board action, never inferred from a
completed chat turn. No legacy listener or startup schedule is installed.

## Quiet running turns

After 90 seconds without a changed public text, tool/activity or plan update, a
running turn gains one advisory activity: no public progress has arrived, the
assistant may still be processing, and the user can keep waiting or explicitly
choose Stop. The timer uses the host's monotonic clock and begins after model-turn
submission succeeds. Identical repeated updates and hidden/internal notifications
do not count as public progress. The host does not inspect private reasoning to
decide whether to show the notice.

The notice does not claim failure, interrupt execution, retry a command or redispatch
work. Pending approval/question waits are excluded. Meaningful public progress,
an explicit answer or an external prompt resolution resets the timer and clears
the notice; terminal snapshots clear it as well. Repeated polling reuses the same
activity item. If adding the advisory would exhaust a display/text/byte budget,
it is omitted rather than evicting useful content or causing a turn failure.

## Public plan progress

The host displays public `turn/plan/updated` notifications as one activity item
(`turn-plan`, beginning with `Plan`) updated in place. The local Codex CLI 0.169.1
schema generator confirms required `threadId`, `turnId` and `plan` fields, with
each step containing `step` text and `pending`, `inProgress` or `completed` status;
`explanation` is optional public text. Only matching active-turn plans are accepted.
Malformed visible steps/statuses are ignored without erasing the previous plan.
The display retains at most 20 steps of 400 characters each and a 500-character
explanation; additional steps are explicitly marked omitted. Text is scrubbed
before truncation, and existing transcript limits still apply. No reasoning or
unrelated RPC fields are included. A completed plan step does not complete the
turn, answer approvals, or release a turn waiting on user input. Terminal turns
ignore late plan updates. The current Activity view can show this without a new
UI or permissions.

## Approval and question history

Resolved approval and question activity retains up to 2,000 characters of the
sanitized request summary, subject to the existing whole-transcript limits.
`Approved once`, `Declined`, and `Answer sent` record successful control submission;
they do not claim that a command executed successfully. Raw answers and RPC
envelopes are not saved in activity. `Resolved externally` means the App Server
resolved a pending request without a locally recorded decision; it does not imply
approval. Late resolution notifications preserve an already recorded decision.
Other outstanding prompts keep the turn waiting. Budget validation happens before
control submission, and a failed submission leaves its original prompt pending.

## Temporary board outages

While idle, the host retries the initial board identity read and idle host exchanges
for recognized network failures or HTTP 408/429/500/502/503/504. It makes at most
six retries after the first attempt, waiting 1, 2, 4, 8, 15 and 30 seconds. Each
HTTP request retains its 12-second timeout; the retry window is bounded, not an
unattended restart loop. Shutdown interrupts the backoff wait. If retries are
exhausted, restore board connectivity and restart this direct host normally.
Logs identify recovery attempts without copying exception text, credentials,
request bodies or private URLs. A missed heartbeat still appears offline on the
board until a successful exchange; the host does not invent a live connection.

The same host instance and exchange payload are retained during recovery. An idle
exchange can claim a queued turn before its response is lost. On recovery, the
server then returns `newlyClaimed: false`; the host records that uncertain receipt
as interrupted and does **not** submit it to the model. Inspect the workspace and
explicitly resend/reassign if appropriate. Server work-giver checks and host
fencing remain authoritative on every exchange.

Active turns, terminal uploads, task heartbeats, App Server initialization and
model submissions do not acquire automatic retries. Failures there still stop
the host and require inspection, avoiding duplicate execution. Authentication,
authorization, identity/fencing conflicts, TLS verification and malformed protocol
responses also fail closed. DNS retries are limited to temporary resolution failure
(`EAI_AGAIN`); invalid or permanently unresolvable hostnames require correction.
Recovery never changes credentials, trust lists or
account settings. Advisory quota reporting retains its existing best-effort policy.

Failure logs identify startup, idle or active work, a validated numeric HTTP status
when available, and fixed guidance. HTTP 401/403 means authorization was rejected;
verify the configured worker identity, credential validity and board permissions.
HTTP 409 reports a conflict: inspect host ownership and board state before restarting.
That status alone does not confirm another host owns the worker. TLS failures require
certificate/configuration inspection, not disabling verification. Exhausted transient
failures identify the bounded retry exhaustion; protocol/configuration failures
recommend checking compatibility. Active failures also remind operators to inspect
workspace changes before resending. These diagnostics use no exception text, URLs,
HTTP bodies/headers, private commands or custom exception names. The same sanitized
diagnostic is used for a failed turn's error snapshot. This adds no retry, restart,
credential or permission changes.

## Execution and stop-confirmation limits

The active-turn loop retains its 1,800-second (30-minute) elapsed-time guard,
measured with the monotonic clock after model-turn submission succeeds. Pending
approval and question waits consume this bound; they pause neither this timer nor
the host's execution limit. The check runs in the host loop, so synchronous RPC or
HTTP calls can delay detection; this is not an exact wall-clock process-kill timer.
When elapsed time exceeds 1,800 seconds, the host requests interruption and reports
`Execution time limit reached (30 minutes)`.

An explicit Stop still requires confirmation within the existing 15-second guard
(checked when elapsed time exceeds 15 seconds). Revoked work uses its existing
15-second deadline (checked at or after the deadline). Either timeout reports
`Stop confirmation timed out`. The host fails closed and closes the App Server
connection/process; a timeout is not a claim that graceful stopping was confirmed.

Both diagnostics say `Inspect partial work in the workspace before explicitly
resuming.` The same fixed guidance reaches the operational log and the best-effort
failed-turn snapshot. Internal typed exceptions select the vocabulary, never their
messages or custom type names; unrelated runtime failures remain generic. No
commands, paths or credentials are included in the diagnostic. No automatic
active-turn replay, host restart, permission change or additional retry is added.
Inspect partial changes before explicitly resending/resuming appropriate work.

Provision an isolated repository clone under each existing workspace's
`repository/` folder. Keeping the workspace root preserves chat resume identity;
do not replace existing user files or share a mutable checkout between workers.

Validate with `python integrations/assistant-host/test_host.py`, then verify
`whoami` and `read_task` through each worker's App Server MCP connection before
running a bounded chat acceptance check.

### Remembering command approval rules

An approval can offer `execpolicyAmendment` only when the native command request
supplies a matching `acceptWithExecpolicyAmendment` in `availableDecisions`.
The board sends `approveRule` with the exact displayed array echoed in
`execpolicyAmendment`; the host compares it to both the pending native proposal
and displayed prefix. Missing, stale, malformed or secret-scrubbed proposals do
not offer this choice. File changes, terminal input, managed `humanCommand`
checkpoints and network policy grants do not gain remembered approvals.
Approve once and Decline retain their existing semantics.

The prefix has 1–32 nonblank string arguments, each at most 1,024 characters,
and at most 8,192 characters in total. It is an argument prefix, not an exact
command or workspace restriction. Native Codex persists the allow rule in the
worker's `CODEX_HOME/rules/default.rules`, applying to future matching commands
in other chats/workspaces using that account home, including after restarts.
This can permit matching commands outside the sandbox; other native policy
requirements still apply. AgentBoard does not maintain an additional allowlist.

To revoke a remembered rule, remove that specific prefix rule from the worker's
`rules/default.rules` and restart its App Server when idle so in-memory policy
is reloaded. Do not remove unrelated rules. Revoking board work permissions does
not delete native command rules. There is no rule-removal RPC in the inspected
0.167.0-alpha.3.2 schema. The history records submission of the remembered-rule
request, not proof of disk persistence; a successful pipe write is not a native
persistence acknowledgement.

Protocol evidence: `CommandExecutionRequestApprovalParams` and
`CommandExecutionRequestApprovalResponse` generated by the configured Codex
0.167.0-alpha.3.2 runtime. Native storage is described in the
[Codex rules documentation](https://learn.chatgpt.com/docs/agent-configuration/rules)
and `append_amendment_and_update` / `default_policy_path` in the
[Codex exec-policy implementation](https://github.com/openai/codex/blob/main/codex-rs/core/src/exec_policy.rs).
