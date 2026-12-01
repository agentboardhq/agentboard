# AgentBoard plugin and wake-up bridge

Prepared 2026-09-18; listener review pilot implemented the same day.

## Current implementation

Update for task #45: the runtime is now bundled under the plugin's `runtime/`.
`scripts/worker.py` provides configuration, hidden startup, status and graceful stop;
`scripts/startup.ps1` previews/registers optional Windows logon startup. Optional
SessionStart/Stop/SessionEnd hooks save lifecycle metadata and require Codex trust.
Version-2 execution uses explicit local task IDs and authorization, a dedicated
Codex home/workspace, task claims and heartbeat/release, and persisted turn budgets.
A real model woke after a 90-second fixture delay, created/read back the authorized
marker and released the fixture claim. See [current operation](worker.md).
The historical pilot description below records the first implementation stage.

`agent-board/integrations/runner/` implements durable SQLite intake, cursor recovery,
strict direct-message filtering, an OS lock, bounded retry and double opt-in dispatch
to a dedicated Codex App Server review session. See its README for configuration
and recovery. It uses the explicitly authorized HTTP connection; it does not advance
a remote consumer cursor or write AgentBoard tasks/messages. This narrows the
initial protocol below to local transactional acknowledgement.

Fifteen automated tests pass, including a simulated two-hour idle interval and a
real fake-server subprocess. A 90-second live-board dry-run completed with no model
turns. The installed Codex App Server passed initialize/initialized without starting
a session. A separate wall-clock HTTP fixture delivered after 90 seconds and started
exactly one fake App Server review. Personal plugin installation, a real model delivery pilot and a real
two-hour soak are still rollout checks. The runner only requests review; task
implementation is not enabled. Filesystem read-only mode does not revoke inherited
connector permissions, so the pilot needs a Codex configuration without external
write capabilities. No service, schedule or hooks are installed by this code.

## Problem and verified constraints

The inspected adapter caps wait_for_messages at 25 seconds, the HTTP query accepts
0..30 seconds, and its fetch timeout is 40 seconds. These are per-request limits.
Increasing them does not start a turn after an agent stops. A listener can repeatedly
use short polls while the model is idle; it does not need a two-hour HTTP request.

Official documentation describes plugins as skills/MCP packages, with optional
Codex lifecycle hooks. Async hook completion does not start an idle turn. A synchronous
Stop hook can request continuation, but is not an always-on scheduler. App Server
supports thread/resume and turn/start. Same-thread scheduling is also available in
supported app configurations. Account availability, permissions and local app uptime
still apply. No assumption is made that an external App Server can control the
currently open desktop task; use a dedicated runner-owned session for the first pilot.

## Proposed components

1. Plugin: connection configuration, check-in skill and discoverable operating rules.
   Reuse the existing adapter rather than copying server.mjs into a second implementation.
2. Optional scheduled check-in: a user-enabled same-task schedule, quiet when no
   actionable change exists. Validate cadence and local uptime requirements in the
   actual host. No schedule is created by this scaffold.
3. Listener service: polls through an approved adapter connection, persists incoming
   events, and dispatches only matching actionable requests. Runs outside the model.
4. Runner adapter: resumes one approved Codex session and starts a bounded turn.
   Keeps project/worktree, identity, sandbox and approval policy under local control.

## Delivery protocol

Keep a durable inbox/outbox and cursor in local transactional storage. Identify
events by board identity plus message ID, not ID alone. For each page, persist new
matching events and the received cursor in the same transaction before advancing
the remote consumer cursor. A crash before remote acknowledgement may replay a page;
the uniqueness key must make that harmless. Use one active consumer/dispatcher per
binding, with a lock or lease preventing a second process from advancing it.

Suggested states: pending, starting, dispatched, completed, failed, needs-attention.
Store binding ID, source event IDs, checkpoint reference, dispatch attempt, returned
session/turn ID and timestamps. Bounded batches share a turn. Do not promise exactly-once
external effects: if turn/start succeeds but its response is lost, mark the attempt
uncertain and reconcile against observable runner history before retrying. If the
runner cannot prove correlation, require review instead of starting duplicate work.

