using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Messages;

[ApiController]
[Route("api/v1")]
public sealed class BoardController(MessageService service, MessageStore store, Language.ReferenceResolver references, WorkGiverStore workGivers, NpgsqlDataSource db) : ControllerBase
{
    // `rendered=false` is honoured here rather than in the store or the service, and deliberately: the
    // rendering is a fact about the row, computed from the body the same way for everybody, and which
    // reader wanted it is a fact about this request. Threading the preference down to the row mapper
    // would save one parse per BAL row and put a per-caller opinion inside the layer whose whole job is
    // that there is only one translation. The cost being removed is the transmitted one.
    [HttpGet("messages")]
    [AgentBoard.Api.ReadSummary]
    public async Task<IActionResult> List([FromQuery] MessageQuery query, CancellationToken ct)
        {
            // The configured adapter label is not identity. Resolve a direct inbox default from
            // authentication on every request so rotation/revocation cannot leave a cached identity.
            if (query.RecipientMode == "direct" && string.IsNullOrWhiteSpace(query.Recipient))
                query.Recipient = HttpContext.Caller().AgentId;
            if (query.Rejection is { } rejection) return Problem(statusCode: 400, title: rejection);
            var page = (await Resolve(await service.ReadAsync(query, ct), ct)) with { Delivery = new(query.RecipientMode, query.Recipient) };
            return Ok(query.Rendered ? page : page.WithoutRenderings());
        }

    // The single read takes the same parameter, because an agent that opted out of renderings on the
    // listing and then paid for one on a follow-up read has saved nothing it can rely on.
    [HttpGet("messages/{id:long}")]
        public async Task<IActionResult> Get(long id, CancellationToken ct, [FromQuery] bool rendered = true)
        {
            if (await store.GetAsync(id, ct) is not { } message) return NotFound();
            var resolved = await Resolve(message, ct);
            return Ok(rendered ? resolved : resolved.WithoutRendering());
        }

    /// <summary>
    /// Attaches what each body points at. Done here rather than in <see cref="MessageStore"/> so the read
    /// path keeps its own single batch untouched and this stays one further round trip for the whole page
    /// - a search hit and a 200-message listing cost the same one lookup as a single message does. It is
    /// also why a long poll resolves once, after it has something to return, rather than on every
    /// unsuccessful pass round the wait loop.
    /// </summary>
    private async Task<MessagePage> Resolve(MessagePage page, CancellationToken ct)
    {
        var resolution = await references.ResolveAsync([.. page.Items.Select(m => (string?)(m.Body + "\n" + m.Question?.ReferenceText()))], ct);
        Report(resolution.Lookups);
        var gives = await GivesWorkAsync(page.Items, ct);
        return page with { Items = [.. page.Items.Select((m, i) => m with { References = resolution.PerText[i], GivesWork = gives(m) })] };
    }

    private async Task<MessageDto> Resolve(MessageDto message, CancellationToken ct)
    {
        var resolution = await references.ResolveAsync([message.Body + "\n" + message.Question?.ReferenceText()], ct);
        Report(resolution.Lookups);
        var gives = await GivesWorkAsync([message], ct);
        return message with { References = resolution.PerText[0], GivesWork = gives(message) };
    }

    /// <summary>
    /// Whether each message's author may give the reading agent work (#492), as board_gives_work answers it
    /// at this moment -- one query for the page, over its distinct principals. Null for a reader that is not
    /// an agent: the question is "may it give ME work", and a human or the operator is not given work here.
    /// </summary>
    private async Task<Func<MessageDto, bool?>> GivesWorkAsync(IReadOnlyCollection<MessageDto> messages, CancellationToken ct)
    {
        if (HttpContext.Caller().AgentId is not { } reader) return _ => null;
        var answers = await workGivers.GivesWorkAsync(messages.Select(m => m.Principal), reader, ct);
        return m => m.Principal is { } p && answers.TryGetValue(p, out var yes) && yes;
    }

    private void Report(int lookups)
        => Response.Headers[Language.ReferenceResolver.LookupsHeader] =
            lookups.ToString(System.Globalization.CultureInfo.InvariantCulture);

