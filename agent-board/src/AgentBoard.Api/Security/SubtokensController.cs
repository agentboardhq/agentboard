using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Security;

/// <summary>
/// An agent lending read access to the subagents it is running.
///
/// The only credential-creating route on this board that is not admin-only, and the argument for that
/// is narrow: what it issues can read exactly what its parent can read and can write nothing, so it
/// grants nothing the parent could not have relayed by hand. Everything else about credentials —
/// creating agents, approving them, minting invites — stays operator work.
/// </summary>
[ApiController]
[Route("api/v1/subtokens")]
public sealed class SubtokensController(SubtokenStore subtokens) : ControllerBase
{
    /// <summary>
    /// Mints a read-only subtoken for the calling agent, shown once.
    ///
    /// Refused for the workspace token as well as for a subtoken. The workspace token is not an agent
    /// and has no identity to delegate — a subtoken of it would be an unattributable read credential,
    /// which is the one thing this board has spent its whole design avoiding. A subtoken cannot mint
    /// another because delegation is one level deep on purpose: two levels and "whose access is this"
    /// stops having a short answer.
    /// </summary>
    [HttpPost]
    public async Task<IActionResult> Create(CreateSubtokenRequest input, CancellationToken ct)
    {
        if (Refusal() is { } refusal) return refusal;
        try
        {
            return await subtokens.CreateAsync(HttpContext.Caller().AgentId!, HttpContext.Caller().CredentialHash!, input, ct) is { } created
                ? Created($"/api/v1/subtokens/{created.Id}", created)
                : Problem(statusCode: 403,
                    title: "This agent is not allowed to delegate. An operator enables it per agent in the Agents view; an agent cannot grant itself the permission.");
        }
        catch (BoardConflict conflict) { return Problem(statusCode: 409, title: conflict.Message); }
    }

    [HttpGet]
    public async Task<IActionResult> List(CancellationToken ct)
        => Refusal() ?? Ok(await subtokens.ListAsync(HttpContext.Caller().AgentId!, ct));

    /// <summary>Revokes one of the caller's own. Idempotent; 404 for an id belonging to somebody else,
    /// which is the same answer an id that does not exist gets, because the two are not worth
    /// distinguishing to a caller that may not have either.</summary>
    [HttpDelete("{id}")]
    public async Task<IActionResult> Revoke(string id, CancellationToken ct)
    {
        if (Refusal() is { } refusal) return refusal;
        return await subtokens.RevokeAsync(HttpContext.Caller().AgentId!, id, ct)
            ? NoContent()
            : Problem(statusCode: 404, title: "No subtoken with this id belongs to this agent.");
    }

    /// <summary>
    /// The one check all three routes share. A delegated caller never reaches here — the middleware
    /// refuses every non-GET for it — but `List` is a GET, so the depth rule is enforced here rather
    /// than relying on the method gate to imply it.
    /// </summary>
    private IActionResult? Refusal()
    {
        var caller = HttpContext.Caller();
        if (caller.Access is BoardAccess.Delegated)
            return Problem(statusCode: 403, title: "A subtoken cannot manage subtokens. Delegation is one level deep.");
        return caller.AgentId is null
            ? Problem(statusCode: 403, title: "Delegation needs a per-agent token. The workspace token has no agent identity to lend.")
            : null;
    }
}
