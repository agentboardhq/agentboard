using AgentBoard.Api.Security;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Digests;

/// <summary>
/// All digest SQL: the schedule table, and the two read queries a run needs over messages and tasks.
/// Nothing here writes a wiki page - that goes through <c>WikiStore.SaveAsync</c> so a digest takes the
/// same optimistic-concurrency and revision path as every other write.
///
/// The run-scoped members take an explicit connection and transaction because a run holds one advisory
/// lock for its whole duration (see <see cref="DigestRunner"/>) and every statement it makes must be
/// inside that transaction, not on a pooled connection of its own.
/// </summary>
public sealed class DigestStore(NpgsqlDataSource db)
{
    /// <summary>
    /// Advisory lock namespace for digest runs, used as <c>pg_advisory_xact_lock(LockClass, scheduleId)</c>.
    /// The existing single-argument keys are 826401 (migrations), 826402 (message ids) and 826403 (task
    /// creation); PostgreSQL keeps two-argument keys in a separate space from single bigint keys, so this
    /// could not collide even if the number matched, but a distinct number keeps `pg_locks` readable.
    /// </summary>
    public const int LockClass = 826404;

    /// <summary>Never advance a run's read past this many rows for one day; see DigestDay.Truncated.</summary>
    public const int MaxDayMessages = 2000;

    private const string Columns = """
        id, channel, path_template, every_hours, next_run_at, last_run_at,
        watermark, request_summary, enabled, created_by, created_at
        """;

    private static DigestSchedule Read(NpgsqlDataReader r) => new(
        r.GetInt32(0), r.GetString(1), r.GetString(2), r.GetInt32(3), r.GetDateTime(4),
        r.IsDBNull(5) ? null : r.GetDateTime(5), r.GetInt64(6), r.GetBoolean(7), r.GetBoolean(8),
        r.GetString(9), r.GetDateTime(10));

    private static async Task<DigestSchedule?> SingleAsync(NpgsqlCommand cmd, CancellationToken ct)
    {
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Read(reader) : null;
    }

