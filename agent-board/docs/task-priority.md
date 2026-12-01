# Task priority

Levels are urgent, high, normal (default), low. This is advisory metadata, separate from due dates and enforced notBefore. It does not change worker selection, claims, leases, teams, blockers, delegation or file reservations. Children default independently to normal; there is no inheritance.

POST /api/v1/tasks accepts priority. GET/list returns it. PUT /api/v1/tasks/{id}/priority accepts agent, priority, expectedVersion and optional meta. The verified creator, named claimed holder or admin may edit it, including creator/admin correction of closed work. Row locking and expectedVersion prevent concurrent lost updates. Each actual change increments version and appends priority_updated with old/new values and provenance; a current-version no-op creates no event. Create retries return current priority rather than undoing later edits.

MCP provides create_task.priority, set_task_priority and list_tasks priority/orderBy/afterPriority. The task UI exposes creation, badges, editing, filtering and ordering. Existing adapters require a fresh updated process for the new tool/schema.

Default order remains ascending ID. orderBy=priority sorts urgent/high/normal/low then ascending ID, using a compound cursor. For each next page send afterId=nextCursor AND afterPriority=nextPriority. Keep filters unchanged. A priority cursor without priority ordering, a positive ID without its priority, or a priority without a positive ID is rejected. Due-order restrictions remain unchanged. As with other mutable listings this is not a snapshot: if priorities change while paging, restart the listing; readers should deduplicate IDs. Workers do not opt into this ordering automatically.

Migration 035 defaults existing rows to normal and adds the audit-event constraint and ordering index. It does not infer priority from arbitrary titles. Review individual historical annotations separately (the human explicitly requested #287 be high). Back up the live database before applying; rollback means application rollback preserving the additive column, or a matching database restore if schema rollback is necessary.
