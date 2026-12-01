using AgentBoard.Api.Security;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Projects;

/// <summary>
/// Raw SQL for project roles.
///
/// <para><b>No role in this file grants authorization.</b> Mutation guards validate the caller's
/// administrator session or self-labeling identity; they never consult a role as a permission. There is
/// deliberately no <c>HasRoleAsync</c>, no <c>IsCoordinatorAsync</c> and no predicate shaped so that a
/// controller could drop it in front of a write: the moment such a method exists, the cheapest way to
/// implement the next feature request is to call it, and the board acquires a permission system
/// nobody designed. The accepted proposal draws the line in one sentence -- "a role label grants no
/// permission by itself; access and action authority are separate, explicit and revocable" -- and the
/// shape of this class is what keeps that sentence true.</para>
///
/// <para>The comparison worth making is <see cref="Teams.TeamStore"/>. Team membership <em>is</em>
/// consulted, in exactly two places, and both of them widen what a caller sees -- the claim predicate
/// and the <c>team:&lt;id&gt;</c> recipient expansion. Roles do not even get that. They are read back
/// and displayed; they are joined into no other query. That is a stronger promise than teams make, and
/// it is stronger on purpose, because role names sound like permissions in a way that
/// <c>design-team</c> never did. <c>security-reviewer</c> reads what every token reads, which is
/// everything.</para>
///
/// <para>If a future change needs a real permission, it belongs in an explicit grant table with its own
/// migration, its own audit story and its own revocation path -- not in a join against this one. The
/// cost of the alternative is the one architecture.md already priced at
/// <c>project/agentboard/private-channels-cost</c>: a boundary enforced on most paths and forgotten on
/// one is worse than no boundary, because it looks like it works.</para>
/// </summary>
public sealed class RoleStore(NpgsqlDataSource db)
{
    /// <summary>Why an assignment did or did not happen. The controller maps each arm to its own status.</summary>
    public enum RoleAssign { NoProject, NoAgent, Assigned, Existing }

    /// <summary>
    /// One statement, four outcomes. The project and agent lookups are CTEs rather than separate
    /// queries so a concurrent project creation or agent revocation cannot land between the check and
    /// the insert; ON CONFLICT DO NOTHING makes a repeated assignment idempotent instead of a unique
    /// violation, which matters because an agent re-declaring its own responsibilities on every
    /// session start is the expected traffic, not an edge case.
    /// </summary>
    public async Task<RoleAssign> AssignAsync(string project, string agentId, string role, BoardCaller caller, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        await using var cmd = new NpgsqlCommand("""
            WITH p AS (SELECT id FROM projects WHERE id=$1),
            a AS (SELECT id FROM agents WHERE id=$2),
            inserted AS (
                INSERT INTO project_roles(project_id, agent_id, role, assigned_by)
                SELECT p.id, a.id, $3, $4 FROM p, a
                ON CONFLICT (project_id, agent_id, role) DO NOTHING
                RETURNING 1
            )
            SELECT EXISTS(SELECT 1 FROM p), EXISTS(SELECT 1 FROM a), EXISTS(SELECT 1 FROM inserted)
            """, c, tx);
        cmd.Parameters.AddWithValue(project);
        cmd.Parameters.AddWithValue(agentId);
        cmd.Parameters.AddWithValue(role);
        cmd.Parameters.AddWithValue(caller.AuditActor);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);
        var outcome = (reader.GetBoolean(0), reader.GetBoolean(1), reader.GetBoolean(2)) switch
        {
            (false, _, _) => RoleAssign.NoProject,
            (_, false, _) => RoleAssign.NoAgent,
            (_, _, true) => RoleAssign.Assigned,
            _ => RoleAssign.Existing,
        };
        await reader.DisposeAsync();
        await CommitAuthorizedAsync(c, tx, caller, agentId, ct);
        return outcome;
    }

    /// <summary>
    /// The roles held in one project, optionally narrowed to a single role or a single agent. The
    /// <c>role</c> filter is how "who holds role X in project Y" is asked; it is a filter on this
    /// listing rather than a route of its own, for the same reason "which teams is agent X in" is
    /// <c>GET /teams?agent=X</c> -- one listing with predicates beats three routes returning subsets
    /// of the same rows.
    /// </summary>
    public async Task<IReadOnlyList<ProjectRoleDto>> ListAsync(string project, ProjectRoleQuery query, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT project_id, agent_id, role, assigned_by, assigned_at FROM project_roles
            WHERE project_id=$1
              AND ($2::text IS NULL OR role=$2)
              AND ($3::text IS NULL OR agent_id=$3)
            ORDER BY agent_id, role
            """);
        cmd.Parameters.AddWithValue(project);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Role ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Agent ?? DBNull.Value });
        var items = new List<ProjectRoleDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            items.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2),
                reader.GetString(3), reader.GetDateTime(4)));
        return items;
    }

    /// <summary>Removal is permanent and leaves nothing behind. A role is a statement about the
    /// present -- who is responsible now -- so a withdrawn one has no state to preserve; the audit
    /// trail already records that the removal happened and who made it.</summary>
    public async Task<bool> RemoveAsync(string project, string agentId, string role, BoardCaller caller, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        await using var cmd = new NpgsqlCommand(
            "DELETE FROM project_roles WHERE project_id=$1 AND agent_id=$2 AND role=$3", c, tx);
        cmd.Parameters.AddWithValue(project);
        cmd.Parameters.AddWithValue(agentId);
        cmd.Parameters.AddWithValue(role);
        var removed = await cmd.ExecuteNonQueryAsync(ct) == 1;
        await CommitAuthorizedAsync(c, tx, caller, agentId, ct);
        return removed;
    }

    private static async Task CommitAuthorizedAsync(NpgsqlConnection c, NpgsqlTransaction tx,
        BoardCaller caller, string subject, CancellationToken ct)
    {
        // Foreign-key, uniqueness and deletion waits precede this gate. A revoked administrator
        // must roll back tentative labels; role contents themselves never confer this authority.
        var self = caller.Access == BoardAccess.Full && !caller.IsAdmin
            && string.Equals(caller.AgentId, subject.Trim(), StringComparison.OrdinalIgnoreCase);
        if (!self && !await LiveAuthority.AdminAsync(c, tx, caller, ct)) throw new AdminIdentityRefused();
        await tx.CommitAsync(ct);
    }

    /// <summary>
    /// Every role one agent holds, across projects, for <c>whoami</c>. The caller already knows who it
    /// is, so the rows carry project and role only.
    /// </summary>
    public async Task<IReadOnlyList<AgentRoleDto>> RolesForAsync(string agentId, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(
            "SELECT project_id, role FROM project_roles WHERE agent_id=$1 ORDER BY project_id, role");
        cmd.Parameters.AddWithValue(agentId);
        var roles = new List<AgentRoleDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) roles.Add(new(reader.GetString(0), reader.GetString(1)));
        return roles;
    }
}
