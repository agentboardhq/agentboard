using AgentBoard.Api.Security;
using Npgsql;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Teams;

/// <summary>
/// Teams are collaborative, so any authenticated caller may create one and any member may run it.
/// Nothing here is a read gate: every route below is reachable by every valid token, and the
/// listings return the same rows whoever asks.
///
/// Membership is the one thing that is checked, and only for writes: a member may add or remove
/// anybody, an admin may do anything, and an agent may always remove itself. A working group that
/// needed a permission request to add the designer you are already collaborating with would be
/// friction with no safety benefit, since nothing a team touches is hidden from a non-member
/// anyway; requiring membership to add *others* still stops a passing agent from conscripting
/// third parties into a group they have nothing to do with.
/// </summary>
[ApiController]
[Route("api/v1/teams")]
public sealed class TeamsController(TeamStore teams) : ControllerBase
{
    [HttpGet]
    public Task<IReadOnlyList<TeamDto>> List([FromQuery] TeamQuery query, CancellationToken ct)
        => teams.ListAsync(query, ct);

    [HttpGet("{id}")]
    public async Task<IActionResult> Get(string id, CancellationToken ct)
        => await teams.GetAsync(id, ct) is { } team ? Ok(team) : Problem(statusCode: 404, title: "No team with this id.");

    /// <summary>
    /// The creator's agent joins as 'owner' in the same statement, so a team is never born empty
    /// for the caller that made it. An admin caller has no agent identity to join with, so a team
    /// created with the workspace token starts with no members: only the admin can then seed it,
    /// which is the right shape for an operator setting a group up on somebody else's behalf.
    /// </summary>
    [HttpPost]
    public async Task<IActionResult> Create(CreateTeamRequest input, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        // No administration is needed to create a team, but a named human must still hold a live session when
        // the create commits (#633 review ^1271); an agent token has no human session to revoke.
        try
        {
            return await teams.CreateAsync(input, Actor(caller), caller.AgentId, ct, caller.IsHumanSession
                ? async (connection, transaction, token) =>
                {
                    if (await LiveAuthority.HumanAsync(connection, transaction, caller, token) is null) throw new SessionRevoked();
                }
                : null) is { } created
                ? Created($"/api/v1/teams/{created.Id}", created)
                : Problem(statusCode: 409, title: "A team with this id already exists.");
        }
        catch (SessionRevoked) { return Revoked(); }
    }

    [HttpPost("{id}/members")]
    public async Task<IActionResult> AddMember(string id, AddTeamMemberRequest input, CancellationToken ct)
    {
        // An empty team may be adopted by whoever asks. Without this a team is unrecoverable the
        // moment its last member leaves -- adding anyone requires membership, so nobody could join
        // again, and any task already assigned to it would be claimable by no agent at all, with no
        // signal anywhere. The gate that matters is untouched: you still cannot conscript another
        // agent, and you still cannot walk into a team that has members -- emptiness is now read
        // under the team's row lock, so a member who joined meanwhile is seen (#633).
        MemberAdd result;
        try
        {
            result = await AsLiveAdmin((admin, gate) => teams.AddMemberAsync(id, input.AgentId, input.Role,
                Actor(HttpContext.Caller()), ct, MayManage(id, admin, adopting: input.AgentId), gate));
        }
        catch (TeamStore.Forbidden) { return Forbidden(id, "add members to"); }
        catch (SessionRevoked) { return Revoked(); }
        return result switch
        {
            MemberAdd.NoTeam => Problem(statusCode: 404, title: "No team with this id."),
            MemberAdd.NoAgent => Problem(statusCode: 404, title: $"No agent '{input.AgentId}'."),
            MemberAdd.Archived => Problem(statusCode: 409, title: $"Team '{id}' is archived. Unarchive it before adding members."),
            // Already a member is not an error: an add is idempotent, so a retried request is safe.
            MemberAdd.Existing => Ok(await teams.GetAsync(id, ct)),
            _ => Created($"/api/v1/teams/{id}", await teams.GetAsync(id, ct)),
        };
    }

