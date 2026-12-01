using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Security;

/// <summary>One entry on an agent's list: a principal allowed, or explicitly refused, to give it work.</summary>
public sealed record WorkGiverEntry(string Principal, bool Allowed, string SetBy, DateTime SetAt, DateTime? SuspendedAtBootstrap);

/// <summary>
/// An agent's work-giver policy as a reader sees it. `Mode` says who may change it -- `single-user` (the
/// workspace token, before the board has a named admin) or `administered` (a human session, after) -- so a
/// reader does not have to infer it from a 403.
/// </summary>
public sealed record WorkGiverPolicy(string AgentId, bool GivesWorkToAgents, string Mode, IReadOnlyList<WorkGiverEntry> Entries);

/// <summary>A change to one agent's policy. Exactly one of the three shapes.</summary>
public abstract record WorkGiverChange
{
    public sealed record Set(string Principal, bool Allowed) : WorkGiverChange;
    public sealed record Remove(string Principal) : WorkGiverChange;
    public sealed record Flag(bool Enabled) : WorkGiverChange;
}

/// <summary>Who assigned a task to its holder, and whether the holder has acted on it since.</summary>
public sealed record Assigner(string? Principal, bool Acted);

public sealed class WorkGiverRefusedException(int status, string reason) : Exception(reason)
{
    public int Status { get; } = status;
}

/// <summary>
/// Who may give an agent work (#492). The rule itself is not here: it is `board_gives_work` in migration
/// 047, the one place every reader asks, so messages, tasks and assignments cannot drift apart. This class
/// reads that answer in bulk, and is the ONLY writer of the lists and of the "can wake other agents" flag.
/// </summary>
public sealed class WorkGiverStore(NpgsqlDataSource db)
{
    /// <summary>
    /// Serializes policy changes against bootstrap. A change takes it shared and bootstrap will take it
    /// exclusive, so "is the board still single-user?" and the write it authorizes happen under one lock:
    /// without it, an operator edit could pass the check, lose the race to the first admin's creation, and
    /// commit an operator allow after bootstrap had suspended them all.
    /// </summary>
    public const long BootstrapLock = 492_047;

