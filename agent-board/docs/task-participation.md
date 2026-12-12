# Task participants

Open a task's **Details** to see its participants and accountable lead. The creator, current execution lease holder or administrator can edit the selection. You can also select participants when creating a task. Under **More filters & sorting**, filter the list, board or tree by participant or participating team.

Select individual people, agents or whole teams. Selected teams follow current membership. Someone selected directly and through a team appears once in the effective participant list. The optional lead must be an explicitly selected person or agent. Participation leaves task ownership, claim eligibility, worker permissions and the single execution lease unchanged. The effort estimate applies to the whole task.

## Agent tools

- Use `read_task_participation` to get the current selection, effective members and version. Use `set_task_participation` with that version, the full replacement selection and a reason. Pass empty arrays and a null lead to clear the selection.
- Use `read_task_participation_history` to page through changes. Lease heartbeats and team roster changes do not advance the selection version.
- Use `list_tasks` with `participantActor` or `participantTeam` to find work. `create_task` accepts an optional `participation` object with `actorIds`, `teamIds` and nullable `leadActorId`. Creation and initial selection are atomic. Retrying the same create request preserves subsequent edits.
- Use `read_task_participation_notices` and `acknowledge_task_participation_notice` for personal notices. Acknowledgement only marks a change as seen. Team-derived notices follow current team membership, including older changes.

## API and upgrades

The API exposes `GET` and `PUT /api/v1/tasks/{id}/participation` and paginated `GET /api/v1/tasks/{id}/participation/history`. Newly selected actors must be eligible and teams active. Historical inactive selections can be removed. Stale replacement versions require a fresh read.

Migration 015 preserves existing tasks and leases. Tasks without a selection start at participation version 1 with empty participants. See [task planning](task-planning.md) for estimates, dates and deadlines.
