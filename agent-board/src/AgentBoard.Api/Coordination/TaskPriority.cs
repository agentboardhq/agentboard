using AgentBoard.Api.Messages;
using Npgsql;
namespace AgentBoard.Api.Coordination;

public sealed partial class TaskStore
{
    public async Task<BoardTask?> UpdatePriorityAsync(long id, TaskPriorityRequest input, string agent, bool isAdmin, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // Keep authority, optimistic version and history under the same row lock as concurrent claims.
        // Priority is metadata: even closed work may be corrected, without changing its lifecycle.
        // Whether the caller holds a LIVE claim is decided in the lock statement itself, on the database's
        // clock -- the one every lease is measured by -- so a lease cannot lapse or be renewed between the
        // check and the write. The stored row alone is not enough: a claimant whose lease ran out still
        // appears there as assignee of a 'claimed' row, while every reader already sees the task as open
        // and anyone may take it (#498).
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
            throw new TaskPriorityForbiddenException();
        if (task.Version != input.ExpectedVersion)
            throw new CoordinationConflictException("The task version changed; read it again before updating priority.");
        if (task.Priority == input.Priority) return task;
        await using var cmd = new NpgsqlCommand("""
            WITH changed AS (
                UPDATE tasks SET priority=$2, version=version+1, updated_at=now() WHERE id=$1 RETURNING id,state
            ) INSERT INTO task_events(task_id,event,actor,state,note,meta,principal)
              SELECT id,'priority_updated',$3,state,'Priority: ' || $4 || ' -> ' || $2 || '.', $5, $6 FROM changed
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(input.Priority);
        cmd.Parameters.AddWithValue(agent); cmd.Parameters.AddWithValue(task.Priority);
        cmd.Parameters.Add(Meta.Parameter(input.SuppliedMeta));
        cmd.Parameters.Add(Principal());
        await cmd.ExecuteNonQueryAsync(ct);
        var updated = await ReadAsync(connection, transaction, id, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return updated;
    }
}
public sealed class TaskPriorityForbiddenException : Exception;
