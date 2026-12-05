using System.Text.Json;
using AgentBoard.Api.Messages;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Coordination;

public sealed partial class TaskStore
{
    private static async Task LockHierarchyAsync(NpgsqlConnection c, NpgsqlTransaction tx, CancellationToken ct)
    {
        // Create, move, complete and cancel must all finish this statement before reading the tree.
        // A row lock alone leaves a waiting completion/cascade using its pre-move statement snapshot.
        await using var cmd = new NpgsqlCommand("SELECT pg_advisory_xact_lock(826408)", c, tx);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<BoardTask?> SetParentAsync(long id, TaskParentRequest input, string actor, bool admin,
        CancellationToken ct, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        if (string.IsNullOrWhiteSpace(input.Reason)) throw new CoordinationRequestException("An audit reason is required.");
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        await LockHierarchyAsync(c, tx, ct);
        var ids = new List<long>();
        await using (var tree = new NpgsqlCommand("""
            WITH RECURSIVE subtree AS (
                SELECT id FROM tasks WHERE id=$1
                UNION SELECT t.id FROM tasks t JOIN subtree s ON t.parent_id=s.id
            ) SELECT id FROM subtree ORDER BY id
            """, c, tx))
        {
            tree.Parameters.AddWithValue(id);
            await using var r = await tree.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) ids.Add(r.GetInt64(0));
        }
        if (ids.Count == 0) return null;
        if (input.ParentId is { } parent && ids.Contains(parent))
            throw new CoordinationConflictException("A task cannot be moved beneath itself or its descendant.");
        var locked = input.ParentId is { } destination ? ids.Append(destination).Order().ToArray() : ids.ToArray();
        await using (var rows = new NpgsqlCommand("SELECT id FROM tasks WHERE id=ANY($1) ORDER BY id FOR UPDATE", c, tx))
        {
            rows.Parameters.AddWithValue(locked);
            await rows.ExecuteNonQueryAsync(ct);
        }
        // Fresh reads after all row-lock waits: both holder and lease may have changed while waiting.
        var source = (await ReadAsync(c, tx, id, ct))!;
        var target = input.ParentId is { } targetId ? await ReadAsync(c, tx, targetId, ct) : null;
        if (input.ParentId is not null && target is null)
            throw new CoordinationRequestException("The proposed parent does not exist.");
        if (source.Version != input.ExpectedVersion)
            throw new CoordinationConflictException("The task version changed; read it again before moving it.");
        if (target is not null && target.Channel != source.Channel)
            throw new CoordinationConflictException("Parent and child must belong to the same channel and project.");
        if (target?.StoredState is "done" or "cancelled")
            throw new CoordinationConflictException("A terminal task cannot take new subtasks.");
        if (source.Delegation == "harness")
            throw new CoordinationConflictException("Release harness work before changing its parent; its execution context cannot be moved.");
        await CheckParentAuthorityAsync(c, tx, source.Id, actor, admin, ct);
        if (target is not null) await CheckParentAuthorityAsync(c, tx, target.Id, actor, admin, ct);
        await CheckMovingClaimsAsync(c, tx, ids.ToArray(), actor, ct);
        if (source.ParentId == input.ParentId)
        {
            if (beforeCommit is not null) await beforeCommit(c, tx, ct);
            await CheckParentAuthorityAsync(c, tx, source.Id, actor, admin, ct);
            if (target is not null) await CheckParentAuthorityAsync(c, tx, target.Id, actor, admin, ct);
            await tx.CommitAsync(ct);
            return source;
        }
        var depth = target is null ? 0 : target.Depth + 1;
        var delta = depth - source.Depth;
        await using (var bound = new NpgsqlCommand("SELECT max(depth)+$2 FROM tasks WHERE id=ANY($1)", c, tx))
        {
            bound.Parameters.AddWithValue(ids.ToArray()); bound.Parameters.AddWithValue(delta);
            if (Convert.ToInt32(await bound.ExecuteScalarAsync(ct)) > MaxDepth)
                throw new CoordinationConflictException("The moved subtree would exceed maximum depth 3.");
        }
        var note = JsonSerializer.Serialize(new { movedTaskId = id, previousParentId = source.ParentId,
            parentId = input.ParentId, previousDepth = source.Depth, depth, reason = input.Reason.Trim() });
        await using (var write = new NpgsqlCommand("""
            WITH changed AS (
                UPDATE tasks SET
                    parent_id=CASE WHEN id=$1 THEN $2 ELSE parent_id END,
                    depth=depth+$3, version=version+1, updated_at=clock_timestamp()
                WHERE id=ANY($4) RETURNING id,state
            ) INSERT INTO task_events(task_id,event,actor,state,note,meta,principal)
              SELECT id,'parent_changed',$5,state,$6,CASE WHEN id=$1 THEN $7::jsonb ELSE NULL END,$8 FROM changed
            """, c, tx))
        {
            write.Parameters.AddWithValue(id);
            write.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)input.ParentId ?? DBNull.Value });
            write.Parameters.AddWithValue(delta); write.Parameters.AddWithValue(ids.ToArray());
            write.Parameters.AddWithValue(actor); write.Parameters.AddWithValue(note);
            write.Parameters.Add(Meta.Parameter(input.SuppliedMeta)); write.Parameters.Add(Principal());
            await write.ExecuteNonQueryAsync(ct);
        }
        if (beforeCommit is not null) await beforeCommit(c, tx, ct);
        // Session validation can itself wait past a lease. No additional resource locks follow it.
        await CheckParentAuthorityAsync(c, tx, source.Id, actor, admin, ct);
        if (target is not null) await CheckParentAuthorityAsync(c, tx, target.Id, actor, admin, ct);
        await CheckMovingClaimsAsync(c, tx, ids.ToArray(), actor, ct);
        var result = await ReadAsync(c, tx, id, ct);
        await tx.CommitAsync(ct);
        return result;
    }

    private static async Task CheckParentAuthorityAsync(NpgsqlConnection c, NpgsqlTransaction tx,
        long id, string actor, bool admin, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("""
            SELECT $3 OR created_by=$2 OR (state='claimed' AND assignee=$2 AND lease_expires_at>clock_timestamp())
            FROM tasks WHERE id=$1
            """, c, tx);
        cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(actor); cmd.Parameters.AddWithValue(admin);
        if (await cmd.ExecuteScalarAsync(ct) is not true)
            throw new ParentAuthorityException("Only the creator, live holder or administrator may change this task hierarchy.");
    }

    private static async Task CheckMovingClaimsAsync(NpgsqlConnection c, NpgsqlTransaction tx,
        long[] ids, string actor, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("""
            SELECT EXISTS (SELECT 1 FROM tasks WHERE id=ANY($1) AND state='claimed'
                AND lease_expires_at>clock_timestamp() AND (assignee<>$2 OR delegation='harness'))
            """, c, tx);
        cmd.Parameters.AddWithValue(ids); cmd.Parameters.AddWithValue(actor);
        if (await cmd.ExecuteScalarAsync(ct) is true)
            throw new CoordinationConflictException("Release active foreign or harness claims before moving their subtree; administrators cannot bypass this.");
    }
}
