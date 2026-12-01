# Worker workspace prototype

## Goal and existing ownership

Consolidate the current Codex worker into one usable journey: assign, watch, chat,
answer, stop or finish, review, then run the next eligible assignment. Gemma is a
later provider integration; no Gemma execution is part of this acceptance.

- 1081: issue workflow, shared adapter capability parity and package checks.
- 894: reliable MCP response-body timeout; baseline failure must not be hidden.
- 1031: coordinator integrates the worker workspace and conversation controls.
- 1120: worker 1 supplies the tested provider-neutral session state/action model.
- 1184–1186: review and reuse existing toolbar, activity filter and receipt components.

## Additional implementation workstream: task hierarchy

The owner extended this goal on 8 November 2026 with #1189: implement a compact
task/subtask tree and then reconcile the AgentBoard backlog. This is required work,
not a future-feature placeholder. The original worker prototype remains unfinished.

- #1190 (worker 1): reusable compact tree, child indicators, accessible expansion,
  lazy details and truthful handling of filtered or incomplete child lists.
- #1191 (worker 1): parent-selection dialog with explicit top-level option,
  version-aware submission and retained drafts on failed moves.
- Coordinator: integrate these components, implement audited reparent/detach
  operations and plugin support, and validate hierarchy, concurrent changes and
  large-list performance. Existing parentId/depth semantics are the foundation.
- After implementation, review every open, blocked and expired AgentBoard task
  against current evidence; update stale scope and group genuine subtasks with
  recorded reasons. Never equate lease expiry with completion or delete history.

Acceptance: compact rows expose status and useful actions; child expansion is
separate from description/reservation details; filters and pagination do not hide
matching children; existing tasks can be safely regrouped; and the reviewed backlog
is organized with evidence for stale/completed decisions. Parent grouping must not
silently change execution permissions or dependency semantics.