    /// <summary>Leaving needs no permission; removing somebody else needs membership or admin.</summary>
    [HttpDelete("{id}/members/{agentId}")]
    public async Task<IActionResult> RemoveMember(string id, string agentId, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        var leaving = string.Equals(caller.AgentId, agentId, StringComparison.Ordinal);
        bool? removed;
        try
        {
            removed = leaving ? await teams.RemoveMemberAsync(id, agentId, ct)
                : await AsLiveAdmin((admin, gate) => teams.RemoveMemberAsync(id, agentId, ct, MayManage(id, admin), gate));
        }
        catch (TeamStore.Forbidden) { return Forbidden(id, "remove members from"); }
        catch (SessionRevoked) { return Revoked(); }
        return removed switch
        {
            null => Problem(statusCode: 404, title: "No team with this id."),
            true => NoContent(),
            false => Problem(statusCode: 404, title: $"Agent '{agentId}' is not a member of team '{id}'."),
        };
    }

    [HttpPost("{id}/archive")]
    public Task<IActionResult> Archive(string id, CancellationToken ct) => SetArchivedAsync(id, true, ct);

    [HttpPost("{id}/unarchive")]
    public Task<IActionResult> Unarchive(string id, CancellationToken ct) => SetArchivedAsync(id, false, ct);

    private async Task<IActionResult> SetArchivedAsync(string id, bool archived, CancellationToken ct)
    {
        TeamDto? team;
        try { team = await AsLiveAdmin((admin, gate) => teams.SetArchivedAsync(id, archived, ct, MayManage(id, admin), gate)); }
        catch (TeamStore.Forbidden) { return Forbidden(id, archived ? "archive" : "unarchive"); }
        catch (SessionRevoked) { return Revoked(); }
        return team is not null ? Ok(team) : Problem(statusCode: 404, title: "No team with this id.");
    }

    /// <summary>Use the verified human or agent actor; absence of an agent ID is not anonymity.</summary>
    private static string Actor(BoardCaller caller) => caller.AuditActor;

    /// <summary>
    /// Who may manage this team, decided by the store under the team's row lock: an administrator (whose live
    /// authority is then checked before commit, see <see cref="AsLiveAdmin"/>), a current member, or -- for an
    /// add only -- an agent adding itself to a team that is still empty.
    /// </summary>
    private TeamStore.Gate MayManage(string teamId, bool admin, string? adopting = null) => async (connection, transaction, ct) =>
    {
        if (admin) return true;
        if (HttpContext.Caller().AgentId is not { } self) return false;
        if (await TeamStore.IsMemberAsync(connection, transaction, teamId, self, ct)) return true;
        return adopting is not null && string.Equals(self, adopting.Trim(), StringComparison.OrdinalIgnoreCase)
            && await TeamStore.IsEmptyAsync(connection, transaction, teamId, ct);
    };

    // A named administrator's management right is decided at commit, exactly as on the task routes (#613):
    // still an administrator, it commits; demoted with the session still live, the write rolls back and runs
    // once more under the member rule; no live session, it is refused outright. The operator token cannot be
    // revoked and is passed through.
    private sealed class AdministrationLost : Exception { }
    private sealed class SessionRevoked : Exception { }

    private async Task<T> AsLiveAdmin<T>(Func<bool, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>?, Task<T>> write)
    {
        var caller = HttpContext.Caller();
        if (!caller.IsAdmin || caller.LocalAdminToken) return await write(caller.IsAdmin, null);
        try
        {
            return await write(true, async (connection, transaction, ct) =>
            {
                var live = await LiveAuthority.HumanAsync(connection, transaction, caller, ct) ?? throw new SessionRevoked();
                if (!live.Admin) throw new AdministrationLost();
            });
        }
        catch (AdministrationLost)
        {
            return await write(false, async (connection, transaction, ct) =>
            {
                if (await LiveAuthority.HumanAsync(connection, transaction, caller, ct) is null) throw new SessionRevoked();
            });
        }
    }

    private ObjectResult Forbidden(string teamId, string verb)
        => Problem(statusCode: 403, title: $"Only a member of team '{teamId}' or an admin caller may {verb} it.");

    private ObjectResult Revoked() => Problem(statusCode: 403, title: "An active session is required. Nothing was changed.");
}
