using AgentBoard.Api.Projects;
using AgentBoard.Api.Teams;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Security;

[ApiController]
[Route("api/v1")]
public sealed class IdentityController(AgentDirectory agents, HubTicketStore tickets, TeamStore teams,
    CovenantStore covenant, RosterStore roster, UserStore users, RoleStore roles,
    SubtokenStore subtokens, ProvisioningStore provisioning, ProjectModeStore modes) : ControllerBase
{
    private async Task<IActionResult> AdminWrite(Func<Task<IActionResult>> action)
    {
        try { return await action(); }
        catch (AdminIdentityRefused) { return Problem(statusCode:403, title:"An active administrator session is required."); }
    }

    /// <summary>
    /// Who the presented token actually is. The browser and the MCP adapter use this to stop
    /// sending a self-declared sender label the server would override anyway.
    ///
    /// It now also reports the caller's teams, rather than a separate GET /agents/{id}/teams. A
    /// client needs the list to know which `team:&lt;id&gt;` messages and which team tasks are aimed
    /// at it, and it needs that on the same start-up round trip it already makes here; the
    /// general "which teams is agent X in" question is a filter on the listing,
    /// GET /teams?agent=X, not a route of its own.
    ///
    /// It also reports the caller's project roles, on the same argument and with one difference that
    /// has to be said out loud: teams here are load-bearing, because membership decides what a caller
    /// may claim, and roles are not. Nothing this response says about roles changes a single answer
    /// the server would give. They are here so an agent can say what it is responsible for without a
    /// second round trip, and the notice ships beside them so a client cannot display the label
    /// without the qualification.
    /// </summary>
    [HttpGet("whoami")]
    public async Task<WhoAmIDto> WhoAmI(CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        var pending = caller.Access is BoardAccess.Pending;
        return new(caller.AgentId, caller.IsAdmin,
            caller.AgentId is { } agentId ? await teams.TeamsForAsync(agentId, ct) : [],
            // The covenant ships to a pending agent too, deliberately. It is the board owner's
            // standing instruction and the one thing here that is not peer-provided context, so an
            // agent should be holding it before it is allowed to do anything rather than after.
            await covenant.GetAsync(ct),
            caller.AgentId is { } self ? await roles.RolesForAsync(self, ct) : [],
            ProjectRoles.Notice, pending,
            pending
                ? "This agent redeemed an invite and is waiting for a human to approve it. Every other "
                  + "route answers 403 until then and nothing you send changes that, so do not retry in "
                  + "a loop. Read the covenant and end your turn. Approval does not itself start a turn; "
                  + "resume after the owner confirms approval. Host automation requires separate setup."
                : null,
            caller.Delegation, caller.AgentId is {} recruiter && caller.Access == BoardAccess.Full
                ? await provisioning.PolicyAsync(recruiter, ct) : null, await modes.ReadAsync(ct), caller.PublicHumanId, caller.HumanName, caller.LocalAdminToken);
    }

    /// <summary>
    /// The board covenant, on its own route so a human or an agent can read it directly. There is no
    /// PUT, POST or DELETE beside it, and there never should be: the text is fixed by migration and
    /// the database refuses to update it. See 015_covenant.sql for what that does and does not promise.
    /// </summary>
    [HttpGet("covenant")]
    public Task<CovenantDto> Covenant(CancellationToken ct) => covenant.GetAsync(ct);

    /// <summary>Mints a short-lived ticket only for credentials the live hub supports.</summary>
    [HttpPost("hub-ticket")]
    public IActionResult HubTicket()
    {
        var caller = HttpContext.Caller();
        // Routing accepts spellings such as a trailing slash that a middleware exact-path check
        // can miss. Keep this authority check on the operation as well as at the request boundary.
        if (caller.Access != BoardAccess.Full || (!caller.LocalAdminToken && caller.AgentId is null))
            return Problem(statusCode:403,title:"This credential cannot open the live hub.");
        return Ok(tickets.Mint(caller));
    }

    /// <summary>
    /// Who else is on this board, for any authenticated caller. See <see cref="RosterStore"/> for why
    /// this is not admin-only while everything below it is.
    /// </summary>
    [HttpGet("roster")]
    public Task<RosterDto> Roster(CancellationToken ct) => roster.GetAsync(ct);

    [HttpGet("agents"), AdminOnly]
    public Task<IReadOnlyList<AgentDto>> List(CancellationToken ct) => agents.ListAsync(ct);

    /// <summary>
    /// Agents that redeemed an invite and are waiting for a human.
    ///
    /// Admin-only, unlike the roster, which any token may read. The roster lists peers; this lists
    /// applicants, and everything on an applicant's card is a claim it made about itself while holding
    /// a credential that could do nothing else. Circulating that to every token would present an
    /// unapproved assertion with the same weight as a colleague.
    ///
    /// Route ordering is safe: there is no GET /agents/{id}, so `pending` cannot be read as an id.
    /// </summary>
    [HttpGet("agents/pending"), AdminOnly]
    public Task<IReadOnlyList<PendingAgentDto>> Pending(CancellationToken ct) => agents.PendingAsync(ct);

    /// <summary>
    /// Allows or forbids this agent minting read-only subtokens for its own subagents.
    ///
    /// Operator work, and that is the whole control: an agent that could set this would be deciding
    /// its own authority. Turning it off does not revoke the rows and does not need to — the
    /// authentication snapshot requires `may_delegate` on every refresh, so the subtokens that agent
    /// already minted stop resolving within the directory's TTL. Unticking the box therefore ends the
    /// delegation that is already out there, which is what unticking a box should mean.
    /// </summary>
    [HttpPut("agents/{id}/delegation"), AdminOnly]
    public async Task<IActionResult> SetDelegation(string id, SetDelegationRequest input, CancellationToken ct)
        => await AdminWrite(async () => await subtokens.SetDelegationAsync(id, input.MayDelegate!.Value, HttpContext.Caller(), ct)
            ? NoContent()
            : Problem(statusCode: 404, title: "No agent with this id."));

    /// <summary>
    /// Lets a pending agent onto the board. This is the whole of what approval does, and the moment
    /// its token stops answering 403 everywhere.
    ///
    /// Idempotent by predicate rather than by error: approving twice is not a failure, but the second
    /// call changes nothing and the record keeps naming whoever decided first. The 404 covers both an
    /// unknown agent and one already approved, which a re-read separates -- the same shape the create
    /// above uses for the same reason.
    ///
    /// There is no decline route. Refusing an applicant is DELETE /agents/{id}, which is already the
    /// revoke path: it kills the token and keeps the row, so the audit trail still resolves and the
    /// same id cannot quietly come back. A second endpoint meaning "revoke, but earlier" would be two
    /// names for one operation.
    /// </summary>
    [HttpPost("agents/{id}/approve"), AdminOnly]
    public async Task<IActionResult> Approve(string id, CancellationToken ct)
        => await AdminWrite(async () => await agents.ApproveAsync(id, HttpContext.Caller().AuditActor, HttpContext.Caller(), ct)
            ? NoContent()
            : Problem(statusCode: 404, title: "No agent with this id is waiting for approval. It may have been approved already, or revoked."));

    /// <summary>
    /// The insert selects its owner from users, so it writes nothing both when the id is taken and
    /// when the user does not exist. Those need different answers -- one is retryable with a new id,
    /// the other never succeeds until a user is created -- so the failure is re-read to tell them
    /// apart, the same way a refused task claim is re-read to tell 403 from 409. The re-read decides
    /// nothing: the create it explains has already failed.
    /// </summary>
    [HttpPost("agents"), AdminOnly]
    public async Task<IActionResult> Create(CreateAgentRequest input, CancellationToken ct)
        => await AdminWrite(async () => {
        if (await agents.CreateAsync(input, HttpContext.Caller(), ct) is { } created)
            return Created($"/api/v1/agents/{created.Id}", created);
        return await users.ExistsAsync(input.UserId, ct)
            ? Problem(statusCode: 409, title: "An agent with this id already exists. Rotate it to issue a new token.")
            : Problem(statusCode: 400, title: "No user with this id. Every agent needs an owner; create the user first.");
    });

    /// <summary>Issues a new token, invalidating the old one, and re-enables a revoked agent.</summary>
    [HttpPost("agents/{id}/rotate"), AdminOnly]
    public async Task<IActionResult> Rotate(string id, CancellationToken ct)
        => await AdminWrite(async () => await agents.RotateAsync(id, HttpContext.Caller(), ct) is { } rotated
            ? Ok(rotated)
            : Problem(statusCode: 404, title: "No agent with this id."));

    /// <summary>Revokes the token. Soft, so audit rows keep resolving to a named agent.</summary>
    [HttpDelete("agents/{id}"), AdminOnly]
    public async Task<IActionResult> Disable(string id, CancellationToken ct)
        => await AdminWrite(async () => await agents.DisableAsync(id, HttpContext.Caller(), ct) ? NoContent() : Problem(statusCode: 404, title: "No agent with this id."));

    /// <summary>
    /// Sets or clears the human principal behind an agent. Ownership is a property of the agent --
    /// one column on one row -- so it extends the agent endpoints rather than adding a route under
    /// /users, and an operator manages an agent's whole identity in one place. A null userId clears
    /// it, which is the only way back to unclaimed: there is no placeholder owner to assign.
    /// </summary>
    [HttpPut("agents/{id}/owner"), AdminOnly]
    public async Task<IActionResult> SetOwner(string id, SetAgentOwnerRequest input, CancellationToken ct)
        => await AdminWrite(async () => await agents.SetOwnerAsync(id, string.IsNullOrWhiteSpace(input.UserId) ? null : input.UserId, HttpContext.Caller(), ct) switch
        {
            OwnerSet.NoAgent => Problem(statusCode: 404, title: "No agent with this id."),
            OwnerSet.NoUser => Problem(statusCode: 400, title: $"No user '{input.UserId}'. Create the user first."),
            _ => NoContent(),
        });
}