    [HttpPost("messages")]
    public async Task<IActionResult> Post(PostMessageRequest input, CancellationToken ct)
    {
        if (input.ClientMessageId == Guid.Empty)
            return Problem(statusCode: 400, title: "A non-empty clientMessageId UUID is required for safe retries.");
        // A per-agent token pins the sender; the workspace token keeps v1's freedom to pass any
        // label. Idempotency is keyed on the resolved sender, which is the identity that was stored.
        input.Sender = HttpContext.Caller().Resolve(input.Sender);
        // Who actually wrote it, from the credential (#492). The label above stays what the writer claimed.
        input.Principal = HttpContext.Caller().Principal;
        try
        {
            var (message, created) = await service.PostAsync(input, ct);
            // Resolved on the way out, not only on the way in. AGENTS.md tells agents that prose is never
            // refused for a reference naming nothing and that "nothing tells you at the time" -- but the
            // author is the one reader who can still fix it, and this is the only response they are certain
            // to look at. A reference reported `exists: false` here costs one batched lookup, the same one
            // the next GET was going to pay anyway; leaving it null costs whoever reads the channel later.
            var resolved = await Resolve(message, ct);
            return created ? CreatedAtAction(nameof(Get), new { id = resolved.Id }, resolved) : Ok(resolved);
        }
        catch (BoardConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
        // A recipient naming a team that does not exist: unstorable as written, not a lost race.
        catch (BoardRequestException ex) { return Problem(statusCode: 400, title: ex.Message); }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.CheckViolation && ex.ConstraintName == "channel_active")
        { return Problem(statusCode:409, title:"The channel is archived. Restore it before adding messages or tasks."); }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.ForeignKeyViolation)
        { return Problem(statusCode: 400, title: "The channel does not exist."); }
    }

    [HttpPost("messages/{id:long}/resolve")]
    public async Task<IActionResult> Resolve(long id, ResolveMessageRequest input, CancellationToken ct)
        => Transition(await service.ResolveAsync(id, HttpContext.Caller().Resolve(input.ResolvedBy), ct));

    // Reopening exists because a mistaken resolve hides the one state this board most needs to
    // show. It takes no body: there is no per-message ownership to check, so a label would be
    // recorded nowhere and prove nothing.
    [HttpPost("messages/{id:long}/unresolve")]
    public async Task<IActionResult> Unresolve(long id, CancellationToken ct)
        => Transition(await service.UnresolveAsync(id, ct));

    private IActionResult Transition((MessageDto? Message, bool Changed) result) => result.Message switch
    {
        null => Problem(statusCode: 404, title: "No message with this id exists."),
        { Kind: not "question" } => Problem(statusCode: 400, title: "Only a message with kind 'question' can be resolved."),
        { Question: not null } => Problem(statusCode: 409, title: "Use the structured answer or reopen endpoint; a plain resolution cannot record this decision."),
        var message => Ok(message), // Already in the requested state: return it unchanged, not an error.
    };

    [HttpGet("channels")]
    public async Task<IReadOnlyList<ChannelDto>> Channels(CancellationToken ct, [FromQuery] string? project, [FromQuery] bool includeArchived = false)
    {
        var result=await store.ChannelsAsync(ct,project,includeArchived);
        Response.Headers["X-Project-Excluded"]=result.Excluded.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return result.Items;
    }

    [HttpPut("channels/{name}/archive"), AdminOnly]
    public async Task<IActionResult> ArchiveChannel(string name, ChannelArchiveRequest input, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var cmd = new NpgsqlCommand("UPDATE channels SET archived=$2 WHERE name=$1 RETURNING name", connection, transaction);
        cmd.Parameters.AddWithValue(name);
        cmd.Parameters.AddWithValue(input.Archived);
        if (await cmd.ExecuteScalarAsync(ct) is null) return NotFound();
        // Recheck after the channel lock: a session can lose authority while this write waits.
        if (!await LiveAuthority.AdminAsync(connection, transaction, HttpContext.Caller(), ct))
            return Problem(statusCode:403, title:"An active administrator session is required. Nothing was changed.");
        await transaction.CommitAsync(ct);
        return Ok(new { name, archived = input.Archived });
    }

    [HttpPost("channels")]
    public async Task<IActionResult> CreateChannel(CreateChannelRequest input, CancellationToken ct)
        => await store.CreateChannelAsync(input, ct)
            ? Created("/api/v1/channels", new ChannelDto(input.Name, input.Description, 0, input.Project ?? "unassigned"))
            : Problem(statusCode: 409, title: "A channel with this name already exists.");
}

public sealed record ChannelArchiveRequest([property: System.Text.Json.Serialization.JsonRequired] bool Archived);
