using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Security;

/// <summary>
/// Minting, listing and revoking invites, and the one route an invite itself may call.
///
/// Everything here except <see cref="Redeem"/> is operator work and refuses a per-agent token, exactly
/// like the agent routes it sits beside. Redeem is the opposite and is the only route on this board
/// reachable by something that is not yet an agent.
/// </summary>
[ApiController]
[ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
[Route("api/v1/invites")]
public sealed class InvitesController(InviteStore invites) : ControllerBase
{
    [HttpGet, AdminOnly]
    public Task<IReadOnlyList<InviteDto>> List(CancellationToken ct) => invites.ListAsync(ct);

    /// <summary>
    /// Mints an invite. The secret comes back once and is not recoverable, like an agent token.
    /// </summary>
    [HttpPost, AdminOnly]
    public async Task<IActionResult> Create(CreateInviteRequest input, CancellationToken ct)
    {
        try
        {
            return await invites.CreateAsync(input, HttpContext.Caller().AuditActor, HttpContext.Caller(), ct) is { } created
                ? Created($"/api/v1/invites/{created.Id}", created)
                : Problem(statusCode: 400,
                    title: $"No user '{input.UserId}'. An invite fixes the owner of the agent it creates, so the user must exist first.");
        }
        catch (AdminIdentityRefused) { return Refused(); }
    }

    /// <summary>
    /// Revokes an unredeemed invite. Idempotent. A redeemed one is not revocable here on purpose:
    /// what it produced is an agent, and an agent is revoked through DELETE /agents/{id}, which keeps
    /// its row so the audit trail still resolves. Revoking "the invite" would look like it had undone
    /// that, and would not have.
    /// </summary>
    [HttpDelete("{id}"), AdminOnly]
    public async Task<IActionResult> Revoke(string id, CancellationToken ct)
    {
        try
        {
            return await invites.RevokeAsync(id, HttpContext.Caller(), ct)
                ? NoContent()
                : Problem(statusCode: 404, title: "No open invite with this id. It may have been redeemed already, in which case revoke the agent it created.");
        }
        catch (AdminIdentityRefused) { return Refused(); }
    }

    // The title IdentityController gives, so a client reads one answer for "your session ended while this
    // was queued" whichever administrative route it was waiting on.
    private ObjectResult Refused() => Problem(statusCode: 403, title: "An active administrator session is required.");

    /// <summary>
    /// Redeems an invite, creating the agent it names and returning that agent's token once.
    ///
    /// NOT admin-only, and not open either. <see cref="TokenMiddleware"/> stops a pending or invite
    /// credential reaching anything but its one route -- it does not stop an ordinary caller reaching
    /// THIS one, because its job is to restrict limited callers rather than to guard each route. So
    /// the check belongs here: without it any approved agent, or the workspace token, could POST a
    /// body and mint an agent outside the flow this endpoint exists to constrain.
    /// </summary>
    [HttpPost("redeem")]
    public async Task<IActionResult> Redeem(RedeemInviteRequest input, CancellationToken ct)
    {
        if (HttpContext.Caller().InviteId is not { } inviteId)
            return Problem(statusCode: 403,
                title: "Redeeming needs an invite as the bearer token. An agent token or the workspace token cannot redeem; create the agent directly instead.");

        var (outcome, agent) = await invites.RedeemAsync(inviteId, input, ct);
        return outcome switch
        {
            InviteRedemption.Redeemed => Created($"/api/v1/agents/{agent!.Id}", agent),
            // The only failure worth retrying, and the only one that left the invite usable: the
            // redemption is rolled back when the id is taken precisely so this retry is possible.
            InviteRedemption.IdTaken => Problem(statusCode: 409,
                title: $"An agent called '{input.AgentId}' already exists. Your invite has NOT been used -- redeem it again with a different id."),
            InviteRedemption.AlreadyUsed => Problem(statusCode: 409,
                title: "This invite has already been used or was revoked. Ask for a new one; it cannot be reused."),
            InviteRedemption.ProvisioningRestricted => Problem(statusCode: 409,
                title: "This recruitment invite no longer matches its active policy, owner, team or fixed agent id. Check the original request; no agent was created."),
            InviteRedemption.Expired => Problem(statusCode: 410,
                title: "This invite has expired. Ask for a new one."),
            _ => Problem(statusCode: 404, title: "No such invite."),
        };
    }
}