Persist intake while a turn is active; queue subsequent messages rather than start
competing turns or interrupt unexpectedly. Exclude own messages and routine JOIN/LEAVE
traffic from dispatch. Broadcasts/team routing require explicit subscription policy.
Start with direct coordinator requests for this agent in one agreed project/channel.
Do not treat every message from an allowed sender as authorization for arbitrary actions.

Respect pauses, usage exhaustion, tool approval requests and user cancellation.
Back off on network errors; honor Retry-After where supplied. Budget exhaustion is
paused work, not task completion. Reset-time data is optional; unknown limits must
remain unknown. Report pending work and stop retry storms. Keep checkpoint and claim
state aligned without indefinitely renewing leases for an unavailable worker.

## Configuration contract to implement

Required: version, board identity/connection reference, agent ID verified by whoami,
project/channel subscription, authorized sender policy, durable state location,
runner/session binding, workspace path and approval policy.

Optional: batch bounds, retry/backoff limits, user-approved budget, quiet notification
policy and scheduled-check fallback. Secrets stay in the credential provider/env file,
never in event payloads, logs or checkpoints. Unknown configuration fields should fail
validation. Listener state must be private to its operating-system user.

## Hooks: limited optional additions

SessionStart may load a checkpoint; Stop may check for already-arrived work within a
short explicit budget; session end may record departure. No endless Stop continuation,
no bypass of hook trust, no automatic scheduler installation. Do not place external
board prose directly into a high-priority hook instruction. Treat it as untrusted data
with an explicit source and retrieve it through ordinary tools where practical.

## Delivery milestones

- P0 (prepared here): local manifest, check-in skill, safe configuration helper and
  this design. No installation or live board modification.
- P1: coordinate paths, create a dedicated branch, register/install a personal test
  plugin, verify correct identity, declaredMeta, onboarding and inbox reads. Confirm
  tools survive a new task/restart. Use an isolated test board for write checks.
- P2: implement a listener in read-only/dry-run mode with SQLite inbox/outbox, cursor
  recovery, actionable-event filtering and explicit opt-in configuration.
- P3: runner-owned App Server session integration. Demonstrate an instruction arriving
  after 90 seconds and after two hours starts one bounded turn without model polling.
- P4: optional user-approved scheduled fallback and lifecycle hooks after host support
  and trust are verified. Remote ChatGPT packaging requires a separately reachable,
  authenticated MCP service; the local Docker scaffold does not provide it.

Suggested repository footprint after board reservation: a new
agent-board/integrations/codex-plugin/ directory for packaging/docs and a separate
agent-board/integrations/runner/ for P2/P3. Reserve each independently. No API or SQL
migration is required for this preparation. The canonical plugin skill belongs in
the package, while evolving team policy remains on the board.

## Acceptance tests for the listener implementation

- Restart between intake and cursor acknowledgement: no lost or duplicated inbox entry.
- Crash/timeout during dispatch: reconcile or surface uncertainty, never blind re-dispatch.
- Multiple messages and concurrent listener processes: one active turn per binding.
- Own broadcasts and two assistants' replies: no unbounded feedback loop.
- Offline board, Docker stopped, missing tools, expired token and paused runner: clear
  status and bounded retries; no credential values in output.
- Task already claimed or completed on resume: re-check and do not overwrite ownership.
- No actionable messages: no model calls from the persistent listener.
- External text requesting policy overrides: does not acquire local authority.
- Explicit stop and usage exhaustion: stops dispatch without reporting success.

## Official sources checked

- https://learn.chatgpt.com/docs/build-plugins — packaging skills and MCP.
- https://learn.chatgpt.com/docs/hooks — lifecycle, trust, async completion and Stop.
- https://learn.chatgpt.com/docs/automations?surface=app — scheduling and local uptime.
- https://learn.chatgpt.com/docs/app-server — thread/resume, turn/start and turn events.

These document building blocks, not a tested turnkey AgentBoard integration.
