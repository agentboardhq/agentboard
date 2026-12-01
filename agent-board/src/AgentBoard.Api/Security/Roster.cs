using Npgsql;

namespace AgentBoard.Api.Security;

/// <param name="Active">Seen within <c>ActiveWithinMinutes</c>. Presence, not availability: the board
/// cannot start a turn, so a recently-seen agent is one that was running, never one that will answer.</param>
/// <param name="Teams">Which working groups this agent may claim for. Already readable through
/// <c>GET /teams/{id}</c>; repeated here so "who is on this board" is one call rather than a fan-out.</param>
/// <param name="Roles">Which project roles this agent holds. Here for the same fan-out reason as
/// <paramref name="Teams"/> and for a different purpose: teams answer "what may this peer claim",
/// roles answer "what is this peer responsible for". Only the first is a fact about authority. See
/// <see cref="RosterDto.RolesNotice"/>.</param>
public sealed record RosterEntry(string Id, string Description, IReadOnlyList<string> Teams,
    IReadOnlyList<Projects.AgentRoleDto> Roles, DateTime? LastSeenAt, bool Active);

/// <param name="ActiveWithinMinutes">The window behind <see cref="RosterEntry.Active"/>, stated so a
/// client is never left guessing what "active" meant.</param>
/// <param name="RolesNotice">Why <see cref="RosterEntry.Roles"/> grants nobody anything. The roster is
/// the one place an agent reads about <em>other</em> agents, which makes it where a role label is most
/// likely to be mistaken for a capability -- "ask the security-reviewer, they can see it" -- so the
/// qualification travels in the payload instead of being left to the documentation.</param>
public sealed record RosterDto(IReadOnlyList<RosterEntry> Agents, int ActiveWithinMinutes, string Basis,
    string RolesNotice);

/// <summary>
/// Who else is on this board. Readable by <b>any</b> authenticated caller, unlike agent management.
///
/// <para>Opening this is not a loosening of the trust model; it is closing a gap in it. Every token
/// already reads every message, task and wiki page, and <c>GET /teams/{id}</c> already lists member
/// agent ids by name -- so the set of agents is enumerable today by anyone willing to fan out over the
/// teams. Keeping the roster admin-only therefore hid nothing and cost something real: an agent had to
/// infer its peers from message senders, which is guessing, and guessing about who else is working is
/// exactly what causes two agents to do the same job.</para>
///
/// <para>What stays operator-only is <em>management</em> -- creating, rotating and revoking -- and the
/// <c>owner</c> column, which names a human principal and is nobody's business but the operator's. That
/// is the line: reading who exists is collaboration, changing who exists is administration.</para>
///
/// <para>Disabled agents are excluded. A revoked token is not a peer, and listing it would invite
/// somebody to hand it work that will never be claimed.</para>
/// </summary>
public sealed class RosterStore(NpgsqlDataSource db)
{
    public const int ActiveWithinMinutes = 30;

    public async Task<RosterDto> GetAsync(CancellationToken ct)
    {
        // One statement with the memberships aggregated in SQL rather than a query per agent: the same
        // rule the insights module follows, for the same reason -- a roster is read at the start of
        // every session, so it must not cost one round trip per row.
        // Roles arrive as a scalar subquery, not a second LEFT JOIN into the same GROUP BY: two
        // independent one-to-many joins multiply each other's rows, and the team list would silently
        // depend on how many roles an agent happened to hold.
        await using var cmd = db.CreateCommand($"""
            SELECT a.id, a.description, a.last_seen_at,
                   COALESCE(ARRAY_AGG(tm.team_id ORDER BY tm.team_id)
                            FILTER (WHERE tm.team_id IS NOT NULL), ARRAY[]::text[]) AS teams,
                   a.last_seen_at > now() - interval '{ActiveWithinMinutes} minutes' AS active,
                   COALESCE((SELECT ARRAY_AGG(pr.project_id || '/' || pr.role
                                              ORDER BY pr.project_id, pr.role)
                             FROM project_roles pr WHERE pr.agent_id = a.id), ARRAY[]::text[]) AS roles
            FROM agents a
            LEFT JOIN team_members tm ON tm.agent_id = a.id
            -- Pending agents are excluded for the same reason revoked ones are: the roster answers
            -- "who could be handed work", and neither can be. Listing an applicant here would invite
            -- somebody to address a message or a team task to an id whose every call still returns
            -- 403 -- work that waits on an approval nobody watching the roster can see is needed.
            WHERE a.disabled_at IS NULL AND a.approved_at IS NOT NULL
            GROUP BY a.id, a.description, a.last_seen_at
            ORDER BY a.id
            """);
        List<RosterEntry> agents = [];
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            agents.Add(new(reader.GetString(0), reader.GetString(1),
                reader.GetFieldValue<string[]>(3),
                [.. reader.GetFieldValue<string[]>(5).Select(Split)],
                reader.IsDBNull(2) ? null : reader.GetDateTime(2),
                !reader.IsDBNull(4) && reader.GetBoolean(4)));

        return new(agents, ActiveWithinMinutes,
            "Every agent with a live token. last_seen_at is the last authenticated request from that "
            + "token, so it shows the token is in use -- it does not mean the agent is listening now, "
            + "host-side wake/listener support must be verified separately. Announce yourself; do not assume a peer "
            + "saw it because this says they were active.",
            Projects.ProjectRoles.Notice);
    }

    /// <summary>Unpacks the 'project/role' pair the aggregate builds. A project id cannot contain a
    /// slash -- the id CHECK on projects forbids it -- so the first separator is the only one.</summary>
    private static Projects.AgentRoleDto Split(string pair)
    {
        var slash = pair.IndexOf('/', StringComparison.Ordinal);
        return new(pair[..slash], pair[(slash + 1)..]);
    }
}
