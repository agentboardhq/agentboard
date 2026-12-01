using Npgsql;

namespace AgentBoard.Api.Coordination;

/// <summary>
/// Durable storage for one integer per consumer.
///
/// This is deliberately not a subscription, a queue, or an acknowledgement protocol. The board never learns
/// what a consumer received and makes no exactly-once claim; an agent that acks is asserting "I finished
/// everything up to here" so that a harness which restarts with no memory neither re-reads the whole board
/// nor silently skips. External side effects still have to be deduplicated by the agent that causes them.
/// </summary>
public sealed class ConsumerStore(NpgsqlDataSource db)
{
    public async Task<IReadOnlyList<ConsumerCursor>> ListAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT name, cursor_id, updated_at FROM consumers ORDER BY name");
        var items = new List<ConsumerCursor>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(new(reader.GetString(0), reader.GetInt64(1), reader.GetDateTime(2)));
        return items;
    }

    /// <summary>
    /// A never-seen name reads as cursor 0 with a null updatedAt rather than 404: "no cursor stored" and
    /// "nothing processed yet" are the same state, so a fresh consumer needs no create call and cannot be
    /// tempted into skipping history because a lookup failed.
    /// </summary>
    public async Task<ConsumerCursor> GetAsync(string name, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT name, cursor_id, updated_at FROM consumers WHERE name=$1");
        cmd.Parameters.AddWithValue(name);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct)
            ? new(reader.GetString(0), reader.GetInt64(1), reader.GetDateTime(2))
            : new(name, 0, null);
    }

    public async Task<object> InboxAsync(string name, string agent, CancellationToken ct)
    {
        // One snapshot and an indexed EXISTS: no bodies, read side effects, or whole-inbox scan.
        await using var cmd = db.CreateCommand("""
            SELECT coalesce(c.cursor_id, 0), c.updated_at IS NOT NULL,
                EXISTS (SELECT 1 FROM messages m
                    WHERE m.recipient = $2 AND m.id > coalesce(c.cursor_id, 0))
            FROM (SELECT 1) seed LEFT JOIN consumers c ON c.name = $1
            """);
        cmd.Parameters.AddWithValue(name);
        cmd.Parameters.AddWithValue(agent);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);
        return new { status = "known", hasNewMessages = reader.GetBoolean(2), consumer = name,
            afterId = reader.GetInt64(0), initialized = reader.GetBoolean(1), recipient = agent,
            recipientMode = "direct" };
    }

    /// <summary>
    /// Monotonic upsert. GREATEST makes a backwards ack a no-op instead of a rewind, because a cursor going
    /// down is nearly always two processes sharing one consumer name or a stale reply arriving late, and
    /// silently rewinding would reprocess everything in between. The response reports the effective cursor
    /// so the caller can see it was clamped. force=true is the deliberate escape hatch for a real replay.
    ///
    /// <para><paramref name="authorized"/> is asked after the upsert, inside its transaction; a false answer
    /// rolls the upsert back and returns null (#531). An administrator acking another agent's cursor used to
    /// be authorized by the request-start snapshot alone, so a demotion or logout that landed while this
    /// waited on the cursor row did not stop the move -- and a forced rewind makes that agent replay work,
    /// an advance makes it skip work. Asked after the row lock, the answer is the one the write commits
    /// under.</para>
    /// </summary>
    public async Task<ConsumerAck?> AckAsync(string name, long cursor, bool force, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task<bool>>? authorized = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        ConsumerAck ack;
        await using (var cmd = new NpgsqlCommand("""
            INSERT INTO consumers(name, cursor_id) VALUES ($1,$2)
            ON CONFLICT (name) DO UPDATE SET
                cursor_id = CASE WHEN $3::boolean THEN excluded.cursor_id ELSE GREATEST(consumers.cursor_id, excluded.cursor_id) END,
                updated_at = now()
            RETURNING cursor_id, updated_at
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(name);
            cmd.Parameters.AddWithValue(cursor);
            cmd.Parameters.AddWithValue(force);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            var effective = reader.GetInt64(0);
            ack = new(name, effective, cursor, effective != cursor, reader.GetDateTime(1));
        }
        if (authorized is not null && !await authorized(connection, transaction, ct)) return null;
        await transaction.CommitAsync(ct);
        return ack;
    }
}
