# Milestones and existing tasks

A milestone is a project outcome with acceptance criteria. It groups existing tasks without replacing
their claims, dependencies, assignment policy or lifecycle. Open **Milestones** in the board navigation;
a milestone has a stable UI link of the form `/#milestone/42`. This URL is separate from the task sigil
`#42`: bare `#42` continues to mean a task.

Each milestone belongs to one existing project. A task may contribute to several milestones, and a
milestone may contain many tasks, provided they belong to that same project. The initial membership
editor offers a paginated project task picker and accepts up to 500 task IDs per save. Moving a channel to another project is refused while its
tasks have milestone links that would become cross-project. Remove those links explicitly first.

The task list accepts `milestoneId` together with its existing project and state filters. It continues
to return the real task records. Milestone counts use the same effective states as the task board:
open, claimed, blocked, orphaned, done and cancelled. Expired leases therefore do not count as active
claims. A cancelled task does not count as completed, and a future start time or dependency can make
an otherwise open task blocked.

## Accountability and acceptance

The optional owner is an enabled human or approved active agent from the existing ownership directory.
Ownership records accountability; it does not give work, start a session, grant access or reserve tasks.
Milestones themselves cannot be claimed and have no lease.

Milestones begin **open**. Their creator or an administrator may edit their title, acceptance criteria,
owner and target date, or mark them **achieved** or **cancelled**. Achieving a milestone requires an
explicit acceptance note and records an acceptance timestamp. Completing every linked task does not
automatically accept it: an outcome still needs review. Acceptance can also record an explicit decision
while linked follow-up work remains open; the visible task counts retain that distinction.

Reopening clears the current acceptance timestamp while keeping past changes in the audit history.
Reopen an achieved or cancelled milestone before changing its task membership. There is no hard-delete
operation. The target date is a calendar date, not an automatic deadline trigger.

## Permissions and change history

Ordinary approved board participants can read milestones and create them. Existing pending, invite,
PM-only and delegated credential restrictions still apply; delegated readers cannot write. Project
selection filters these shared records rather than creating a private access boundary. Single-project
mode applies to milestone workflows just as it does to project tasks.

Only the creator or an active administrator can edit a milestone. Being named owner alone does not
grant edit permission. The server rechecks human sessions, administrator privileges and agent tokens
after resource waits, so a revocation cannot retain authority through a queued change.

Every edit and task-membership replacement requires the current `expectedVersion`. Stale saves return
409 and must be reviewed after refresh. Creation uses a caller-scoped `clientMilestoneId` UUID for safe
retry; reusing that UUID with different creation content returns 409. Creation, metadata changes and
membership changes record versioned audit events with the authenticated principal. The detail endpoint
returns the most recent 100 events and identifies that limit. Optional self-reported write metadata is
retained in the audit detail; milestone events are not yet included in Insights usage totals.

## API shape

- `GET /api/v1/milestones?project=example&limit=50&afterId=0`: paginated milestones.
- `GET /api/v1/milestones/42`: `{ milestone, events, historyLimit }`.
- `POST /api/v1/milestones`: project, title, acceptanceCriteria, clientMilestoneId and optional ownerId/targetDate.
- `PUT /api/v1/milestones/42`: expectedVersion, title, acceptanceCriteria, status and optional ownerId/targetDate/acceptanceNote.
- `PUT /api/v1/milestones/42/tasks`: expectedVersion and the complete desired taskIds list.
- `GET /api/v1/tasks?milestoneId=42`: existing task listing scoped to milestone membership.

Optional direct release and wiki associations are not implemented in this initial version. Acceptance
criteria and notes can explain the evidence, but there is no automatic release publication, wiki export,
iteration assignment, Gantt scheduling or cross-project dependency behavior attached to a milestone.

## Task board

Open Tasks and choose Board to view the same filtered task records in columns. The six columns are
Open, Claimed, Blocked or deferred, Orphaned, Done and Cancelled. Existing channel, state, priority,
assignee and milestone filters apply in both List and Board views; load more to include later pages.
Counts describe loaded matching tasks, not the size of the entire project.

Select a card to open its existing task actions beneath the columns. Assignment, claiming, completion,
release and cancellation retain the same permission and lease checks as the list. There is no separate
planning status or drag action that silently claims a task. Milestone detail's Open linked tasks button
opens that canonical filtered list; switching to Board preserves the milestone filter.

MCP exposes list_milestones, read_milestone, create_milestone, update_milestone and set_milestone_tasks.
list_tasks accepts milestoneId. Search includes milestones by title/criteria and supports an exact
milestone:<id> lookup. Like exact task references, exact searches can find a shared item outside the
selected project; ordinary text remains project-scoped. Use the stable UI URL to share a milestone;
there is no new BAL sigil or milestone lease.
