using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Teams;

/// <summary>
/// Raw SQL for teams and their membership.
///
/// Nothing here is a read authorization check. Membership decides who may <em>claim</em> a team's
/// task and which <c>team:&lt;id&gt;</c> messages a recipient query expands to; it never removes a
/// row a caller would otherwise have seen. Every valid token still reads everything.
///
/// Membership tests that gate a write are deliberately not exposed as a read-then-write pair to the
/// caller that needs them: <see cref="Coordination.TaskStore.ClaimAsync"/> carries the test inside
/// its own conditional UPDATE. <see cref="IsMemberAsync"/> exists only to word an error after a
/// claim has already failed, where there is no race left to lose.
/// </summary>
public sealed class TeamStore(NpgsqlDataSource db)
{
    private const string Columns = """
        t.id, t.name, t.description, t.created_by, t.created_at, t.archived_at,
        (SELECT count(*) FROM team_members m WHERE m.team_id = t.id)
        """;

    private static TeamDto Read(NpgsqlDataReader r) => new(r.GetString(0), r.GetString(1), r.GetString(2),
        r.GetString(3), r.GetDateTime(4), r.IsDBNull(5) ? null : r.GetDateTime(5), (int)r.GetInt64(6));

    public async Task<IReadOnlyList<TeamDto>> ListAsync(TeamQuery query, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"""
            SELECT {Columns} FROM teams t
            WHERE ($1::boolean OR t.archived_at IS NULL)
            AND ($2::text IS NULL OR EXISTS(SELECT 1 FROM team_members m WHERE m.team_id = t.id AND m.agent_id = $2))
            ORDER BY t.id
            """);
        cmd.Parameters.AddWithValue(query.IncludeArchived);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Agent ?? DBNull.Value });
        var items = new List<TeamDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(Read(reader));
        return items;
    }

    public async Task<TeamDetailDto?> GetAsync(string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns} FROM teams t WHERE t.id=$1");
        cmd.Parameters.AddWithValue(id);
        TeamDto team;
        await using (var reader = await cmd.ExecuteReaderAsync(ct))
        {
            if (!await reader.ReadAsync(ct)) return null;
            team = Read(reader);
        }
        return new(team, await MembersAsync(id, ct));
    }

    private async Task<IReadOnlyList<TeamMemberDto>> MembersAsync(string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(
            "SELECT agent_id, role, added_by, added_at FROM team_members WHERE team_id=$1 ORDER BY agent_id");
        cmd.Parameters.AddWithValue(id);
        var members = new List<TeamMemberDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            members.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetDateTime(3)));
        return members;
    }

    /// <summary>
    /// Creates a team, joining <paramref name="joinAgent"/> as its owner in the same statement so a
    /// team can never exist in a state where the agent that made it is not in it. Null when the id
    /// is taken. The member count is not read back: the join is invisible to this statement's own
    /// snapshot, so it is computed from what was inserted rather than queried and reported as 0.
    /// </summary>
    /// <param name="beforeCommit">Runs after the insert and before commit, refusing by throwing (#633 review
    /// ^1271): a named human's create commits only on a session still live after its waits.</param>
    public async Task<TeamDto?> CreateAsync(CreateTeamRequest input, string createdBy, string? joinAgent, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        TeamDto? created;
        await using (var cmd = new NpgsqlCommand("""
            WITH created AS (
                INSERT INTO teams(id, name, description, created_by) VALUES ($1,$2,$3,$4)
                ON CONFLICT (id) DO NOTHING
                RETURNING id, name, description, created_by, created_at, archived_at
            ),
            joined AS (
                INSERT INTO team_members(team_id, agent_id, role, added_by)
                SELECT c.id, $5, 'owner', $4 FROM created c WHERE $5::text IS NOT NULL
            )
            SELECT id, name, description, created_by, created_at, archived_at FROM created
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(input.Id);
            cmd.Parameters.AddWithValue(input.Name.Trim());
            cmd.Parameters.AddWithValue(input.Description.Trim());
            cmd.Parameters.AddWithValue(createdBy);
            cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)joinAgent ?? DBNull.Value });
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            created = await reader.ReadAsync(ct)
                ? new(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3),
                    reader.GetDateTime(4), reader.IsDBNull(5) ? null : reader.GetDateTime(5), joinAgent is null ? 0 : 1)
                : null;
        }
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return created;
    }

    /// <summary>
    /// One statement, four outcomes. The team and agent lookups are CTEs rather than separate
    /// queries so that a concurrent archive or agent deletion cannot land between the check and the
    /// insert; ON CONFLICT DO NOTHING makes a repeat add idempotent instead of a unique violation.
    /// </summary>
    // EVERY TEAM WRITE DECIDES UNDER THE TEAM ROW (#531, #633). Who may manage a team -- an administrator, a
    // member, or anyone adopting a team with no members -- used to be read before an autocommitted write, and
    // each answer was reproduced changing in between. Now each write locks the team row first and the caller's
    // right is decided under that lock by `mayManage`, so membership changes and adoptions serialise with it.
    // FOR NO KEY UPDATE, not FOR UPDATE: it orders team writes among themselves without making every task
    // insert that names this team (a KEY SHARE foreign-key check) wait on them. `beforeCommit` runs after the
    // write and refuses by throwing; the controller uses it for an administrator's live authority.

    /// <summary>A team write refused because the caller may not manage this team, decided under its row lock.</summary>
    public sealed class Forbidden : Exception { }

    public delegate Task<bool> Gate(NpgsqlConnection connection, NpgsqlTransaction transaction, CancellationToken ct);

    /// <summary>Locks the team row for a write. False when there is no such team.</summary>
    private static async Task<bool> LockAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, string teamId,
        Gate? mayManage, CancellationToken ct)
    {
        await using (var cmd = new NpgsqlCommand("SELECT id FROM teams WHERE id=$1 FOR NO KEY UPDATE", connection, transaction))
        {
            cmd.Parameters.AddWithValue(teamId);
            if (await cmd.ExecuteScalarAsync(ct) is null) return false;
        }
        // A missing team is answered first, as before: nothing about a team is hidden, so refusing before saying
        // it does not exist would only make a typo look like a permission problem.
        if (mayManage is not null && !await mayManage(connection, transaction, ct)) throw new Forbidden();
        return true;
    }

    /// <summary>Whether the agent is a member, read inside the caller's transaction (and so under its team lock).</summary>
    public static async Task<bool> IsMemberAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string teamId, string agentId, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM team_members WHERE team_id=$1 AND agent_id=$2)", connection, transaction);
        cmd.Parameters.AddWithValue(teamId); cmd.Parameters.AddWithValue(agentId);
        return (bool)(await cmd.ExecuteScalarAsync(ct))!;
    }

    /// <summary>Whether the team has no members, read under its team lock: what empty-team adoption requires.</summary>
    public static async Task<bool> IsEmptyAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        string teamId, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT NOT EXISTS(SELECT 1 FROM team_members WHERE team_id=$1)", connection, transaction);
        cmd.Parameters.AddWithValue(teamId);
        return (bool)(await cmd.ExecuteScalarAsync(ct))!;
    }

    public async Task<MemberAdd> AddMemberAsync(string teamId, string agentId, string role, string addedBy, CancellationToken ct,
        Gate? mayManage = null, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        if (!await LockAsync(connection, transaction, teamId, mayManage, ct)) return MemberAdd.NoTeam;
        MemberAdd outcome;
        await using (var cmd = new NpgsqlCommand("""
            WITH t AS (SELECT id, archived_at FROM teams WHERE id=$1),
            a AS (SELECT id FROM agents WHERE id=$2),
            inserted AS (
                INSERT INTO team_members(team_id, agent_id, role, added_by)
                SELECT t.id, a.id, $3, $4 FROM t, a WHERE t.archived_at IS NULL
                ON CONFLICT (team_id, agent_id) DO NOTHING
                RETURNING 1
            )
            SELECT EXISTS(SELECT 1 FROM t), EXISTS(SELECT 1 FROM a),
                coalesce((SELECT archived_at IS NOT NULL FROM t), false), EXISTS(SELECT 1 FROM inserted)
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(teamId);
            cmd.Parameters.AddWithValue(agentId);
            cmd.Parameters.AddWithValue(role);
            cmd.Parameters.AddWithValue(addedBy);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            outcome = (reader.GetBoolean(0), reader.GetBoolean(1), reader.GetBoolean(2), reader.GetBoolean(3)) switch
            {
                (false, _, _, _) => MemberAdd.NoTeam,
                (_, false, _, _) => MemberAdd.NoAgent,
                (_, _, true, _) => MemberAdd.Archived,
                (_, _, _, true) => MemberAdd.Added,
                _ => MemberAdd.Existing,
            };
        }
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return outcome;
    }

    /// <summary>Leaving is always allowed and always permanent; the audit trail records who did it.</summary>
    /// <returns>Null when there is no such team; otherwise whether the agent was a member and is now removed.</returns>
    public async Task<bool?> RemoveMemberAsync(string teamId, string agentId, CancellationToken ct,
        Gate? mayManage = null, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        if (!await LockAsync(connection, transaction, teamId, mayManage, ct)) return null;
        bool removed;
        await using (var cmd = new NpgsqlCommand("DELETE FROM team_members WHERE team_id=$1 AND agent_id=$2", connection, transaction))
        {
            cmd.Parameters.AddWithValue(teamId);
            cmd.Parameters.AddWithValue(agentId);
            removed = await cmd.ExecuteNonQueryAsync(ct) == 1;
        }
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return removed;
    }

    /// <summary>Idempotent in both directions, so a repeated archive is not an error.</summary>
    public async Task<TeamDto?> SetArchivedAsync(string id, bool archived, CancellationToken ct,
        Gate? mayManage = null, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        if (!await LockAsync(connection, transaction, id, mayManage, ct)) return null;
        TeamDto? team;
        await using (var cmd = new NpgsqlCommand($"""
            UPDATE teams t SET archived_at = CASE WHEN $2 THEN coalesce(t.archived_at, now()) ELSE NULL END
            WHERE t.id=$1 RETURNING {Columns}
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(archived);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            team = await reader.ReadAsync(ct) ? Read(reader) : null;
        }
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return team;
    }

    public async Task<bool> IsMemberAsync(string teamId, string agentId, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT EXISTS(SELECT 1 FROM team_members WHERE team_id=$1 AND agent_id=$2)");
        cmd.Parameters.AddWithValue(teamId);
        cmd.Parameters.AddWithValue(agentId);
        return (bool)(await cmd.ExecuteScalarAsync(ct))!;
    }

    /// <summary>The teams an agent belongs to, archived ones included: work already handed to an
    /// archived team still has to be findable by the people who were on it.</summary>
    public async Task<IReadOnlyList<string>> TeamsForAsync(string agentId, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT team_id FROM team_members WHERE agent_id=$1 ORDER BY team_id");
        cmd.Parameters.AddWithValue(agentId);
        var ids = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) ids.Add(reader.GetString(0));
        return ids;
    }
}
