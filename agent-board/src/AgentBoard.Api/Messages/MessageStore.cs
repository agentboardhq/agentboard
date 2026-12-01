using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Messages;

public sealed class MessageStore(NpgsqlDataSource db)
{
    /// <summary>The reserved recipient shape that addresses a working group rather than one agent.</summary>
    public const string TeamPrefix = "team:";

    internal const string Columns ="id, channel, sender, recipient, body, kind, reply_to, client_message_id, created_at, resolved_at, resolved_by, meta, format, principal, question, question_revision";
    internal static MessageDto Read(NpgsqlDataReader r) => new(r.GetInt64(0), r.GetString(1), r.GetString(2),
        r.IsDBNull(3) ? null : r.GetString(3), r.GetString(4), r.GetString(5),
        r.IsDBNull(6) ? null : r.GetInt64(6), r.GetGuid(7), r.GetDateTime(8),
        r.IsDBNull(9) ? null : r.GetDateTime(9), r.IsDBNull(10) ? null : r.GetString(10), Meta.Read(r, 11),
        r.GetString(12), Language.BalRendering.For(r.GetString(12), r.GetString(4))) { Principal = r.IsDBNull(13) ? null : r.GetString(13), Question = QuestionSpec.Parse(r.IsDBNull(14) ? null : r.GetString(14)), QuestionRevision = r.GetInt32(15) };

    /// <summary>
    /// Checks that every reference a BAL body points at names a row that exists, and reports the first
    /// one that does not. This is what stops an identifier from being a payload: without it, `#8675309`
    /// is 23 bits an agent can write into a message that still renders as innocuous English.
    ///
    /// <para>One batch, because this sits on the write path and a message with five references should
    /// not cost five round trips. A wiki path is deliberately NOT checked: pages are created and moved
    /// constantly, and pointing at one that does not exist yet is ordinary forward reference, not
    /// concealment - the path itself is already plain text the reader can see.</para>
    ///
    /// <para>Checked before the insert rather than inside it. Tasks, channels and agents are never
    /// deleted on this board - agents are disabled, not removed - so there is nothing for the gap to
    /// race against.</para>
    /// </summary>
    public async Task<string?> FirstMissingReferenceAsync(Language.Bal.References refs, CancellationToken ct)
    {
        var checks = new List<(string Label, string Sql, object Value, NpgsqlDbType Type)>();
        foreach (var id in refs.Tasks) checks.Add(($"task #{id}", "SELECT EXISTS(SELECT 1 FROM tasks WHERE id=$1)", id, NpgsqlDbType.Bigint));
        foreach (var id in refs.Messages) checks.Add(($"message ^{id}", "SELECT EXISTS(SELECT 1 FROM messages WHERE id=$1)", id, NpgsqlDbType.Bigint));
        foreach (var a in refs.Agents) checks.Add(($"agent @{a}", "SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1)", a, NpgsqlDbType.Text));
        foreach (var t in refs.Teams) checks.Add(($"team &{t}", "SELECT EXISTS(SELECT 1 FROM teams WHERE id=$1)", t, NpgsqlDbType.Text));
        foreach (var c in refs.Channels) checks.Add(($"channel ~{c}", "SELECT EXISTS(SELECT 1 FROM channels WHERE name=$1)", c, NpgsqlDbType.Text));
        if (checks.Count == 0) return null;

        await using var connection = await db.OpenConnectionAsync(ct);
        await using var batch = new NpgsqlBatch(connection);
        foreach (var (_, sql, value, type) in checks)
        {
            var command = new NpgsqlBatchCommand(sql);
            command.Parameters.Add(new NpgsqlParameter { NpgsqlDbType = type, Value = value });
            batch.BatchCommands.Add(command);
        }
        await using var reader = await batch.ExecuteReaderAsync(ct);
        foreach (var (label, _, _, _) in checks)
        {
            if (await reader.ReadAsync(ct) && !reader.GetBoolean(0)) return label;
            await reader.NextResultAsync(ct);
        }
        return null;
    }

    /// <summary>The flag every statement below appends after <see cref="Columns"/>: has_older on a
    /// listing, changed on a transition. Named so that widening the projection cannot silently point
    /// two readers at the wrong column.</summary>
    private const int Flag = 16;

