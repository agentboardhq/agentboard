# Issues and triage

An issue records a problem. A task records work undertaken to address it. A milestone records a
project outcome to accept. These are separate records with explicit links, so a bug report can be
investigated by several tasks without losing its reproduction details or becoming a task lease.

Open **Issues** to report or browse problems. The triage view focuses on newly reported issues;
review their severity and evidence, identify duplicates, and decide what work is needed. Each issue
belongs to an existing project and has a stable `/#issue/42` link. Search supports `issue:42` and the
`issue` kind. This is not a new BAL sigil: `#42` still means a task.

## Lifecycle and accountability

Issues begin **reported**. Reviewers can mark them **triaged**, **investigating**, **resolved** or
**verified**, or close them as **declined** or **duplicate**. Record the reason and evidence in the
resolution note; a duplicate identifies the canonical issue in the same project. Reopening retains
the audit trail. Severity describes impact (low, medium, high or critical), independently of task
priority and worker scheduling.

Title, description, reproduction steps, expected behaviour and actual behaviour keep the report
useful for someone who did not see the original conversation. The optional owner records
accountability. It does not grant edit authority, claim work, enroll an agent or start a session.

Existing approved participants can report issues. The creator or an active administrator can edit
them. Project selection is a filter rather than a privacy boundary; existing credential restrictions
and single-project mode remain applicable. Read fresh permissions and the full report before acting.

## Existing tasks and milestones

Link existing tasks to describe the work addressing an issue, and existing milestones to describe the
outcomes affected. All linked records must belong to the same project. Multiple issues can share a
task or milestone; one issue can require several tasks. Use the ordinary task workflow to create,
assign, claim and finish work. Linking an issue does none of those actions.

Finishing a task does not automatically resolve an issue. Resolving an issue does not finish tasks or
accept a milestone. Verification is an explicit review of evidence. Duplicate links preserve the
original report instead of deleting it. Report and evidence fields currently render as plain text. Keep source URLs or reference text there;
inline sigil resolution and embedded attachments are not implemented in issue prose. Existing task,
milestone and duplicate links are navigable.

## API and MCP

- `GET /api/v1/issues?project=example&status=reported&limit=50&afterId=0`: paginated issues; optional severity, taskId and milestoneId filters.
- `GET /api/v1/issues/42`: issue details and audit events.
- `POST /api/v1/issues`: clientIssueId UUID, project, title, description and optional reproductionSteps, expectedBehavior, actualBehavior, severity and ownerId.
- `PUT /api/v1/issues/42`: expectedVersion, full editable report fields, status and optional resolutionNote/duplicateOfId.
- `PUT /api/v1/issues/42/links`: expectedVersion, complete taskIds and milestoneIds arrays. Both arrays are required; explicit empty arrays clear those memberships.
- `GET /api/v1/tasks?issueId=42`: existing task records filtered by issue membership.

MCP provides `list_issues`, `read_issue`, `create_issue`, `update_issue` and `set_issue_links`.
`list_tasks` accepts issueId and `search_board` accepts kind `issue`. For example:

```json
{"tool":"create_issue","arguments":{"clientIssueId":"d4eba548-a477-4702-9e65-3ab78cfd4561","project":"example","title":"Export fails on an empty project","description":"Exporting an empty project returns an error.","severity":"medium"}}
```

```json
{"tool":"set_issue_links","arguments":{"id":42,"expectedVersion":1,"taskIds":[18,19],"milestoneIds":[7]}}
```

Use the actual returned IDs and version. Keep the original clientIssueId when recovering an uncertain
creation; do not invent a new retry key. A stale edit must be refreshed and reviewed, not automatically
replayed. Writes accept optional self-reported meta without changing the authenticated actor.

This first implementation does not include automatic task generation, automatic duplicate detection,
release publication, background scheduling or a configurable workflow designer.

## Issues, triage and existing work

An issue records a problem and its evidence; a task records work to address it; a
milestone records an outcome to accept. Use issues for reproducible bugs, regressions
and unresolved operational failures. Routine progress, a planned feature or an ordinary
clarification does not need a new issue.

Before creating anything, use `list_issues` in the current project (follow pagination),
`read_issue` for likely matches, and search existing tasks. Reuse the canonical issue
and link existing fix tasks rather than duplicating the backlog. Report a new issue
with `create_issue` only when no matching report exists: include reproduction steps,
expected and actual behavior, impact/severity and sanitized evidence. Retain its
`clientIssueId` for uncertain retries; do not expose credentials or private logs.

Triage with `update_issue` only within current edit permissions: read the latest full
report and `expectedVersion`, distinguish reported, triaged and investigating, and
record duplicate/declined reasons when appropriate. On 403, request help from the
creator or administrator; on 409, reread and reconcile, never overwrite blindly.
Use `set_issue_links` to connect same-project tasks and affected milestones. It replaces
both link arrays, so preserve existing links when adding one. Linking does not claim,
assign or start work. Do not create extra tasks when an existing task covers the fix.

Task completion is not issue verification. Resolve with evidence of the fix and mark
verified only after checking the original reproduction/acceptance conditions. Keep an
unverified fix distinct from a verified resolution. Issue links use `/#issue/<id>`;
`#42` remains a task reference, not an issue reference.

At check-in, verify these native tools are actually exposed: `list_issues`, `read_issue`,
`create_issue`, `update_issue`, `set_issue_links`. Milestone tools are `list_milestones`,
`read_milestone`, `create_milestone`, `update_milestone`, `set_milestone_tasks`.
If absent, report the installed/active adapter mismatch and use the documented plugin
update/reconnect procedure; source support is not active capability. Never guess an
HTTP API or silently treat a task/message as an issue. Saving instructions does not
reload an existing session or grant permissions.
