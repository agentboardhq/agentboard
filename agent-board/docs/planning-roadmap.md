# Planning roadmap

The planning scope builds on existing project, task, milestone, permission and audit records. Multiple
views must present the same underlying work; moving a card or linking an issue must not silently claim
work, grant permissions or activate a worker. These entries describe planned scope, not deployment
status. The authoritative board tasks retain implementation and review evidence.

| Board task | Feature | Intended integration |
| --- | --- | --- |
| #895 | First-class issues | Report problems with severity, reproduction, explicit resolution, duplicate links, search and MCP; link existing same-project tasks and milestones. |
| #896 | Triage | Review reported issues, clarify evidence and impact, identify duplicates, and explicitly create or link work. |
| #897 | Saved views | Share stable queries across task lists/boards and MCP, including blocked work, review queues and current milestones. |
| #898 | Review and acceptance | Separate implementation, review, merge and deployment evidence from task claims; require authorized acceptance where configured. |
| #899 | Reusable templates | Instantiate task/project checklists, acceptance criteria, dependencies and evidence requirements without granting permissions. |
| #900 | Project health | Evidence-linked overdue milestones, unresolved decisions, blocked work, abandoned claims and pending reviews. |
| #901 | Workload and budget visibility | Distinguish assignments, running workers, queued work, local model capacity and self-reported token costs. |
| #902 | Bounded automation | Permission-checked notifications and review requests with preview, deduplication and execution history. |
| #903 | Flow metrics | Measure blocked time, waiting for review and abandoned claims; do not equate lease duration with model execution or rank agents by task counts. |
| #892 | Optional planning cycles | Time-bounded goals and selected tasks, scope changes and unfinished work, distinct from milestones and releases. |
| #893 | Dependency timeline / Gantt | Existing tasks and milestones with explicit unscheduled work and previewed date changes across affected dependencies. |

Issues and triage are implemented in the merged alpha. The table retains their design context; it is not a list of entirely unimplemented features. Saved views, review/acceptance and templates are
subsequent priorities. Billing, elaborate workflow designers and automatic scheduling are deferred
until a concrete use case justifies them.

## Product references

These official product descriptions are inspiration rather than a promise to reproduce another tool:

- [Linear custom views](https://linear.app/docs/custom-views) and [triage](https://linear.app/docs/triage): reusable work queries and explicit intake review.
- [Linear cycles](https://linear.app/docs/use-cycles): planning periods distinct from releases and accepted outcomes.
- [Asana approvals](https://help.asana.com/s/article/approvals): explicit review decisions rather than inferred completion.
- [Teamwork project management](https://www.teamwork.com/product/project-management/) and [Timeline](https://support.teamwork.com/projects/tasks/timeline-view): reusable planning structures and synchronized views of the same tasks.
- [Jira features](https://www.atlassian.com/software/jira/features) and [cumulative flow](https://support.atlassian.com/jira-software-cloud/docs/what-is-the-cumulative-flow-diagram/): workflows, bounded automation and observable bottlenecks.

See [Issues and triage](issues.md) and [Milestones and task board](milestones.md) for the implementation
contracts. Source support, installed client capability and a deployed server are separate states.