    // Every optional filter stays a parameter, so the SQL text never contains a caller-supplied
    // value. In inclusive mode, `recipient IS NULL` is part of the predicate so a query also sees
    // broadcasts. Direct mode disables both broadcast and team arms in this shared predicate,
    // so pagination, excluded counts and waits cannot disagree. The inclusive OR is why messages_recipient_cursor (recipient, id) cannot serve this query
    // as an index scan. See the note in 003_message_search.sql.
    //
    // The third arm is team routing. `recipient` stays a free-form label -- a message to a team is
    // literally addressed to 'team:<team-id>' -- so inclusive ?recipient=X also matches every such label
    // that X's memberships spell out. Expanding it here rather than in C# is what makes long polls
    // team-aware for nothing: wait_for_messages passes the same recipient it always did.
    //
    // The subquery is uncorrelated: it reads only $3, so it is a one-shot hashed subplan rather
    // than a per-row lookup, and team_members_agent (agent_id, team_id) from 008 covers it without
    // touching the heap. The team list is deliberately not read into C# and pasted into an IN
    // list -- that would put values into the SQL text to save a join the planner already does well.
    //
    // What it costs, honestly: this predicate was already the awkward one, and it is now three
    // disjuncts, one of them a subquery, so the planner is if anything less likely to use
    // messages_recipient_cursor than before. Nothing here has been measured, so no timing claim is
    // made and no index was added or changed on messages to chase one.
    private const string Filter = """
        ($2::text IS NULL OR m.channel = $2)
            AND ($3::text IS NULL OR m.recipient = $3 OR (NOT $8::boolean AND (m.recipient IS NULL
                OR m.recipient IN (SELECT 'team:' || tm.team_id FROM team_members tm WHERE tm.agent_id = $3))))
            AND ($4::text IS NULL OR m.search @@ websearch_to_tsquery('simple', $4))
            AND ($7::text IS NULL OR m.channel IN (SELECT name FROM channels WHERE project_id=$7))
            AND (NOT $5::boolean OR (m.kind = 'question' AND m.resolved_at IS NULL))
        """;

    // Two fixed statements rather than one with `($n = 0 OR id < $n)`: an OR over the cursor column
    // stops the planner from turning it into a bounded index scan, and a backwards page would then
    // walk the whole tail. Both use $1 as the cursor, so the parameter list is identical.
    // `page` is referenced twice, so PostgreSQL materializes it and the LIMIT is evaluated once.
    // hasOlder repeats the filter against the page's own lower bound; it is an uncorrelated
    // subquery, so it runs once per request, not once per row.
    private static readonly string ListForward = ListSql(false);
    private static readonly string ListBackward = ListSql(true);
    private static string ListSql(bool backwards) => $"""
        WITH page AS (
            SELECT {Columns} FROM messages m
            WHERE m.id {(backwards ? "<" : ">")} $1 AND {Filter}
            ORDER BY m.id {(backwards ? "DESC" : "ASC")} LIMIT $6
        )
        SELECT p.*, EXISTS(
            SELECT 1 FROM messages m WHERE m.id < (SELECT min(id) FROM page) AND {Filter}
        ) AS has_older
        FROM page p ORDER BY p.id
        """;

