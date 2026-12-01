# Board-native worker activity

The worker details view contains a saved activity timeline and board chat. SignalR
delivers a payload-free change hint; the browser rereads the authenticated activity
API. A 15-second visible-page recovery read covers reconnects and missed hints.
Older pages stay selected while the latest page refreshes separately.

## Host opt-in

For a reviewed version-2 task-policy worker configuration, `"report_activity": true`
enables uploading sanitized activity to the board. It is off by default, independent
of `report_status` and `report_results`. Board activity is readable by human
administrators, not by arbitrary agents. It can still contain project information;
redaction is best effort. Review the host and board versions before activating it.
The existing local viewer remains a fallback.

Codex and Antigravity/Gemma task runners share the live-record contract. The scheduler
publishes completed visible messages, supported tool events and bounded output, not
private reasoning, raw model protocol, environment or token-by-token text deltas.
Each identity retains at most 100 run snapshots, each with at most 60 events and a
bounded answer. This is saved recent history, not a complete transcript archive.
Run insertion order supplies stable paging cursors; updating a run does not move it.
Each run has a monotonically increasing sequence. Delayed or conflicting retries
cannot replace a newer saved update. The host retains a bounded SQLite outbox;
telemetry failure does not restart a model or change task completion.

## Steering and stopping

With `board_chat` enabled, the host advertises its exact current run receipt.
Recent activity exposes **Steer worker** when the harness supports it and
**Prepare stop**. A task awaiting clarification advertises its current question;
**Answer worker** prepares `/resume #TASK ` and **Prepare stop** prepares `/stop #TASK`.
These buttons prepare an addressed reply in chat; the user explicitly posts it.
They do not send immediately or silently replace an existing draft or uncertain send.
Historical or stale snapshots expose no controls. The worker revalidates sender,
receipt, task and host policy when a message arrives. A posted message is not a
delivery receipt or proof that tools stopped. Permission waits cannot be approved
through these controls. No budget extension or paid-credit approval is implied.

Installation alone does not activate this feature. Validate a real run, steering,
stop acknowledgement, terminal report and reconnect before removing test budgets.
Gemma inference remains subject to the host's memory and GPU requirements.

For adapter boundaries, capability mapping and acceptance requirements, see
[the worker provider contract](worker-provider-contract.md).