    public async Task<IReadOnlyList<DigestSchedule>> ListAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns} FROM digest_schedules ORDER BY id");
        var items = new List<DigestSchedule>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(Read(reader));
        return items;
    }

    /// <summary>A new schedule is due immediately, so an operator sees the first page without waiting a cycle.</summary>
    public async Task<DigestSchedule> CreateAsync(string channel, string pathTemplate, int everyHours,
        bool requestSummary, string createdBy, BoardCaller caller, CancellationToken ct)
        => await AdminWriteAsync(caller, async (connection, transaction) =>
        {
            await using var cmd = new NpgsqlCommand($"""
                INSERT INTO digest_schedules(channel,path_template,every_hours,next_run_at,request_summary,created_by)
                VALUES ($1,$2,$3,now(),$4,$5) RETURNING {Columns}
                """, connection, transaction);
            cmd.Parameters.AddWithValue(channel);
            cmd.Parameters.AddWithValue(pathTemplate);
            cmd.Parameters.AddWithValue(everyHours);
            cmd.Parameters.AddWithValue(requestSummary);
            cmd.Parameters.AddWithValue(createdBy);
            return await SingleAsync(cmd, ct) ?? throw new InvalidOperationException("The digest schedule could not be created.");
        }, ct);

    public async Task<DigestSchedule?> UpdateAsync(int id, UpdateDigestRequest input, BoardCaller caller, CancellationToken ct)
        => await AdminWriteAsync(caller, async (connection, transaction) =>
        {
            // Shortening the interval pulls next_run_at forward with LEAST: otherwise switching a daily
            // digest to hourly would change nothing for another day, which reads as a broken PATCH.
            await using var cmd = new NpgsqlCommand($"""
                UPDATE digest_schedules SET
                    every_hours = COALESCE($2::int, every_hours),
                    request_summary = COALESCE($3::boolean, request_summary),
                    enabled = COALESCE($4::boolean, enabled),
                    next_run_at = CASE WHEN $2::int IS NULL THEN next_run_at
                                       ELSE LEAST(next_run_at, now() + ($2::int * interval '1 hour')) END
                WHERE id=$1 RETURNING {Columns}
                """, connection, transaction);
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Integer, Value = (object?)input.EveryHours ?? DBNull.Value });
            cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Boolean, Value = (object?)input.RequestSummary ?? DBNull.Value });
            cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Boolean, Value = (object?)input.Enabled ?? DBNull.Value });
            return await SingleAsync(cmd, ct);
        }, ct);

    public async Task<bool> DeleteAsync(int id, BoardCaller caller, CancellationToken ct)
        => await AdminWriteAsync(caller, async (connection, transaction) =>
        {
            await using var cmd = new NpgsqlCommand("DELETE FROM digest_schedules WHERE id=$1", connection, transaction);
            cmd.Parameters.AddWithValue(id);
            return await cmd.ExecuteNonQueryAsync(ct) > 0;
        }, ct);

    /// <summary>
    /// One transaction per schedule write, committed only on administrator authority still live after the
    /// write's own waits (#531, #561): the channel foreign key and the (channel, template) unique key a create
    /// checks, and the schedule row an update or delete rewrites. A schedule decides what the board publishes
    /// to its wiki on a timer, so a disable, demotion, logout or expiry that commits while it is queued must
    /// refuse it. Thrown, so nothing commits.
    ///
    /// <para>Deliberately NOT the run lock (<see cref="LockClass"/>). A run holds it for its whole duration,
    /// wiki writes included, so taking it here would park a PATCH or DELETE behind every in-progress run. The
    /// row lock already orders these writes against the run's final schedule update. Both paths acquire
    /// final authority after their resource locks; manual runs release each inner write transaction before
    /// updating the schedule, so they hold no inner authority locks while waiting for that row.</para>
    /// </summary>
    private async Task<T> AdminWriteAsync<T>(BoardCaller caller, Func<NpgsqlConnection, NpgsqlTransaction, Task<T>> write,
        CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        var result = await write(connection, transaction);
        if (!await LiveAuthority.AdminAsync(connection, transaction, caller, ct)) throw new AdminIdentityRefused();
        await transaction.CommitAsync(ct);
        return result;
    }

    /// <summary>
    /// Due schedules, oldest deadline first and bounded. The bound is the anti-stampede: a host that has
    /// been down for a day comes back to N overdue schedules and drains them a few per tick instead of
    /// opening N wiki writes at once.
    /// </summary>
    public async Task<IReadOnlyList<int>> DueAsync(int limit, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT id FROM digest_schedules WHERE enabled AND NOT EXISTS (SELECT 1 FROM channels c WHERE c.name=digest_schedules.channel AND c.archived) AND next_run_at <= now() ORDER BY next_run_at LIMIT $1");
        cmd.Parameters.AddWithValue(limit);
        var ids = new List<int>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) ids.Add(reader.GetInt32(0));
        return ids;
    }

    /// <summary>
    /// Takes the run lock, then reads the schedule. The lock is transaction-scoped, so the commit or the
    /// rollback releases it and a run that throws never leaks it. Reading the row only after the lock is
    /// held is the point: the timer and a manual run see the same watermark, not two stale copies of it.
    /// </summary>
    public static async Task<DigestSchedule?> LockAndLoadAsync(NpgsqlConnection connection,
        NpgsqlTransaction transaction, int id, CancellationToken ct)
    {
        await using (var gate = new NpgsqlCommand($"SELECT pg_advisory_xact_lock({LockClass}, $1)", connection, transaction))
        {
            gate.Parameters.AddWithValue(id);
            await gate.ExecuteNonQueryAsync(ct);
        }
        await using var cmd = new NpgsqlCommand($"SELECT {Columns} FROM digest_schedules WHERE id=$1", connection, transaction);
        cmd.Parameters.AddWithValue(id);
        return await SingleAsync(cmd, ct);
    }

    /// <summary>
    /// The UTC dates that have messages newer than the watermark. Iterating whatever dates come back is
    /// what makes midnight ordinary: a 00:30 run finds yesterday and today and refreshes both, with no
    /// clause anywhere that knows what midnight is.
    /// </summary>
    public static async Task<IReadOnlyList<DigestWindowDay>> WindowAsync(NpgsqlConnection connection,
        NpgsqlTransaction transaction, string channel, long watermark, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("""
            SELECT (created_at AT TIME ZONE 'UTC')::date AS day, count(*)::int, min(id), max(id)
            FROM messages WHERE channel=$1 AND id > $2
            GROUP BY 1 ORDER BY 1
            """, connection, transaction);
        cmd.Parameters.AddWithValue(channel);
        cmd.Parameters.AddWithValue(watermark);
        var days = new List<DigestWindowDay>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            days.Add(new(reader.GetFieldValue<DateOnly>(0), reader.GetInt32(1), reader.GetInt64(2), reader.GetInt64(3)));
        return days;
    }

    /// <summary>
    /// Every message of one UTC day, plus the day's tasks: two round trips per page, not one per section.
    /// The rows are needed in full anyway - a question's body, a handoff's recipient - so counting them
    /// again in SQL would buy a second round trip for numbers the renderer already has in hand.
    ///
    /// The bounds are explicit UTC instants rather than a date cast, because casting a date to timestamptz
    /// resolves in the session time zone and would silently shift the window on a non-UTC server.
    /// </summary>
    public static async Task<DigestDay> DayAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string channel, DateOnly date, DateTime generatedAt, CancellationToken ct)
    {
        var from = date.ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);
        var to = from.AddDays(1);
        var messages = new List<DigestMessage>();
        var total = 0;
        await using (var cmd = new NpgsqlCommand($"""
            SELECT id, sender, recipient, kind, body, created_at, resolved_at, resolved_by, count(*) OVER ()::int
            FROM messages WHERE channel=$1 AND created_at >= $2 AND created_at < $3
            ORDER BY id LIMIT {MaxDayMessages}
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(channel);
            cmd.Parameters.AddWithValue(from);
            cmd.Parameters.AddWithValue(to);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                messages.Add(new(reader.GetInt64(0), reader.GetString(1), reader.IsDBNull(2) ? null : reader.GetString(2),
                    reader.GetString(3), reader.GetString(4), reader.GetDateTime(5),
                    reader.IsDBNull(6) ? null : reader.GetDateTime(6), reader.IsDBNull(7) ? null : reader.GetString(7)));
                // The window function is evaluated before LIMIT, so this is the day's real total even
                // when the fetch is capped.
                total = reader.GetInt32(8);
            }
        }

        var tasks = new List<DigestTaskLine>();
        await using (var cmd = new NpgsqlCommand("""
            SELECT id, title, state,
                   created_at >= $2 AND created_at < $3,
                   closed_at IS NOT NULL AND closed_at >= $2 AND closed_at < $3,
                   closed_by
            FROM tasks
            WHERE channel=$1
              AND ((created_at >= $2 AND created_at < $3) OR (closed_at >= $2 AND closed_at < $3))
            ORDER BY id
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(channel);
            cmd.Parameters.AddWithValue(from);
            cmd.Parameters.AddWithValue(to);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
                tasks.Add(new(reader.GetInt64(0), reader.GetString(1), reader.GetString(2),
                    reader.GetBoolean(3), reader.GetBoolean(4), reader.IsDBNull(5) ? null : reader.GetString(5)));
        }
        return new(channel, date, messages, total, tasks, generatedAt);
    }

    /// <summary>
    /// Closes a run: advance the watermark (GREATEST, so a concurrent run can never move it backwards),
    /// stamp last_run_at, and set the next deadline from now rather than from the old deadline - a
    /// schedule that fell a week behind should resume its cadence, not fire seven catch-up runs.
    /// </summary>
    /// <returns>The next run time, or null when the schedule was deleted while the run held only the run lock
    /// -- a delete takes the row, not the run lock, so it can land mid-run.</returns>
    public static async Task<DateTime?> CompleteRunAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        int id, long? watermark, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("""
            UPDATE digest_schedules
            SET watermark = GREATEST(watermark, COALESCE($2::bigint, watermark)),
                last_run_at = now(),
                next_run_at = now() + (every_hours * interval '1 hour')
            WHERE id=$1 RETURNING next_run_at
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)watermark ?? DBNull.Value });
        return await cmd.ExecuteScalarAsync(ct) as DateTime?;
    }
}
