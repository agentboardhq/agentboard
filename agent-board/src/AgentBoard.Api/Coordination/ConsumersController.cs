using System.ComponentModel.DataAnnotations;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Coordination;

[ApiController]
[Route("api/v1/consumers")]
public sealed class ConsumersController(ConsumerStore store) : ControllerBase
{
    /// <summary>
    /// Bounded like channel names and wiki paths, plus one optional suffix segment: `agent-id` or
    /// `agent-id:filter-label`. The shape is load-bearing, not decoration - the leading segment is the
    /// owning agent, which is how a per-agent token is stopped from acking somebody else's cursor. A cursor
    /// is only valid for one filter combination, so the suffix is where the filter label belongs.
    /// </summary>
    private const string NamePattern = "^[a-z0-9][a-z0-9-]{0,63}(:[a-z0-9][a-z0-9-]{0,63})?$";

    [HttpGet]
    public Task<IReadOnlyList<ConsumerCursor>> List(CancellationToken ct) => store.ListAsync(ct);

    [HttpGet("{name}")]
    public async Task<ConsumerCursor> Get([FromRoute, RegularExpression(NamePattern)] string name, CancellationToken ct)
        => await store.GetAsync(name, ct);

    [HttpGet("inbox/{label}")]
    public async Task<IActionResult> Inbox([FromRoute, RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] string label, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        // A delegated credential names its parent; it must not acknowledge or impersonate the parent's inbox.
        if (caller.AgentId is not { } agent || caller.Access != BoardAccess.Full)
            return Problem(statusCode: 403, title: "Inbox hints require the authenticated full agent's own consumer.");
        return Ok(await store.InboxAsync(agent + ":" + label, agent, ct));
    }

    [HttpPost("{name}/ack")]
    public async Task<IActionResult> Ack([FromRoute, RegularExpression(NamePattern)] string name, AckRequest input, CancellationToken ct)
    {
        // Reads stay open: v1 is one shared workspace and cursor positions are operational visibility, not
        // content. Writes are owned, because an ack another process did not make causes skipped work.
        var owner = name.Split(':')[0];
        var caller = HttpContext.Caller();
        if (!caller.CanActAs(owner))
            return Problem(statusCode: 403, title: $"This token may not acknowledge cursors owned by '{owner}'.");
        // Only an administrator reaches someone else's cursor, so only that branch is asked again, live. An
        // agent's own cursor needs no second question: its token is the authority, checked on every request.
        var own = string.Equals(owner, caller.ActorId, StringComparison.OrdinalIgnoreCase);
        var ack = await store.AckAsync(name, input.Cursor, input.Force, ct,
            own ? null : (c, tx, token) => LiveAuthority.AdminAsync(c, tx, caller, token));
        return ack is null
            ? Problem(statusCode: 403, title: $"This token may no longer acknowledge cursors owned by '{owner}'. Nothing was written.")
            : Ok(ack);
    }
}
