using System.Text.Json;
using Npgsql;

namespace AgentBoard.Api.Coordination;

public sealed partial class TaskStore
{
    // Global across projects: projects can operate on the same checkout. starts_with treats
    // wildcard characters literally and preserves the distinction between src/ and src-other.
    private const string PathConflictRows = """
        SELECT h.id, h.assignee, wanted.prefix, held.prefix AS conflicting_prefix
        FROM tasks h CROSS JOIN LATERAL unnest(t.path_prefixes) wanted(prefix)
                     CROSS JOIN LATERAL unnest(h.path_prefixes) held(prefix)
        WHERE h.id <> t.id AND h.state='claimed' AND h.lease_expires_at >= statement_timestamp()
          AND (starts_with(wanted.prefix, held.prefix) OR starts_with(held.prefix, wanted.prefix))
        """;
    private static readonly string PathConflictsSql = $"""
        (SELECT coalesce(jsonb_agg(jsonb_build_object('taskId',c.id,'assignee',c.assignee,
            'pathPrefix',c.prefix,'conflictingPrefix',c.conflicting_prefix)
            ORDER BY c.id,c.prefix,c.conflicting_prefix),'[]'::jsonb)::text
         FROM ({PathConflictRows}) c)
        """;
    private static IReadOnlyList<TaskPathConflict> ReadConflicts(string json) =>
        JsonSerializer.Deserialize<TaskPathConflict[]>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

    internal static string[] NormalizePaths(string[]? paths)
    {
        if (paths is null) return [];
        if (paths.Length > 32) throw new CoordinationRequestException("At most 32 pathPrefixes may be declared.");
        var result = new List<string>();
        foreach (var supplied in paths)
        {
            if (string.IsNullOrWhiteSpace(supplied) || supplied.Length > 512)
                throw new CoordinationRequestException("Each path prefix must contain 1 to 512 characters.");
            var path = supplied.Replace('\\', '/').ToLowerInvariant();
            if (path.StartsWith('/') || path.Any(c => char.IsControl(c) || ":*?\"<>|".Contains(c)))
                throw new CoordinationRequestException("Path prefixes must be relative paths without drive letters or wildcards.");
            var segments = path.TrimEnd('/').Split('/');
            if (segments.Any(s => s.Length == 0 || s is "." or ".." || s.EndsWith('.') || s.EndsWith(' ') || s.StartsWith(' '))
                || path.EndsWith("//"))
                throw new CoordinationRequestException("Path prefixes cannot contain empty, dot, traversal, or ambiguous Windows segments.");
            if (!result.Contains(path)) result.Add(path);
        }
        return result.ToArray();
    }

    private static async Task LockPathsAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, CancellationToken ct)
    {
        // Separate statement is essential: a waiting statement retains its old snapshot. The
        // subsequent read/write must see the winner's committed reservation before proceeding.
        await using var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(826406)", connection, transaction);
        await gate.ExecuteNonQueryAsync(ct);
    }

    private static async Task EnsurePathsAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        long id, string[] paths, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand($"SELECT {PathConflictsSql} FROM (SELECT $1::bigint id,$2::text[] path_prefixes) t", connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(paths);
        var conflicts = ReadConflicts((string)(await cmd.ExecuteScalarAsync(ct))!);
        if (conflicts.Count > 0) throw new PathReservationException(conflicts);
    }

    public async Task<BoardTask?> UpdatePathsAsync(long id, TaskPathsRequest input, string agent, bool isAdmin, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        var paths = NormalizePaths(input.PathPrefixes);
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await LockPathsAsync(connection, transaction, ct);
        // Lock the target before checking permissions/version; release/cancel may run concurrently.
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
        if (task.StoredState is "done" or "cancelled") throw new CoordinationConflictException("A terminal task's paths cannot change.");
        if (!isAdmin && !liveHolder
            && !(task.State == "open" && task.CreatedBy == agent))
            throw new TaskPathsForbiddenException();
        if (task.Version != input.ExpectedVersion) throw new CoordinationConflictException("The task version changed; read it again before updating paths.");
        await using var live = new NpgsqlCommand("SELECT state='claimed' AND lease_expires_at >= clock_timestamp() FROM tasks WHERE id=$1", connection, transaction);
        live.Parameters.AddWithValue(id);
        if (!isAdmin && await live.ExecuteScalarAsync(ct) is true)
            await EnsurePathsAsync(connection, transaction, id, paths, ct);
        await using var cmd = new NpgsqlCommand("""
            WITH changed AS (
                UPDATE tasks SET path_prefixes=$2, version=version+1, updated_at=now() WHERE id=$1 RETURNING id,state
            ) INSERT INTO task_events(task_id,event,actor,state,note,principal)
              SELECT id,'paths_updated',$3,state,'Declared ' || cardinality($2::text[]) || ' path prefix(es).',$4 FROM changed
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(paths); cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.Add(Principal());
        await cmd.ExecuteNonQueryAsync(ct);
        var updated = await ReadAsync(connection, transaction, id, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return updated;
    }
}
public sealed class TaskPathsForbiddenException : Exception;
