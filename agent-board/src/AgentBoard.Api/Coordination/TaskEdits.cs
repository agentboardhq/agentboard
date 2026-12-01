using AgentBoard.Api.Messages;
using Npgsql;
namespace AgentBoard.Api.Coordination;

/// <summary>
/// Editing a task's wording, with every wording kept (#493). The shape is the wiki's: one full row per
/// revision, the original always readable, the current text on the task row itself.
/// </summary>
public sealed partial class TaskStore
{
    /// <summary>
    /// Replaces the title and/or body under the task's version, keeping what it replaced. Null when the
    /// task does not exist; the task unchanged, and no event, when the edit changes nothing -- the same
    /// no-op rule as priority, so a retried edit cannot inflate the history.
    ///
    /// <para>WHO: the creator, the agent holding a LIVE claim, or an admin: the people answerable for what
    /// the task says. Live means the lease has not run out. A claimant whose lease lapsed has, as far as
    /// every reader of this board can see, let the task go -- it shows as open -- so it no longer speaks for
    /// the task; the stored row still saying claimed is bookkeeping, not authority. A closed task can still
    /// be edited, deliberately: a finished task with a wrong fact in it is exactly the case that started
    /// this, and refusing would leave it wrong forever. The revision records the state it was saved in,
    /// so such an edit reads as a correction of finished work, not as the text the work was done against.</para>
    /// </summary>
    public async Task<BoardTask?> EditAsync(long id, EditTaskRequest input, string agent, bool isAdmin, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        if (input.Title is null && input.Body is null)
            throw new CoordinationRequestException("Give a new title, a new body, or both.");
        if (input.Title is not null && string.IsNullOrWhiteSpace(input.Title))
            throw new CoordinationRequestException("A task title needs 1 to 200 non-whitespace characters.");

        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // The same row lock claims take, so an edit and a claim on one task are ordered, and the revision
        // number read below cannot be taken twice by two concurrent edits. Whether the caller holds a live
        // claim is decided in the same statement, under that lock and on the database's clock -- the clock
        // every lease on this board is measured by -- so a lease cannot lapse or be renewed between the
        // check and the write.
        bool liveHolder;
        await using (var row = new NpgsqlCommand("""
            SELECT state='claimed' AND assignee=$2 AND lease_expires_at >= clock_timestamp()
            FROM tasks WHERE id=$1 FOR UPDATE
            """, connection, transaction))
        {
            row.Parameters.AddWithValue(id);
            row.Parameters.AddWithValue(agent);
            var held = await row.ExecuteScalarAsync(ct);
            if (held is null) return null;
            liveHolder = held is true;
        }
        var task = (await ReadAsync(connection, transaction, id, ct))!;
        if (!isAdmin && task.CreatedBy != agent && !liveHolder)
            throw new TaskEditForbiddenException();
        if (task.Version != input.ExpectedVersion)
            throw new CoordinationConflictException(
                $"The task changed since version {input.ExpectedVersion}; it is now version {task.Version}. Read it again before editing it.");

        var title = input.Title ?? task.Title;
        var body = input.Body ?? task.Body;
        if (title == task.Title && body == task.Body) return task;

        // Revision 1 is the creation text, written now from the row as it stood, because until this
        // moment the row WAS the only copy of it. Its state is the one recorded when the task was created
        // -- open, or claimed if it was created already assigned -- not the state the task is in now.
        if (task.Revision == 1)
        {
            await using var original = new NpgsqlCommand("""
                INSERT INTO task_revisions(task_id,revision,title,body,edited_by,edited_at,state)
                SELECT t.id, 1, t.title, t.body, t.created_by, t.created_at,
                       coalesce((SELECT e.state FROM task_events e WHERE e.task_id=t.id AND e.event='created'
                                 ORDER BY e.id LIMIT 1), 'open')
                FROM tasks t WHERE t.id=$1
                ON CONFLICT (task_id, revision) DO NOTHING
                """, connection, transaction);
            original.Parameters.AddWithValue(id);
            await original.ExecuteNonQueryAsync(ct);
        }

        var revision = task.Revision + 1;
        var changed = (title != task.Title, body != task.Body) switch
        {
            (true, true) => "title and body",
            (true, false) => "title",
            _ => "body",
        };
        var summary = $"Revision {revision}: {changed} edited" + (input.Note is { Length: > 0 } note ? $" -- {note}" : ".");
        if (summary.Length > 2000) summary = summary[..1997] + "...";

        await using (var cmd = new NpgsqlCommand("""
            WITH saved AS (
                INSERT INTO task_revisions(task_id,revision,title,body,edited_by,state,note)
                SELECT id, $2, $3, $4, $5, state, $6 FROM tasks WHERE id=$1
                RETURNING task_id
            ), updated AS (
                UPDATE tasks SET title=$3, body=$4, revision=$2, edited_at=now(), edited_by=$5,
                                 version=version+1, updated_at=now()
                WHERE id=(SELECT task_id FROM saved) RETURNING id, state
            )
            INSERT INTO task_events(task_id,event,actor,state,note,meta,principal)
            SELECT id, 'edited', $5, state, $7, $8, $9 FROM updated
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(revision);
            cmd.Parameters.AddWithValue(title);
            cmd.Parameters.AddWithValue(body);
            cmd.Parameters.AddWithValue(agent);
            cmd.Parameters.AddWithValue((object?)input.Note ?? DBNull.Value);
            cmd.Parameters.AddWithValue(summary);
            cmd.Parameters.Add(Meta.Parameter(input.SuppliedMeta));
            cmd.Parameters.Add(Principal());
            await cmd.ExecuteNonQueryAsync(ct);
        }
        var updated = await ReadAsync(connection, transaction, id, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return updated;
    }

    /// <summary>
    /// Every wording of a task, oldest first. Null when the task does not exist. An unedited task has no
    /// stored revisions, and answers with its own row as revision 1 -- which is what it is.
    /// </summary>
    public async Task<IReadOnlyList<TaskRevisionDto>?> RevisionsAsync(long id, CancellationToken ct)
    {
        if (await GetAsync(id, ct) is not { } task) return null;
        await using var cmd = db.CreateCommand("""
            SELECT revision, title, body, edited_by, edited_at, state, note
            FROM task_revisions WHERE task_id=$1 ORDER BY revision
            """);
        cmd.Parameters.AddWithValue(id);
        var items = new List<TaskRevisionDto>();
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
            while (await reader.ReadAsync(ct))
            {
                var revision = reader.GetInt32(0);
                items.Add(new TaskRevisionDto(id, revision, reader.GetString(1), reader.GetString(2),
                    reader.GetString(3), reader.GetDateTime(4), reader.GetString(5),
                    reader.IsDBNull(6) ? null : reader.GetString(6), revision == task.Revision));
            }
        if (items.Count == 0)
        {
            // The state it was CREATED in, exactly as a stored revision 1 records it, so the same revision
            // reads the same before and after the task's first edit.
            await using var created = db.CreateCommand("""
                SELECT coalesce((SELECT state FROM task_events WHERE task_id=$1 AND event='created' ORDER BY id LIMIT 1), 'open')
                """);
            created.Parameters.AddWithValue(id);
            var state = (string)(await created.ExecuteScalarAsync(ct))!;
            items.Add(new TaskRevisionDto(id, 1, task.Title, task.Body, task.CreatedBy, task.CreatedAt, state, null, true));
        }
        return items;
    }
}

public sealed class TaskEditForbiddenException : Exception;
