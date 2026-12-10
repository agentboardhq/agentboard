using System.Text.Json;
using AgentBoard.Api.Messages;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Coordination;

public sealed partial class TaskStore
{
    public async Task<BoardTask?> UpdatePlanningAsync(long id, TaskPlanningRequest input, string agent,
        bool isAdmin, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        if (input.EstimatedWorkHours is < 0 or > 1000000)
            throw new CoordinationRequestException("Estimated work hours must be between 0 and 1000000.");
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // Serialize authority and version with claims; an expired assignee is not an editor.
        await using var row = new NpgsqlCommand("""
            SELECT state='claimed' AND assignee=$2 AND lease_expires_at >= clock_timestamp()
            FROM tasks WHERE id=$1 FOR UPDATE
            """, connection, transaction);
        row.Parameters.AddWithValue(id);
        row.Parameters.AddWithValue(agent);
        var held = await row.ExecuteScalarAsync(ct);
        if (held is null) return null;
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        var task = (await ReadAsync(connection, transaction, id, ct))!;
        if (!isAdmin && task.CreatedBy != agent && await row.ExecuteScalarAsync(ct) is not true)
            throw new TaskPlanningForbiddenException();
        if (task.Version != input.ExpectedVersion)
            throw new CoordinationConflictException("The task version changed; read it again before updating planning.");
        if (task.EstimatedWorkHours == input.EstimatedWorkHours && task.PlannedStartAt == input.PlannedStartAtUtc
            && task.DueAt == input.DueAtUtc) return task;
        // Keep the audit in the event's note, not provenance meta: estimates are not measured usage.
        var note = JsonSerializer.Serialize(new {
            previous = new { estimatedWorkHours = task.EstimatedWorkHours, plannedStartAt = task.PlannedStartAt, dueAt = task.DueAt },
            current = new { estimatedWorkHours = input.EstimatedWorkHours, plannedStartAt = input.PlannedStartAtUtc, dueAt = input.DueAtUtc }
        });
        await using var cmd = new NpgsqlCommand("""
            WITH changed AS (
                UPDATE tasks SET estimated_work_hours=$2, planned_start_at=$3, due_at=$4,
                    version=version+1, updated_at=now() WHERE id=$1 RETURNING id,state
            ) INSERT INTO task_events(task_id,event,actor,state,note,meta,principal)
              SELECT id,'planning_updated',$5,state,$6,$7,$8 FROM changed
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Numeric, Value = (object?)input.EstimatedWorkHours ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)input.PlannedStartAtUtc ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)input.DueAtUtc ?? DBNull.Value });
        cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.AddWithValue(note);
        cmd.Parameters.Add(Meta.Parameter(input.SuppliedMeta));
        cmd.Parameters.Add(Principal());
        await cmd.ExecuteNonQueryAsync(ct);
        var updated = await ReadAsync(connection, transaction, id, ct);
        // The audit insert may have waited beyond the lease. A creator or administrator
        // still has independent authority, but a holder alone must remain live at commit.
        if (!isAdmin && task.CreatedBy != agent && await row.ExecuteScalarAsync(ct) is not true)
            throw new TaskPlanningForbiddenException();
        await transaction.CommitAsync(ct);
        return updated;
    }
}

public sealed class TaskPlanningForbiddenException : Exception;
