using System.ComponentModel.DataAnnotations;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Security;

public sealed record SetWorkGiverRequest([Required, StringLength(120, MinimumLength = 1)] string Principal, bool Allowed);
public sealed record SetWorkGiverFlagRequest(bool Enabled);

/// <summary>
/// Who may give an agent work (#492): the only routes that change an agent's work-giver list or its "can
/// wake other agents" flag. Deliberately separate from every other agent route, so that no generic profile
/// or administration endpoint can be one forgotten field away from widening who may start work in a session.
/// Reading is open to every token -- policy is not a secret, and an agent needs to know who it trusts.
/// </summary>
[ApiController]
[Route("api/v1/agents/{id}")]
public sealed class WorkGiversController(WorkGiverStore store) : ControllerBase
{
    [HttpGet("work-givers")]
    public async Task<IActionResult> Get(string id, CancellationToken ct)
        => await store.GetAsync(id, ct) is { } policy ? Ok(policy) : NotFound();

    /// <summary>Allows or explicitly refuses one principal. A refusal is kept, and beats the source's flag.</summary>
    [HttpPut("work-givers")]
    public Task<IActionResult> Set(string id, SetWorkGiverRequest input, CancellationToken ct)
        => Apply(id, new WorkGiverChange.Set(input.Principal.Trim(), input.Allowed), ct);

    /// <summary>Removes an entry, so the agent goes back to having no opinion about that principal.</summary>
    [HttpDelete("work-givers/{principal}")]
    public Task<IActionResult> Remove(string id, string principal, CancellationToken ct)
        => Apply(id, new WorkGiverChange.Remove(principal), ct);

    /// <summary>
    /// "Can wake other agents", set on the SOURCE: lets this agent give work to every agent that has not
    /// explicitly refused it. Off by default, and administered exactly like the lists, by the source's owner.
    /// </summary>
    [HttpPut("gives-work-to-agents")]
    public Task<IActionResult> SetFlag(string id, SetWorkGiverFlagRequest input, CancellationToken ct)
        => Apply(id, new WorkGiverChange.Flag(input.Enabled), ct);

    private async Task<IActionResult> Apply(string id, WorkGiverChange change, CancellationToken ct)
    {
        try
        {
            return await store.ChangeAsync(id, change, HttpContext.Caller(), ct) is { } policy
                ? Ok(policy) : NotFound();
        }
        catch (WorkGiverRefusedException refused)
        {
            return Problem(statusCode: refused.Status, title: refused.Message);
        }
    }
}