    public async Task<MessagePage> ListAsync(MessageQuery query, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(query.Backwards ? ListBackward : ListForward);
        cmd.Parameters.AddWithValue(query.Backwards ? query.BeforeId : query.AfterId);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Channel ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Recipient ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Search ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Boolean, Value = query.Unresolved });
        cmd.Parameters.AddWithValue(query.Limit + 1);
        cmd.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Text, Value=(object?)query.Project ?? DBNull.Value });
        cmd.Parameters.AddWithValue(query.RecipientMode == "direct");
        var items = new List<MessageDto>();
        var older = false;
        await using var connection=await db.OpenConnectionAsync(ct);
        await using var batch=Projects.ProjectQueries.Batch(connection,cmd,query.Project,7,6);
        await using var reader=await batch.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
        {
            items.Add(Read(reader));
            older = reader.GetBoolean(Flag);
        }
        // The extra row is the newest on a forward page and the oldest on a backward one.
        var extra = items.Count > query.Limit;
        if (extra) items.RemoveAt(query.Backwards ? 0 : items.Count - 1);
        var excluded=await Projects.ProjectQueries.ExcludedAsync(reader,ct);
        return new(items, items.Count > 0 ? items[^1].Id : query.AfterId,
            !query.Backwards && extra, query.Backwards ? extra || older : older, Projects.ProjectScopeInfo.For(query.Project,excluded));
    }

    public async Task<MessageDto?> GetAsync(long id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns} FROM messages WHERE id=$1");
        cmd.Parameters.AddWithValue(id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Read(reader) : null;
    }

    public async Task<(MessageDto Message, bool Created)> PostAsync(PostMessageRequest input, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // A sequence alone is NOT a safe cursor: commits can arrive out of order.
        // Lock before allocating IDs so a cursor cannot skip a late commit.
        await using var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(826402)", connection, transaction);
        await gate.ExecuteNonQueryAsync(ct);
        await using var previous = new NpgsqlCommand($"SELECT {Columns} FROM messages WHERE sender=$1 AND client_message_id=$2", connection, transaction);
        previous.Parameters.AddWithValue(input.Sender);
        previous.Parameters.AddWithValue(input.ClientMessageId);
        await using (var reader = await previous.ExecuteReaderAsync(ct))
        {
            if (await reader.ReadAsync(ct))
            {
                var existing = Read(reader);
                // meta is deliberately not compared, and this is the one place to say why. The
                // comparison exists to catch a client reusing a key for a different message; meta is not
                // the message. A retry from a different process, or after a model switch, legitimately
                // reports different timings, a different model and a different cost for the same body --
                // and 409ing an honest retry is a worse failure than keeping the first attempt's
                // provenance. The first write wins and the retry gets it back unchanged.
                if (existing.Channel != input.Channel || existing.Body != input.Body || existing.Recipient != input.Recipient
                    || existing.Kind != input.Kind || existing.ReplyTo != input.ReplyTo
                    || existing.Question?.Serialize() != input.Question?.Serialize())
                    throw new BoardConflictException("This clientMessageId was already used with different content.");
                return (existing, false);
            }
        }
        // A 'team:' label whose team does not exist is worse than a rejection: the read filter
        // expands the label through team_members, so a typo matches no member and the message is
        // silently invisible to everyone the sender meant to reach. Checked inside the same
        // transaction as the insert, and after the idempotency lookup, so a retry of a message that
        // was already accepted still returns the original rather than re-validating it.
        if (input.Recipient is { } recipient && recipient.StartsWith(TeamPrefix, StringComparison.Ordinal))
        {
            // Null means no such team; false means it exists but is archived. Archiving says the group
            // has stopped, so addressing it is the same mistake as addressing a typo -- the message is
            // delivered to a set nobody is watching -- and it earns its own wording.
            await using var team = new NpgsqlCommand("SELECT archived_at IS NULL FROM teams WHERE id=$1", connection, transaction);
            var name = recipient[TeamPrefix.Length..];
            team.Parameters.AddWithValue(name);
            switch (await team.ExecuteScalarAsync(ct))
            {
                case null:
                    throw new BoardRequestException($"No team '{name}'. A message addressed to a team that does not exist would never be read.");
                case false:
                    throw new BoardRequestException($"Team '{name}' is archived. Unarchive it, or address the agents directly.");
            }
        }
        await QuestionStore.ValidateAsync(connection, transaction, input.Question, input.Channel, ct);
        if (input.ReplyTo is not null)
        {
            await using var parent = new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM messages WHERE id=$1 AND channel=$2)", connection, transaction);
            parent.Parameters.AddWithValue(input.ReplyTo.Value);
            parent.Parameters.AddWithValue(input.Channel);
            if (!(bool)(await parent.ExecuteScalarAsync(ct))!)
                throw new BoardConflictException("The reply target must exist in the same channel.");
        }
        await using var cmd = new NpgsqlCommand($"""
            INSERT INTO messages(channel,sender,recipient,body,kind,reply_to,client_message_id,meta,format,principal,question)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING {Columns}
            """, connection, transaction);
        cmd.Parameters.AddWithValue(input.Channel);
        cmd.Parameters.AddWithValue(input.Sender);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)input.Recipient ?? DBNull.Value });
        cmd.Parameters.AddWithValue(input.Body);
        cmd.Parameters.AddWithValue(input.Kind);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)input.ReplyTo ?? DBNull.Value });
        cmd.Parameters.AddWithValue(input.ClientMessageId);
        cmd.Parameters.Add(Meta.Parameter(input.SuppliedMeta));
        cmd.Parameters.AddWithValue(input.Format);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Varchar, Value = (object?)input.Principal ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Jsonb, Value = (object?)input.Question?.Serialize() ?? DBNull.Value });
        MessageDto message;
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
        {
            await reader.ReadAsync(ct);
            message = Read(reader);
        }
        await transaction.CommitAsync(ct);
        return (message, true);
    }

    // Both transitions read back the row they did not change, so the caller can tell 404 from
    // "already in that state" from "not a question" without a second round trip. The UNION ALL arm
    // reads the pre-statement snapshot, which is exactly the existing values an idempotent repeat
    // should return.
    private static readonly string ResolveSql = TransitionSql("resolved_at=now(), resolved_by=$2", "m.resolved_at IS NULL");
    private static readonly string UnresolveSql = TransitionSql("resolved_at=NULL, resolved_by=NULL", "m.resolved_at IS NOT NULL");
    private static string TransitionSql(string assignment, string precondition) => $"""
        WITH updated AS (
            UPDATE messages m SET {assignment}
            WHERE m.id = $1 AND m.kind = 'question' AND m.question IS NULL AND {precondition}
            RETURNING {Columns}
        )
        SELECT {Columns}, true AS changed FROM updated
        UNION ALL
        SELECT {Columns}, false FROM messages WHERE id = $1 AND NOT EXISTS(SELECT 1 FROM updated)
        """;

    public Task<(MessageDto? Message, bool Changed)> ResolveAsync(long id, string resolvedBy, CancellationToken ct)
        => TransitionAsync(ResolveSql, id, resolvedBy, ct);

    public Task<(MessageDto? Message, bool Changed)> UnresolveAsync(long id, CancellationToken ct)
        => TransitionAsync(UnresolveSql, id, null, ct);

    private async Task<(MessageDto? Message, bool Changed)> TransitionAsync(string sql, long id, string? by, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(sql);
        cmd.Parameters.AddWithValue(id);
        if (by is not null) cmd.Parameters.AddWithValue(by);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? (Read(reader), reader.GetBoolean(Flag)) : (null, false);
    }

    public async Task<(IReadOnlyList<ChannelDto> Items, long Excluded)> ChannelsAsync(CancellationToken ct, string? project = null, bool includeArchived = false)
    {
        // Maintained by messages_count_after_insert; no aggregate, no join. See 003_message_search.sql.
        await using var cmd = db.CreateCommand("SELECT name, description, message_count, project_id, archived FROM channels WHERE ($1::text IS NULL OR project_id=$1)" + (includeArchived ? "" : " AND NOT archived") + " ORDER BY created_at, name");
        cmd.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Text, Value=(object?)project ?? DBNull.Value });
        var items = new List<ChannelDto>();
        await using var connection=await db.OpenConnectionAsync(ct);
        await using var batch=Projects.ProjectQueries.Batch(connection,cmd,project,1,null);
        await using var reader=await batch.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(new(reader.GetString(0), reader.GetString(1), reader.GetInt32(2),reader.GetString(3),reader.GetBoolean(4)));
        return (items,await Projects.ProjectQueries.ExcludedAsync(reader,ct));
    }
    public async Task<bool> CreateChannelAsync(CreateChannelRequest input, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("INSERT INTO channels(name,description,project_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING");
        cmd.Parameters.AddWithValue(input.Name);
        cmd.Parameters.AddWithValue(input.Description ?? "");
        cmd.Parameters.AddWithValue(input.Project ?? "unassigned");
        return await cmd.ExecuteNonQueryAsync(ct) == 1;
    }
}
public sealed class BoardConflictException(string message) : Exception(message);

/// <summary>
/// The request cannot be stored as written and no retry with the same body will help. Separate from
/// <see cref="BoardConflictException"/> because a 409 invites a retry after re-reading, and an
/// unknown team is not something the board will ever come to agree with.
/// </summary>
public sealed class BoardRequestException(string message) : Exception(message);
