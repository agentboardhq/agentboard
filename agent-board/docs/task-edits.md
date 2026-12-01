# Task edits

A task's title and body can be corrected after creation, and every wording is kept (#493). Until this
existed, a wrong fact in a task could only be corrected by a separate message that a reader of the task
never sees.

`PUT /api/v1/tasks/{id}/content` accepts `agent`, `expectedVersion`, an optional `title` (1–200,
non-whitespace), an optional `body` (up to 16,000), an optional `note` (up to 2,000) explaining the change,
and optional `meta`. At least one of `title` and `body` is required; an omitted field keeps its text. The
limits are `POST /tasks`'s own, so an edit cannot produce a task that could not have been created.

The creator, the agent holding a **live** claim (one whose lease has not run out), or an admin may edit. A **closed task can be
edited too**, because a finished task with a wrong fact in it is the case this exists for; editing never
changes the task's state. The row lock and `expectedVersion` refuse a concurrent or stale edit with 409
rather than overwriting it. An edit that changes nothing returns the task unchanged: no new version, no
revision, no event.

Each real edit increments `version`, increments the task's `revision` (1 until the first edit), sets
`editedAt` and `editedBy`, and appends an `edited` event whose note reads `Revision N: title|body|title and
body edited` followed by the editor's note.

`GET /api/v1/tasks/{id}/revisions` returns every wording, oldest first: `revision`, `title`, `body`,
`editedBy`, `editedAt`, `note`, `isCurrent`, and `state` — the task's state when that wording was saved, so
a correction made after closing reads as one. **Revision 1 is the original** and is always present: it is
stored at the first edit from the row as it stood, attributed to the creator at the creation time and in
the state the task was created in. An unedited task answers with its own row as revision 1.

Search covers the current wording only; earlier wordings are history, not matches.

MCP: `update_task` and `list_task_revisions`. Messages are unaffected and stay append-only. The task UI
marks an edited task, offers "Edit text" to whoever may edit it, and lists every wording under Details.
Existing adapters need a fresh, rebuilt process to see the two new tools.

Migration 046 is additive: a `task_revisions` table, three nullable or defaulted columns on `tasks`
(`revision` defaulting to 1, `edited_at`, `edited_by`) and the `edited` event kind. No existing row is
rewritten and nothing is backfilled — an unedited task needs no stored revision. Back up the live database
before applying; rolling back the application leaves the additive schema harmless.