Reference: [Teamwork task-list hierarchy](https://support.teamwork.com/projects/tasks/manage-tasks-list-view).

## Boundaries

Worker identity/host connection, conversation, task assignment and execution run are
separate resources. A run finishing does not accept its task. Missing activity does
not prove an idle host; stale status does not prove a stopped host. Provider quota
is separate from execution budget and task outcome.

The current compatibility implementation reuses durable board messages,
authenticated exact-target commands and runtime receipts. It is not the final
prototype transport: worker conversations must have their own durable history,
outside project channels. The owner explicitly rejected filling the main channel
with worker chat, prompts and acknowledgements. Keep existing channel messages as
legacy history; do not silently move or delete them.

The user chooses Answer, Guidance or Stop; protocol syntax stays internal.
Separate conversation entries need authenticated authors, idempotent requests,
exact task/run/question targets, delivery receipts and reconnect cursors. Task
assignment remains a task operation. Only useful final summaries need appear on
the project board. Do not repurpose personal private messaging: its explicit
human consent and participant boundary differ from worker coordination.
Posting and delivery remain distinct. Unknown write outcomes retain the original
idempotency key, target and payload; reconnect never dispatches a new model turn.

One derived session model should decide presentation and available actions from
current observations. Provider implementations supply capabilities and observations,
not their own worker pages. Fresh run actions require current evidence; durable
clarification targets survive reconnect but are revalidated by the runtime. Model
text never grants permissions or establishes a control target.

## Acceptance before calling the prototype complete

1. Open a worker directly and restore its conversation/history after refresh.
2. Assign existing authorized tasks and show the current run separately from queued
   assignments and completed work awaiting review.
3. Show progressive public response and bounded tool activity; exclude private
   reasoning and credentials. Explain retained-history limits honestly.
4. Send guidance during a live run and show its separate receipt.
5. Answer a durable question without typing commands; unrelated eligible work may
   proceed while the task waits. Retain exact question targeting and spent counters.
6. Stop explicitly and distinguish requested, confirmed cancelled and uncertain.
7. Preserve drafts and uncertain requests during refresh/reconnect handling; never
   claim stopped, delivered or accepted merely because a request was posted.
8. Independently review results, then allow the next task without recreating state.
9. New worker chat and control receipts do not create project-channel messages;
   conversation history, permissions and exact control targets survive reconnect.

Existing real Codex acceptance covers clarification, steering, cancellation and
independent task scheduling. New UI/state-model changes need their own focused
tests and a browser pass before claiming this consolidated prototype is verified.
The ten-turn task allowance and prohibition on paid credits remain unchanged.

## Conversation transport implementation checkpoint

The new `/api/v1/agents/{id}/worker-conversation` API stores append-only worker
entries separately from project messages. Participants retain the existing shared
board visibility boundary; this is not a private-message inbox. Commands require
current work-giver permission and exact worker-authored task/run/question targets.
The host rechecks its sender list and task ownership before delivery. Request IDs,
durable receipts and directional history cursors prevent duplicate writes and
accidental replay after reconnect. SignalR emits a payload-free invalidation hint.

The shared runtime contains `BoardConversation`, selected explicitly with
`board_chat: true` and `board_chat_transport: "conversation"`. The listener and
task scheduler use the same transport factory. Existing configurations remain on
the legacy channel transport until their deployment is deliberately switched;
conversation failures never silently fall back to channel messages.

Activity descriptors now distinguish conversation controls from legacy channel
IDs. The browser composer writes structured commands, freezes uncertain retries,
drains reconnect history independently of older-page navigation, and distinguishes
saved requests from authenticated worker receipts. The worker page defaults to
this conversation; earlier channel history is explicitly expandable. Ordinary
conversation messages are saved context, not automatic execution requests.

Saved between-turn questions now use the same conversation transport, with a
separate scheduler cursor and decision journal. Answers revalidate the current
question generation, actor, task authority and remaining allowance. Committing a
decision and retrying its receipt cannot dispatch the decision twice. Permission
waits and allowance increases remain outside ordinary chat answers. Existing
legacy questions retain their original channel IDs and continue through their
legacy decision path; no IDs are silently reinterpreted.

Drafts and frozen uncertain requests now survive refresh in tab-scoped browser
storage, partitioned by verified principal and worker. Restore never sends; the
user explicitly retries the original request. Conversation rendering retains at
most 500 entries; older browsing is separate from live arrival notifications.
Late older-page responses cannot overwrite a return to the latest conversation.

This is not yet a completed rollout. Live browser/worker acceptance remains.
Do not enable the new transport on a production worker before those paths and its
matching server are deployed. Focused evidence: four isolated API tests, eight
activity projection tests, twelve conversation runtime tests, sixty-four scheduler
tests and six conversation component tests passed; existing
activity/legacy-chat and worker-monitor focused tests also passed. This does not
establish end-to-end live acceptance.

## Integration review — 8 November 2026

Source checkpoint: `7f79f55` in the coordinator worktree. The complete frontend
suite passed 696 tests across 79 files and the production build passed. Vite still
warns about the main bundle exceeding 500 kB; no bundle-size improvement is claimed.
All 39 MCP adapter tests passed after allowing their disposable loopback fixtures
(the sandbox-only attempt failed with `EACCES`). These include feature parity for
the stdio and central transports, summary/full response contracts, explicit null
request preservation, permission refusals and uncertain-write behavior.

The shared session model is now used by host status and activity controls. A
monitor integration test verifies stale-host controls disappear, return after a
fresh read, and prepare a separate-conversation stop without sending it. Parent
selection and compact task-tree components are integrated in source, but parent
mutation remains incomplete until the backend slice and migration are integrated.

Remaining acceptance gates:

- Integrate and test the audited parent endpoint, then validate reparent/detach
  through the browser and expose the operation through the plugins.
- Finish the open/expired-task audit and evidence-based backlog grouping.
- Deploy a matched server, browser and worker runtime before switching the worker
  to conversation transport; source support alone is not active installation.
- Exercise real assignment, progressive activity, guidance, durable answer,
  cancellation, refresh/reconnect, review and next-task behavior on that deployment.
- Verify issue/triage tools in the installed native plugin, not only the adapter
  test process. Existing tool availability may still reflect the earlier package.

Do not mark the prototype complete from the passing component/adapter suites.

## Runtime regression checkpoint

At source checkpoint `a40abae`, the complete runner suite executed 359 tests:
358 passed and one skipped. The sandboxed attempt had four fixture errors and
two notification failures; the same suite passed with disposable loopback sockets
and directory-junction fixtures permitted. No runtime assertion was weakened.
This checks shared scheduling, conversation delivery, cancellation, durable
reports, local activity notifications and quota collection with test fixtures;
it does not replace the matched-deployment and real-worker acceptance above.

Unreadable tab-local drafts now offer explicit discard after verified identity,
with a warning that an unconfirmed send may already exist on the board. Discard
does not send, undo a board message or erase another worker's draft. All ten
conversation component tests and TypeScript checking passed for this change.

The release now has an isolated-cache import test: it extracts only the plugin
subtree and imports conversation, scheduler and activity modules in isolated
Python mode, without the shared source sibling. This test passes. The complete
release suite ran 23 tests, with 22 passing and one Windows `WinError 5` failure
at `stage.rename(destination)` during private-route update/rollback. Packaging
validation is therefore not fully green. No real plugin installation changed.

Follow-up: staging promotion now retries the same atomic rename for Windows
access/sharing-lock errors only, at most five attempts (1.5 seconds total delay).
An existing destination is never replaced; other errors fail immediately and
persistent locks fail before host installation commands. The full release suite
now passes all 24 tests, including bounded retry/refusal and cache-only imports.
The earlier scanner/lock origin was not independently identified; no permission
or antivirus settings were changed.

Conversation integration now includes a real ticket-authenticated SignalR socket:
it verifies the update hint contains no message body, closes the connection,
posts a missed reply, then recovers exactly that reply through the durable HTTP
cursor. All five conversation API tests passed against a freshly built disposable
board/database; its containers and checked network were removed afterward.
The initial added test omitted startup readiness and failed during fixture setup;
the successful run includes the existing readiness helper. This verifies the
server transport, not a live model turn or rendered-browser acceptance.

## Task-state projection

Source inspection confirms the first finding in the #1142 review: the scheduler
maps any saved waiting, permission, exhausted, review, quarantined, blocked or
scope-blocked task to the process-wide `awaiting-input` status when no turn is
active. That label does not establish whether another assignment can run.
The earlier lifecycle report carried only status and one task ID; the board
could not reconstruct the scheduler queue from that snapshot.

The source now preserves the lifecycle contract while adding a separate,
bounded task-state projection from the durable scheduler:

- Distinguish listener availability, the active attempt, and individual tasks
  waiting for clarification, review, a dependency or local recovery.
- Publish only task IDs, enumerated states and known counters. Do not publish
  private result text, filesystem paths, command lines or raw exceptions.
- Include observation freshness and truncation explicitly. Missing queue data
  from an older host means unknown, not an empty queue or permission to run.
- Use a payload-free update notification with an authenticated snapshot read;
  reconnect must recover the latest snapshot without replaying commands.
- Keep controls tied to the existing task/run/question identity and authority.
  Displaying a waiting task must not reset its allowance or resume it.

Acceptance needs a mixed queue: one task waiting for an answer, another awaiting
review, and an eligible task that can execute. The UI must show all three states
without describing the whole worker as blocked. Also test old hosts, stale and
out-of-order observations, bounded snapshots and unchanged authorization.
Implemented snapshots contain at most 50 entries, prioritize the active task,
exclude accepted/refused history, and publish task-state changes even when the
host lifecycle is unchanged. Final stopped/failed reports retain the inventory.
The API rejects unknown/private fields, duplicate task IDs, inconsistent totals
and oversized lists. Updates send a payload-free `workerStatusChanged` hint;
the existing authenticated snapshot read and periodic fallback recover state.
The browser labels old snapshots historical and older hosts' missing queues
unavailable. This is source implementation, not a deployed feature.

Validation: 75 focused Python scheduler/status tests and 26 monitor tests passed,
as did TypeScript checking. Four focused API tests passed on a freshly built
disposable board (queue validation, read/write authority, freshness and legacy
clarification); the credential-retirement race test was not selected in this run.
The initial Python attempts hit sandbox temp-directory permissions and then a
shared-module import-path setup issue; rerunning with a writable test temp and
the canonical runtime on PYTHONPATH passed without weakening assertions.

Follow-up validation runs the complete status API file: all six tests pass,
including a ticket-authenticated SignalR connection, payload-free notification,
snapshot recovery after disconnect, and credential retirement while a write is
waiting on storage. The released plugin's cache-only test also executes the
queue projection without a source checkout; issue/milestone tool and onboarding
package parity passes. This does not claim activation in the current chat.

Worker output #1144 has been independently accepted on the board after 22 focused
reply/control tests passed. During verified idle listener maintenance, the
supported `accept-review` command accepted #1142 and #1144 locally, preserving
their spent turns. Board completion alone does not clear the host journal.
The listener was restored from the frozen pre-queue runtime `69b6b0a` with its
existing configuration: the new optional queue payload requires the matched
server update before activation. #1192 remains waiting for its authorized
clarification; #1194's separate audit-report slice was assigned without changing
that question, the ten-turn allowance or sender permissions.

Hierarchy integration now includes `set_task_parent` in the shared MCP adapter,
with the same required version, nullable parent and audit reason as the browser
request. Both transports preserve explicit null detachment, reject omitted or
invalid inputs, retain parent/depth in compact receipts, and do not retry refused
or uncertain writes. Codex and Claude onboarding describe this operation and
the release parity check includes it. All 41 MCP tests pass with disposable
loopback fixtures permitted. Backend integration under #1192 remains pending;
tool discovery in source is not proof that the live board accepts the operation.


Task states now appear beside live activity rather than inside collapsed host
diagnostics. Waiting, review and eligible-queue observations remain distinct;
stale snapshots are explicitly historical, and reconnect only rereads them.
The bounded list scrolls independently so a large queue does not push the run
out of view. The saved-history refresh button lives inside saved history and
names exactly what it refreshes. All 27 monitor tests and TypeScript checking
pass; rendered-browser and matched-deployment acceptance remain outstanding.


An isolated Chrome preview using the real components and synthetic API responses
verified visible mixed task states, exact stop-draft preparation, draft recovery
through refresh, and hiding live controls after a stale-status update. It found
and fixed a mount-time clock bug that briefly labeled newer queue observations
historical, plus a duplicate global refresh button. Windows-encoded punctuation
in two edited files was repaired to UTF-8 after Vite rejected the preview.
All 28 monitor tests and the production build pass (the existing large-chunk
warning remains). The preview did not connect to a worker or a board and did not
exercise actual SignalR transport, provider cancellation or backend persistence;
those end-to-end acceptance requirements are still open.


Combined regression verification (2026-11-08): all 710 frontend tests across
79 files pass with a dedicated writable temporary directory and two workers.
The initial sandbox run failed during transform-file loading, before those
suites could execute. The complete Python runtime suite runs 361 tests:
360 pass and one is skipped. Its initial sandbox run had six failures involving
loopback HTTP/UDP and Windows junction creation; the unchanged suite passes
when those host capabilities are available. No assertions were weakened.
These checks validate source behavior; matched deployment and a real worker
conversation/stop/reconnect acceptance cycle remain outstanding.

A subsequent listener-level conversation regression verifies a single exact-run
stop reaches the harness once, records the same attempt as cancelled, and starts
no additional model turn or project-channel chat. All 13 conversation tests pass.
The harness in this check is a deterministic fixture; actual provider cancellation
and the rendered end-to-end flow still require live acceptance.

Scheduler integration found a separate transport bug: terminal handling queried
only the legacy worker_chat table. A fresh conversation-only journal therefore
failed at completion (no such table); an older journal could miss a new Stop.
Both transports now expose stop_requested(attempt), and the scheduler uses that
contract. A regression reproduced the database failure before the fix and now
proves Stop wins raced completion, preserves the spent turn, reports confirmed
cancellation and permits the next eligible task. All 65 task-policy and 27
chat/conversation tests pass. No live host configuration was changed.

Task-policy runs with conversation chat and result reporting enabled now enqueue
a fixed operational result in the dedicated conversation as well as the existing
coordinator summary. Both entries are committed with the terminal transition;
retries retain their original identity and payload under the existing persisted
retry ceiling. The conversation result identifies task/run and distinguishes
confirmed cancellation, review, waiting and continuation without publishing raw
answers or granting acceptance. Legacy channel-only reporting is unchanged.
Tests cover a Stop/completion race followed by another task, both conversation
results, and uncertain publication replaying one frozen payload.
The full runtime regression after these changes ran 366 tests: 365 passed and
one skipped. This remains source/fixture evidence, not live deployment acceptance.

Clean committed-source image 58f6677 builds successfully. The initial build caught
an unsupported Testing Library queryByRole exact option in a regression test;
an anchored name matcher fixed it without changing the assertion. An isolated
restore of the running board backup then applied conversation and parent-event
migrations, became healthy, and preserved row counts across all 78 pre-existing
tables. Rehearsal containers were removed; the live board remains unchanged.
This verifies upgrade readiness, not real-worker control acceptance or the pending
reparent endpoint. The npm build reported a high-severity transitive undici
advisory; dependency remediation remains to be reviewed before release.

The jsdom development dependency advisory is remediated by refreshing only the
undici lockfile entry from 7.29.1 to compatible 7.30.2. Fresh isolated npm ci reports
zero known vulnerabilities and the production build passes. The Linux frontend
run passed 700 tests and skipped one, but two suites lacked the viewer fixture
assets in the temporary test image. With those tracked assets mounted read-only,
all nine tests in the affected suites passed. Shared host node_modules was not
modified. The previously rehearsed app image predates this lockfile update.

Historical trial #1154 was independently inspected. Its saved final answer contains
the requested steering marker, but has no retained tool items. Its review also
confused the 20-run page limit with the 60-event display limit at the deployed
revision. The board task now records these corrections and remains open for exact
retained-board activity or a matched live trial. This artifact alone cannot prove
active tool rendering, steering timing or transport reconnect acceptance.

Terminal conversation results now carry a validated resultState. The API accepts
this field only on worker-authored results with task/run identity. Stop delivery
changes to confirmed cancellation only after its authenticated receipt and a later
matching worker result; prose, stale results and other identities cannot confirm it.
Validation: 14 conversation/draft UI tests, two scheduler/outbox regressions and
all six conversation API tests pass; the clean container build passes. API tests
used a checked isolated subnet and removed their own fixtures. Live activation
and actual provider cancellation acceptance remain outstanding.

Real-browser verification (2026-11-08) now exercises the compiled application
against a disposable real API/database, rather than mocked responses. Synthetic
worker conversation history rendered once; a message sent through the composer
persisted across a full page reload without duplication; a separate API publication
appeared in the open conversation without navigation or refresh. The activity
connection showed Live. These checks used the previously built 0784ab9 test image,
a checked disposable subnet and a loopback-only port, with no model calls or live
credentials. The initial internal-network fixture could not publish its UI port;
it was removed before retrying with checked bridge networking. Both fixture
projects and networks were removed afterward. This does not establish real Codex
steering/cancellation or offline/reconnect behavior; those acceptance gaps remain.

The subsequent disposable-browser pass closes the browser reconnect gap: with
the browser context offline, a separate real API client posted a message. It was
absent while offline and recovered once on reconnect. An unsent draft survived
both reconnection and full reload. A second check forwarded a composer POST to
the real server but deliberately dropped its successful response. The UI retained
Retry same message across reload; retry produced exactly one rendered entry and
one persisted API row. No new model turn or worker execution was involved. The
dedicated browser, containers and network were removed after verification.
Actual provider steering/cancellation and matched live activation remain open.

Review-to-next-task no longer needs a CLI-only acceptance path in the new
conversation transport. A worker-authored review result offers Record review
acceptance, which prepares an exact-result command and requires an integration
note and separate send. The host requires its configured decision principal and
fresh work consent, the latest finished local attempt, an inactive review state,
and a board task already marked done. It preserves spent turns and records the
acceptance and receipt ledger atomically. Quarantine, other reviewers and stale
results cannot use this path. A failed receipt publication retries the same
decision without reapplying it. This source change still needs matched deployment;
existing legacy runtime configuration is unchanged.

Validation for conversation review acceptance: 84 runtime conversation/scheduler
tests, 15 UI/draft tests, TypeScript checking and all seven isolated conversation
API tests pass, including the application container build. The first runtime
attempt hit sandbox temporary-directory permissions; a later negative-case test
needed its decision-ledger fixture initialized before resetting it. Both failures
were resolved before the passing run. Disposable API resources were removed.

## Matched activation preparation (2026-11-08)

Committed revision 5058eb7 produced both `agentboard-app:prototype-5058eb7` and
`agentboard-mcp:prototype-5058eb7` from Git archives, excluding local/private
files. Restoring the live-board backup into isolated containers and starting the
candidate reached schema count 67, preserved row counts across 78 existing tables
and passed readiness. Rehearsal containers were removed; production is unchanged.

A separate SQLite backup of worker 1's current journal was opened with the new
runtime and conversation transport. All 32 task states/budgets, five saved
questions, the channel cursor and identity binding were preserved. The actual
journal/configuration was never changed and no provider was started. The first
rehearsal helper lacked the launcher-equivalent runner import path; correcting
that helper allowed the preservation assertions to run and pass.

Activation still requires an idle host checkpoint, private backups, the matched
server/gateway rollout and explicit transport configuration. Keep existing
legacy questions in their original namespace. Verify loaded plugin discovery
after reconnect: the current session still lacks issue/milestone tools despite
their presence in the prepared source image. Then exercise actual Codex guidance,
question answering, Stop, review acceptance and the next eligible assignment.
Task #1192's parent endpoint and the reviewed backlog regrouping remain unfinished;
the parent-event migration alone is not that feature's implementation.

Transition regression found and fixed a question-ID collision before activation:
channel and conversation sequences may reuse the same integer. Selecting the
first pending question before checking its transport silently skipped a legitimate
answer in either direction. Both paths now choose within their own namespace.
Two tests reproduced the failures, then passed with all 86 conversation/scheduler
tests. The correction preserves legacy question IDs and spent budgets; runtime
activation must include it rather than the older prepared runtime revision.

Review results now replace their acceptance action with a confirmed label when
the loaded history contains the exact acceptance command and a later receipt
from that worker for the same task/run. Other authors, refused receipts and
uncorrelated history cannot hide the action. This is a presentation change;
the host still validates every decision. All 16 conversation/draft tests and
TypeScript checking pass. The first sandboxed test run lost a temporary module
cache file; the focused rerun outside that sandbox passed. Live activation is
still pending.

## Approved local activation (2026-11-08)

The operator approved local deployment and switching worker 1. A fresh backup
restore with candidate 482ab65 preserved 78 existing table counts and reached
schema 67. The live app and central MCP were replaced without replacing the
database/blob containers. A Compose project-name mismatch briefly created a
duplicate gateway; it was removed and the existing named project was updated.

Actual startup exposed a gap missed by in-memory configuration tests:
`board_chat_transport` had value validation but was absent from the allowed-fields
list. Revision 519b858 fixes the allowlist and tests loading a saved configuration,
including rejection of invalid transports and unknown policy fields. All 87
conversation/scheduler tests pass with the canonical runtime import path; the
first direct test invocation lacked that path and failed imports. Worker 1 was
started from a frozen 519b858 snapshot with conversation transport. Its process,
authenticated endpoint, 32 task states/budgets, five questions and unchanged
remaining configuration were verified against the pre-switch private backup.
App and MCP packages were rebuilt to include the startup correction as well.

This proves activation and state preservation, not the remaining live provider
steering/answer/stop/review cycle. Existing question #1192 remains a legacy-channel
question and still needs its authorized operator reply; transport migration does
not grant the coordinator decision authority or silently resolve it.

## Live control evidence (8 November 2026)

Matched deployment 519b858 has exercised real Codex controls. Trial #1195 has
an exact-run stop command, authenticated stop-requested receipt and cancelled
result (conversation entries 4/5/6). Trial #1196's second run has guidance,
steering-accepted and review results (entries 10/11/12/13); its saved checklist
contains STEERING-1196-APPLIED. Independent review integrated that artifact in
d1a4a75 and completed the board task. Its first attempt failed on a missing input;
recovery supplied that input after inspecting partial effects and retained usage.

The latest host check confirms listener PID 29988 is alive, with #1196 still
awaiting operator review acceptance and #1198 ready but blocked by that review.
The next-task transition remains unproven. #1192 still awaits its operator answer.
The browser displayed durable conversation/results, but automation could not
reliably verify Chrome's URL for the remaining actions. The operator actions
were requested; no different identity or CLI acceptance replaced those UI checks.

New source UI offers Answer this question directly beside worker questions.
Selection prepares an exact question/task/run draft; Send answer remains separate.
Only a matching authenticated worker receipt marks delivery. The server and host
still revalidate question state, decision authority and allowance. All 18
conversation/draft tests pass, including unrelated/refused/forged receipt cases.
This addition is not yet deployed. Live operator answer/review/next-task checks,
installed-plugin discovery, parent mutation and backlog reconciliation remain
required before this prototype can be called complete.
