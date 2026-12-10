# Task planning

Tasks carry optional `estimatedWorkHours`, `plannedStartAt`, and `dueAt`.
Effort is estimated person-hours: fractional values and zero are valid; an absent
estimate is unknown, not zero. Values must be between 0 and 1,000,000 hours.
These fields never change claim eligibility, lease duration, worker allowances,
or actual usage. Existing `notBefore` remains an enforced claim gate.

Create accepts optional planning fields. `PUT /tasks/{id}/planning` replaces all
three, requiring their explicit values (null clears), `expectedVersion`, and the
actor. The creator, live holder or administrator may edit, including closed work.
A stale version returns 409. A same-value replacement at the current version is
a no-op. Changes increment task version but not the title/body revision and append
`planning_updated` with previous/current values in the event note. Provenance
remains separate from planning and measured usage.

Create retries compare planning against an immutable creation snapshot and return
the current task, so later edits neither break a valid retry nor reset its values.
Migration 014 backfills that snapshot from the previously immutable deadline and
leaves the new estimate/start fields unset on existing tasks.

API times normalize to UTC; offset-free inputs follow the existing API convention
of UTC. MCP takes ISO timestamps with offsets. The UI displays/edits local times,
sends explicit UTC instants and preserves untouched server timestamps exactly.
Past deadlines are allowed and continue to drive the existing overdue/project
health signal. No estimate rollup is introduced: parent and child efforts are
independent and must not be summed implicitly by future workload/timeline views.

Listing supports `hasEstimate=true|false` and exclusive `plannedBefore` alongside
existing deadline filters. The UI exposes these filters and planning in task
creation, details, lists and Kanban cards. MCP exposes the creation fields and
`set_task_planning`, whose replacement semantics match the API.

Acceptance includes the isolated API regression in `tests/task-planning.test.mjs`
and frontend editing tests in `TaskPlanning.test.tsx`. A build alone is not runtime
acceptance. No live deployment is implied by these source changes.
