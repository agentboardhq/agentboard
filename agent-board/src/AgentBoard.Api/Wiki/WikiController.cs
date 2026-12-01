using System.ComponentModel.DataAnnotations;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.SignalR;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Security;

namespace AgentBoard.Api.Wiki;

[ApiController]
[Route("api/v1/wiki")]
public sealed class WikiController(WikiStore store, WikiBundler bundler, Language.ReferenceResolver references,
    AgentBoard.Api.Security.HubAccess hub, ILogger<WikiController> logger) : ControllerBase
{
    [HttpGet]
    public Task<WikiSummaryPage> List([FromQuery] WikiListQuery query, CancellationToken ct) => store.ListAsync(query, ct);

    /// <summary>
    /// A curated reading path, resolved. Deliberately not <see cref="AdminOnlyAttribute"/>: "read these
    /// five things, in this order" is what a new per-agent token most needs, and every page it returns
    /// is one that token could already fetch one at a time.
    /// </summary>
    [HttpGet("bundle")]
    public async Task<IActionResult> Bundle([FromQuery] WikiBundleQuery query, CancellationToken ct)
    {
        var result = await bundler.BundleAsync(query, ct);
        return result.Bundle is { } bundle ? Ok(bundle) : Problem(statusCode: 404, title: result.Title, detail: result.Detail);
    }

    [HttpGet("page")]
    public async Task<IActionResult> Get([FromQuery, Required] string path, [FromQuery, Range(1, int.MaxValue)] int? version, CancellationToken ct)
    {
        if (await store.GetAsync(path, version, ct) is not { } page)
            return Problem(statusCode: 404, title: version is null
                ? "No wiki page has ever been written at this path."
                : "This page has no revision at that version.");
        // A deleted page still 404s, but never with a bare one: an agent that wrote this page yesterday
        // needs to learn it was deleted rather than mistyped, or it burns a turn guessing.
        if (version is null && page.DeletedAt is not null)
            return Problem(statusCode: 404, title: "This wiki page was deleted.",
                detail: $"Deleted by {page.DeletedBy} at {page.DeletedAt:O}. Its revisions are still readable, and POST /api/v1/wiki/page/restore with expectedVersion={page.Version} brings it back.");
        return Ok(await Resolve(page, ct));
    }

    [HttpGet("revisions")]
    public Task<IReadOnlyList<WikiSummary>> Revisions([FromQuery, Required] string path, CancellationToken ct)
        => store.RevisionsAsync(path, ct);

    [HttpPut("page")]
    public async Task<IActionResult> Save(SavePageRequest input, CancellationToken ct)
        => await Respond(await store.SaveAsync(input, Actor(input.UpdatedBy), ct), "save", ct);

    [HttpDelete("page")]
    public async Task<IActionResult> Delete([FromQuery] DeletePageRequest input, CancellationToken ct)
        => await Respond(await store.DeleteAsync(input, Actor(input.UpdatedBy), ct), "delete", ct);

    [HttpPost("page/restore")]
    public async Task<IActionResult> Restore(RestorePageRequest input, CancellationToken ct)
        => await Respond(await store.RestoreAsync(input, Actor(input.UpdatedBy), ct), "restore", ct);

    [HttpPost("move")]
    public async Task<IActionResult> Move(MovePageRequest input, CancellationToken ct)
    {
        var write = await store.MoveAsync(input, Actor(input.UpdatedBy), ct);
        if (write.Page is not { } page) return Problem(statusCode: write.Status, title: write.Title);
        await Notify(page.Path, page.Version, "move", input.FromPath, page.Path, write.Descendants);
        // A second notification for the abandoned path, so a browser sitting on it refreshes into the
        // stub and can follow movedTo without knowing that a move happened elsewhere.
        if (write.Stub) await Notify(input.FromPath, 1, "move", input.FromPath, page.Path, write.Descendants);
        return Ok(await Resolve(page, ct));
    }

    /// <summary>An agent token pins the author; the shared workspace token may still write under any label.</summary>
    private string Actor(string requested) => HttpContext.Caller().Resolve(requested);

    /// <summary>
    /// What this page's Markdown points at. One lookup for the whole page however many things it names,
    /// and none at all for a page that names nothing - the same contract a message list gets, from the
    /// same resolver, so the notation cannot mean one thing in a channel and another on a page.
    ///
    /// <para>Applied to WRITES as well as reads, which it was not until now. Messages and tasks were
    /// both changed to resolve on the way out, leaving the wiki as the only surface that did not -- and
    /// an inconsistency is worse than a uniform gap, because an agent that learned "check the references
    /// on the response" from posting a message got an empty answer here and could reasonably conclude
    /// its links resolved to nothing. The reason is the same one it was there: prose is never refused
    /// for a reference naming nothing, so the response its author reads is the only moment anybody finds
    /// out, and the author is the only person who can still fix it. A page carries more references than
    /// anything else here and is read longest after it was written.</para>
    /// </summary>
    private async Task<WikiPage> Resolve(WikiPage page, CancellationToken ct)
    {
        var resolution = await references.ResolveAsync([page.Markdown], ct);
        Response.Headers[Language.ReferenceResolver.LookupsHeader] =
            resolution.Lookups.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return page with { References = resolution.PerText[0] };
    }

    // save, delete and restore all land here, so all three report. A delete is the one worth saying out
    // loud: the page 404s afterwards, so the delete response is the LAST place its references are
    // visible at all, which makes it the least useful place to start being silent.
    private async Task<IActionResult> Respond(WikiWrite write, string action, CancellationToken ct)
    {
        if (write.Page is not { } page) return Problem(statusCode: write.Status, title: write.Title);
        await Notify(page.Path, page.Version, action);
        return Ok(await Resolve(page, ct));
    }

    /// <summary>
    /// SignalR is a hint, never a queue. The transaction has already committed, so a broadcast that
    /// fails is logged and the request still succeeds; clients recover the truth from REST.
    /// </summary>
    private async Task Notify(string path, int version, string action,
        string? fromPath = null, string? toPath = null, int descendants = 0)
    {
        try { await hub.SendAsync("wikiChanged", new { path, version, action, fromPath, toPath, descendants }, CancellationToken.None); }
        catch (Exception ex) { logger.LogWarning(ex, "Wiki notification failed for {Path}", path); }
    }
}