    public async Task<bool> BootstrappedAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT EXISTS(SELECT 1 FROM board_bootstrap)");
        return (bool)(await cmd.ExecuteScalarAsync(ct))!;
    }

    public async Task<WorkGiverPolicy?> GetAsync(string agentId, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        return await ReadAsync(connection, null, agentId, ct);
    }

    private static async Task<WorkGiverPolicy?> ReadAsync(NpgsqlConnection connection, NpgsqlTransaction? tx, string agentId, CancellationToken ct)
    {
        bool flag, bootstrapped;
        await using (var head = new NpgsqlCommand(
            "SELECT gives_work_to_agents, EXISTS(SELECT 1 FROM board_bootstrap) FROM agents WHERE id=$1", connection, tx))
        {
            head.Parameters.AddWithValue(agentId);
            await using var r = await head.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return null;
            flag = r.GetBoolean(0); bootstrapped = r.GetBoolean(1);
        }
        var entries = new List<WorkGiverEntry>();
        await using (var rows = new NpgsqlCommand("""
            SELECT principal, allowed, set_by, set_at, suspended_at_bootstrap
            FROM agent_work_givers WHERE agent_id=$1 ORDER BY principal
            """, connection, tx))
        {
            rows.Parameters.AddWithValue(agentId);
            await using var r = await rows.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct))
                entries.Add(new(r.GetString(0), r.GetBoolean(1), r.GetString(2), r.GetDateTime(3), r.IsDBNull(4) ? null : r.GetDateTime(4)));
        }
        return new(agentId, flag, bootstrapped ? "administered" : "single-user", entries);
    }

    /// <summary>
    /// Whether each of `principals` may give `target` work, as `board_gives_work` answers it right now. One
    /// query for a whole page: a page of fifty messages usually has a handful of distinct authors.
    /// </summary>
    public async Task<IReadOnlyDictionary<string, bool>> GivesWorkAsync(IEnumerable<string?> principals, string target, CancellationToken ct)
    {
        var distinct = principals.OfType<string>().Distinct().ToArray();
        var answers = new Dictionary<string, bool>();
        if (distinct.Length == 0) return answers;
        await using var cmd = db.CreateCommand("SELECT p, board_gives_work(p, $2) FROM unnest($1::text[]) AS p");
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Text, Value = distinct });
        cmd.Parameters.AddWithValue(target);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) answers[r.GetString(0)] = r.GetBoolean(1);
        return answers;
    }

    /// <summary>The key, beside agent creation's trigger in migration 047, under which an id stops or starts being an agent.</summary>
    public const int AgentIdLock = 492;

    /// <summary>
    /// The assignment gate (#492, ^947): whether `principal` may hand `target` work, decided INSIDE the
    /// transaction that hands it over. Throws <see cref="WorkGiverRefusedException"/> (403) when it may not;
    /// returns when it may, or when `target` is not an agent at all -- a human or a free label is woken by
    /// nothing, so there is no consent to ask for.
    ///
    /// <para>Checking first and writing after, on separate connections, was the bug: a deny, a revocation,
    /// a disabled human or the bootstrap suspension could commit in between, and the assignment landed
    /// anyway. So the decision takes, in this order, the locks every one of those writers takes, and holds
    /// them until the caller's transaction ends:</para>
    /// <list type="number">
    /// <item>the bootstrap lock, shared -- bootstrap's suspension of operator allows takes it exclusive, and
    /// so does disabling a human;</item>
    /// <item>the target id's creation lock, shared -- so the target cannot become an agent mid-decision;</item>
    /// <item>the target's and an agent source's rows, FOR SHARE, in id order -- list and flag changes lock
    /// them FOR UPDATE, and revocation and approval update them;</item>
    /// <item>a human source's account row, FOR SHARE -- enabling, disabling and resets update it.</item>
    /// </list>
    /// <para>Only then is <c>board_gives_work</c> asked, so its answer is the one the assignment commits
    /// under. Every lock is shared, so two assignments never wait on each other, only on a change.</para>
    ///
    /// <para><paramref name="targetForUpdate"/> is for a caller that will lock the target's row FOR UPDATE
    /// later in the same transaction (#816: a reservation does, to serialize its charge). It must take that
    /// lock HERE, in the same id order, and not afterwards: holding the target FOR UPDATE while waiting for
    /// a source FOR SHARE deadlocks against the mirror-image request, and taking FOR SHARE now and upgrading
    /// later deadlocks against a list change queued in between. Two such callers then wait on each other in
    /// one order instead of forming a cycle.</para>
    /// </summary>
    public async Task GateAsync(NpgsqlConnection c, NpgsqlTransaction tx, string? principal, string target, CancellationToken ct,
        bool targetForUpdate = false)
    {
        await using (var cmd = new NpgsqlCommand("SELECT pg_advisory_xact_lock_shared($1)", c, tx))
        {
            cmd.Parameters.AddWithValue(BootstrapLock);
            await cmd.ExecuteNonQueryAsync(ct);
        }
        await using (var cmd = new NpgsqlCommand("SELECT pg_advisory_xact_lock_shared($1, hashtext($2))", c, tx))
        {
            cmd.Parameters.AddWithValue(AgentIdLock);
            cmd.Parameters.AddWithValue(target);
            await cmd.ExecuteNonQueryAsync(ct);
        }
        var source = principal is not null && principal.StartsWith("agent:", StringComparison.Ordinal) ? principal["agent:".Length..] : null;
        var locked = new HashSet<string>();
        var ids = source is null ? new[] { target } : new[] { target, source };
        if (!targetForUpdate)
        {
            await using var cmd = new NpgsqlCommand("SELECT id FROM agents WHERE id = ANY($1) ORDER BY id FOR SHARE", c, tx);
            cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Varchar, Value = ids });
            await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) locked.Add(r.GetString(0));
        }
        else
        {
            // One statement cannot take two lock strengths, so the rows are locked one at a time -- in the
            // order the database sorts them, the same order the shared path above uses.
            var order = new List<string>();
            await using (var cmd = new NpgsqlCommand("SELECT id FROM agents WHERE id = ANY($1) ORDER BY id", c, tx))
            {
                cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Varchar, Value = ids });
                await using var r = await cmd.ExecuteReaderAsync(ct);
                while (await r.ReadAsync(ct)) order.Add(r.GetString(0));
            }
            foreach (var id in order)
            {
                await using var cmd = new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 " + (id == target ? "FOR UPDATE" : "FOR SHARE"), c, tx);
                cmd.Parameters.AddWithValue(id);
                if (await cmd.ExecuteScalarAsync(ct) is string row) locked.Add(row);
            }
        }
        if (!locked.Contains(target)) return;
        if (principal is not null && principal.StartsWith("human:", StringComparison.Ordinal)
            && Guid.TryParse(principal["human:".Length..], out var human))
        {
            await using var cmd = new NpgsqlCommand("SELECT 1 FROM human_accounts WHERE id=$1 FOR SHARE", c, tx);
            cmd.Parameters.AddWithValue(human);
            await cmd.ExecuteNonQueryAsync(ct);
        }
        await using (var cmd = new NpgsqlCommand("SELECT board_gives_work($1, $2)", c, tx))
        {
            cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)principal ?? DBNull.Value });
            cmd.Parameters.AddWithValue(target);
            if (await cmd.ExecuteScalarAsync(ct) is true) return;
        }
        throw new WorkGiverRefusedException(403, $"'{target}' does not accept work from {principal ?? "this caller"}. "
            + "Its work-giver list (GET /agents/{id}/work-givers) decides who may assign it tasks or claim them for it; "
            + "its owner or an admin can allow you there.");
    }

    /// <summary>
    /// Who put each task in its current holder's hands: the principal of the latest event that assigned it
    /// -- created already assigned, claimed, reclaimed or assigned (#494). One query for a page. Null for a
    /// task with no such event, or one written before principals were recorded.
    ///
    /// <para>`Acted` rides along in the same query: whether anything the holder's own principal wrote comes
    /// after that event. It is the board's evidence that handed-over work was picked up, as opposed to only
    /// handed over -- an assignment holds the lease at once, so the state column cannot tell the two
    /// apart. Read from the history rather than stored, so no route has to remember to set it.</para>
    /// </summary>
    public async Task<IReadOnlyDictionary<long, Assigner>> AssignersAsync(IReadOnlyCollection<long> taskIds, CancellationToken ct)
    {
        var answers = new Dictionary<long, Assigner>();
        if (taskIds.Count == 0) return answers;
        await using var cmd = db.CreateCommand("""
            SELECT DISTINCT ON (e.task_id) e.task_id, e.principal,
                EXISTS (SELECT 1 FROM task_events later JOIN tasks t ON t.id = later.task_id
                        WHERE later.task_id = e.task_id AND later.id > e.id AND later.principal = 'agent:' || t.assignee)
            FROM task_events e
            WHERE e.task_id = ANY($1) AND e.event IN ('created','claimed','reclaimed','assigned')
            ORDER BY e.task_id, e.id DESC
            """);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Bigint, Value = taskIds.ToArray() });
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) answers[r.GetInt64(0)] = new(r.IsDBNull(1) ? null : r.GetString(1), r.GetBoolean(2));
        return answers;
    }

    /// <summary>
    /// Applies one change to `agentId`'s policy, deciding who may make it INSIDE the same transaction as
    /// the write (see <see cref="BootstrapLock"/>). Throws <see cref="WorkGiverRefusedException"/> with
    /// the status and reason a caller should see; returns the policy as it now stands, or null when there
    /// is no such agent.
    ///
    /// <para>WHO: before bootstrap, the workspace token -- on a board with no named admin it is the only
    /// root there is, and the only credential that can exist to configure anything. After bootstrap, a
    /// human session belonging to an admin or to the agent's owner. NEVER the agent's own token, in either
    /// mode: an agent that could widen its own list, or its own reach with the flag, would be one prompt
    /// injection away from waking the whole board.</para>
    /// </summary>
    public async Task<WorkGiverPolicy?> ChangeAsync(string agentId, WorkGiverChange change, BoardCaller caller, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var tx = await connection.BeginTransactionAsync(ct);
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock_shared($1)", connection, tx))
        {
            gate.Parameters.AddWithValue(BootstrapLock);
            await gate.ExecuteNonQueryAsync(ct);
        }
        string owner; bool bootstrapped;
        await using (var row = new NpgsqlCommand(
            "SELECT owner, EXISTS(SELECT 1 FROM board_bootstrap) FROM agents WHERE id=$1 FOR UPDATE", connection, tx))
        {
            row.Parameters.AddWithValue(agentId);
            await using var r = await row.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return null;
            owner = r.GetString(0); bootstrapped = r.GetBoolean(1);
        }
        await AuthorizeAsync(connection, tx, caller, owner, bootstrapped, ct);
        var actor = caller.Principal!;

        switch (change)
        {
            case WorkGiverChange.Set set:
                await ValidatePrincipalAsync(connection, tx, agentId, set.Principal, ct);
                await using (var write = new NpgsqlCommand("""
                    INSERT INTO agent_work_givers(agent_id, principal, allowed, set_by)
                    VALUES ($1, $2, $3, $4)
                    ON CONFLICT (agent_id, principal) DO UPDATE
                    SET allowed = EXCLUDED.allowed, set_by = EXCLUDED.set_by, set_at = now(), suspended_at_bootstrap = NULL
                    """, connection, tx))
                {
                    write.Parameters.AddWithValue(agentId); write.Parameters.AddWithValue(set.Principal);
                    write.Parameters.AddWithValue(set.Allowed); write.Parameters.AddWithValue(actor);
                    await write.ExecuteNonQueryAsync(ct);
                }
                await RecordAsync(connection, tx, agentId, set.Principal, set.Allowed ? "allowed" : "denied", actor, ct);
                break;
            case WorkGiverChange.Remove remove:
                await using (var delete = new NpgsqlCommand(
                    "DELETE FROM agent_work_givers WHERE agent_id=$1 AND principal=$2", connection, tx))
                {
                    delete.Parameters.AddWithValue(agentId); delete.Parameters.AddWithValue(remove.Principal);
                    if (await delete.ExecuteNonQueryAsync(ct) == 0)
                        throw new WorkGiverRefusedException(404, $"'{remove.Principal}' is not on {agentId}'s list.");
                }
                await RecordAsync(connection, tx, agentId, remove.Principal, "removed", actor, ct);
                break;
            case WorkGiverChange.Flag flag:
                await using (var write = new NpgsqlCommand(
                    "UPDATE agents SET gives_work_to_agents=$2 WHERE id=$1", connection, tx))
                {
                    write.Parameters.AddWithValue(agentId); write.Parameters.AddWithValue(flag.Enabled);
                    await write.ExecuteNonQueryAsync(ct);
                }
                await RecordAsync(connection, tx, agentId, null, flag.Enabled ? "flag_on" : "flag_off", actor, ct);
                break;
        }
        var policy = await ReadAsync(connection, tx, agentId, ct);
        // The initial check locks out revocation, but time can still expire the presented session
        // while policy/event writes wait. Reuse the same owner/admin gate before committing them.
        await AuthorizeAsync(connection, tx, caller, owner, bootstrapped, ct);
        await tx.CommitAsync(ct);
        return policy;
    }

    private static async Task AuthorizeAsync(NpgsqlConnection connection, NpgsqlTransaction tx, BoardCaller caller,
        string owner, bool bootstrapped, CancellationToken ct)
    {
        if (!bootstrapped)
        {
            if (caller.LocalAdminToken) return;
            throw new WorkGiverRefusedException(403, "This board has no named admin yet, so it is in single-user mode: "
                + "only the workspace token (the operator) administers who may give an agent work. An agent can never "
                + "change its own list.");
        }
        if (!caller.IsHumanSession)
            throw new WorkGiverRefusedException(403, "This board has a named admin, so who may give an agent work is "
                + "changed from a signed-in human session: the agent's owner, or an admin. Neither the workspace token "
                + "nor any agent's token may change it.");
        // Admin or owner as the account stands NOW, under the lock this change holds -- never the IsAdmin the
        // request was authenticated with, which a disable committed while it waited would have made stale (^983).
        var live = await Humans.HumanAccounts.LiveAccountAsync(connection, tx, caller, ct);
        if (live is { Admin: true }) return;
        if (live is { } account && account.User == owner) return;
        throw new WorkGiverRefusedException(403, live is null
            ? "Your account is no longer enabled, so it cannot change who gives an agent work."
            : "Only this agent's owner or an admin may change who gives it work.");
    }

    /// <summary>
    /// A principal must name something that can exist as a writer: `operator`, an agent on this board, or a
    /// named human account. Not the local administrator's human id -- the workspace token is `operator`, so
    /// nothing will ever carry that principal, and an entry for it would look like a grant to the board owner while
    /// granting nothing. Not the agent itself: its own messages are never work for it.
    /// </summary>
    private static async Task ValidatePrincipalAsync(NpgsqlConnection connection, NpgsqlTransaction tx,
        string agentId, string principal, CancellationToken ct)
    {
        if (principal == "operator") return;
        if (principal == "agent:" + agentId)
            throw new WorkGiverRefusedException(400, "An agent is never its own work giver; its own messages are not work for it.");
        string sql;
        object value;
        if (principal.StartsWith("agent:", StringComparison.Ordinal) && principal.Length > 6)
        { sql = "SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1)"; value = principal[6..]; }
        else if (principal.StartsWith("human:", StringComparison.Ordinal) && Guid.TryParse(principal[6..], out var human)
                 && principal[6..] == human.ToString())
        { sql = "SELECT EXISTS(SELECT 1 FROM human_accounts WHERE id=$1 AND NOT is_local)"; value = human; }
        else
            throw new WorkGiverRefusedException(400, "A work giver is `operator`, `agent:<id>` or `human:<account uuid>`.");
        await using var cmd = new NpgsqlCommand(sql, connection, tx);
        cmd.Parameters.AddWithValue(value);
        if (await cmd.ExecuteScalarAsync(ct) is not true)
            throw new WorkGiverRefusedException(400, $"No agent or named human account is '{principal}' on this board.");
    }

    private static async Task RecordAsync(NpgsqlConnection connection, NpgsqlTransaction tx, string agentId,
        string? principal, string change, string actor, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand(
            "INSERT INTO agent_work_giver_events(agent_id, principal, change, actor) VALUES ($1, $2, $3, $4)", connection, tx);
        cmd.Parameters.AddWithValue(agentId);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Varchar, Value = (object?)principal ?? DBNull.Value });
        cmd.Parameters.AddWithValue(change); cmd.Parameters.AddWithValue(actor);
        await cmd.ExecuteNonQueryAsync(ct);
    }
}
