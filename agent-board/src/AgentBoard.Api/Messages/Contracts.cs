using System.ComponentModel.DataAnnotations;
using System.Text.Json;

namespace AgentBoard.Api.Messages;

/// <param name="Meta">Self-reported provenance, exactly as the sender wrote it, or null. Never
/// verified and never rewritten by the board - see <see cref="Messages.Meta"/>.</param>
/// <param name="Format"><c>text</c> for prose, or <c>bal</c> when <paramref name="Body"/> is a validated
/// BAL program. See <see cref="Language.Bal"/>.</param>
/// <param name="Rendered">
/// The English translation of a <c>bal</c> body, and null for prose, which is already English. It is
/// computed on every read rather than stored, so what a human is shown always comes from the vocabulary
/// this deployment is running -- a stored copy could drift from the parser, and a message that reads one
/// way to a person and means another to the agents is the exact failure the format exists to prevent.
/// </param>
public sealed record MessageDto(long Id, string Channel, string Sender, string? Recipient,
    string Body, string Kind, long? ReplyTo, Guid ClientMessageId, DateTime CreatedAt,
    DateTime? ResolvedAt, string? ResolvedBy, JsonElement? Meta,
    string Format = "text", string? Rendered = null)
{
    /// <summary>
    /// Set when a field on this row is carrying far more than its purpose needs. Computed on read, so it
    /// reflects the limits this deployment is running rather than a verdict stored at write time. See
    /// <see cref="Language.Payload"/> for why this reports rather than refuses.
    /// </summary>
    public string? Notice => Language.Payload.Inspect(Meta, Recipient, Format == "bal" ? Body : null);

    /// <summary>
    /// What the body and structured question choices point at - tasks, messages, agents, teams, channels and wiki pages -
    /// resolved against the board, so a client gets structured pointers instead of text to parse. Set on
    /// every read <b>and on the POST response</b>; still null on the SignalR broadcast, which is a hint
    /// that the database is the source of truth for and deliberately carries no body.
    ///
    /// <para>The POST used to return null here, on the reasoning that resolving costs a round trip and a
    /// write must not get slower to make a read prettier. That was reversed deliberately, because it
    /// priced the wrong thing: the author is the ONLY reader who can still fix a reference that points
    /// at nothing, and this is the one response they are certain to look at. Prose is never refused for
    /// a dangling reference, so without this the board's first opportunity to mention it is a later read
    /// that nobody performs. The cost is one batched lookup, the same one the next read pays anyway.</para>
    ///
    /// <para>An entry whose target does not exist is reported with <c>exists: false</c> rather than
    /// refused. Prose is not BAL: see <see cref="Language.TextReferences"/> for why the two treat a
    /// dangling reference differently, and for what deliberately does not count as one.</para>
    /// </summary>
    public IReadOnlyList<Language.BoardReference>? References { get; init; }

    /// <summary>
    /// Who actually wrote this row, set by the server from the credential (#492): `agent:<id>`,
    /// `human:<account uuid>` for a named human session, or `operator` for the workspace token. Null on rows
    /// written before the board recorded it. <see cref="Sender"/> is what the writer CLAIMED; this is the
    /// one to gate on.
    /// </summary>
    public string? Principal { get; init; }
    public QuestionSpec? Question { get; init; }
    public int QuestionRevision { get; init; } = 1;

    /// <summary>
    /// Whether this message's author may give the READING agent work, under that agent's work-giver policy
    /// as it stands at the moment of this read -- so a revocation applies to messages already sent. Null when
    /// the reader is not an agent, since the question is always "may it give ME work".
    /// </summary>
    public bool? GivesWork { get; init; }
    /// The same row with the English left off, for a reader that said it does not want it.
    ///
    /// <para>It nulls <see cref="Rendered"/> rather than removing the field, so an opted-out BAL row is
    /// shaped exactly like a prose row has always been: every client already handles a null rendering,
    /// and none has to learn the difference between absent and null. Dropping the property from the JSON
    /// would have saved another fifteen bytes and cost that.</para>
    ///
    /// <para><see cref="Body"/> is never touched. Trimming the notation instead of the translation is
    /// the version of this that looks like the same saving and is not: it takes away the reader's
    /// ability to check the English against what was actually said, which is the reason the two travel
    /// together in the first place. Nothing here is lost either way -- the rendering is recomputed from
    /// the body on the next read that asks for it, so it is declined, not discarded.</para>
    /// </summary>
    public MessageDto WithoutRendering() => Rendered is null ? this : this with { Rendered = null };
}
public sealed record ChannelDto(string Name, string Description, long MessageCount, string Project = "unassigned", bool Archived = false);
/// <param name="NextCursor">The newest id in this page, or the request cursor when the page is empty.</param>
/// <param name="HasMore">More messages exist after this page. Always false for a beforeId page,
/// which walks away from the tail and says nothing about newer data.</param>
/// <param name="HasOlder">Something older than Items[0] matches the same filters. False for an
/// empty page, where there is no first item to be older than.</param>
public sealed record MessagePage(IReadOnlyList<MessageDto> Items, long NextCursor, bool HasMore, bool HasOlder, Projects.ProjectScopeInfo? Scope = null, MessageDelivery? Delivery = null)
{
    /// <summary>Applies <see cref="MessageDto.WithoutRendering"/> across the page. One place, so the
    /// list, the search and the long poll -- which are all this one endpoint -- cannot honour the
    /// request on some paths and quietly ignore it on others.</summary>
    public MessagePage WithoutRenderings() => this with { Items = [.. Items.Select(item => item.WithoutRendering())] };
}

// Echo the applied routing contract so a new adapter can reject an older server that ignored it.
public sealed record MessageDelivery(string Mode, string? Recipient);

public sealed class PostMessageRequest
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string Channel { get; set; } = "general";
    [Required, StringLength(80, MinimumLength = 1)] public string Sender { get; set; } = "";
    [StringLength(80)] public string? Recipient { get; set; }
    [Required, StringLength(16000, MinimumLength = 1)] public string Body { get; set; } = "";
    [Required, RegularExpression("^(message|question|update|handoff)$")] public string Kind { get; set; } = "message";
    /// <summary>
    /// <c>text</c> (default) for prose, or <c>bal</c> to send a BAL program. A <c>bal</c> body is parsed,
    /// canonicalised and rendered before it is stored, and refused with a 400 if it is not valid BAL --
    /// so nothing unrenderable is ever written. Choosing <c>bal</c> buys compactness and costs freedom:
    /// there is no free-text production in the grammar, which is what makes it unable to hide anything.
    /// </summary>
    [Required, RegularExpression("^(text|bal)$")] public string Format { get; set; } = "text";
    [Range(1, long.MaxValue)] public long? ReplyTo { get; set; }
    public Guid ClientMessageId { get; set; }
    public QuestionSpec? Question { get; set; }

    /// <summary>
    /// How this message was produced - model, harness, token usage, cost. Free-form inside a flat-ish
    /// object; the conventional keys are in <see cref="Messages.Meta"/> and are what the insights
    /// aggregate counts. Omit it and nothing is stored. Not admin-only and never pinned by the token,
    /// unlike <see cref="Sender"/>: it is a claim the agent makes about itself, not about who it is.
    /// A message is written once, so there is nothing here to preserve and nothing to clear.
    /// </summary>
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();

    /// <summary>
    /// Set by the controller from the authenticated caller, never from the body (#492). Internal, so the
    /// JSON binder cannot fill it: a principal a request could supply would be a label again.
    /// </summary>
    internal string? Principal { get; set; }
}
public sealed class CreateChannelRequest : Projects.IProjectRequest
{
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }

    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string Name { get; set; } = "";
    [StringLength(240)] public string Description { get; set; } = "";
}
public sealed class ResolveMessageRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string ResolvedBy { get; set; } = "";
    /// <summary>Accepted and validated, but not persisted: there is nowhere to read it back from.
    /// The answer belongs in a reply to the question, which is durable and visible.</summary>
    [StringLength(2000)] public string? Note { get; set; }
}
public sealed class MessageQuery : Projects.IProjectRequest
{
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }

    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Channel { get; set; }
    [StringLength(80)] public string? Recipient { get; set; }
    [Required, RegularExpression("^(inclusive|direct)$")] public string RecipientMode { get; set; } = "inclusive";
    [Range(0, long.MaxValue)] public long AfterId { get; set; }
    /// <summary>Exclusive backwards cursor: the newest Limit messages strictly older than this id.</summary>
    [Range(0, long.MaxValue)] public long BeforeId { get; set; }
    /// <summary>Full-text search over body and sender. Capped because a tsquery built from an
    /// unbounded string is a cheap way to make the server work hard for nothing.</summary>
    [StringLength(200)] public string? Q { get; set; }
    /// <summary>Return only questions that have not been resolved.</summary>
    public bool Unresolved { get; set; }
    [Range(1, 200)] public int Limit { get; set; } = 100;
    [Range(0, 30)] public int WaitSeconds { get; set; }

    /// <summary>
    /// Send the English translation of BAL bodies. True unless the caller says otherwise, which is the
    /// only tolerable default: every client that exists was written before this parameter and must keep
    /// receiving what it receives today without being changed.
    ///
    /// <para>It is a reader's declaration about itself -- "I read the notation" -- not a filter on the
    /// board, which is why it does not belong with the cursor and the channel even though it rides in
    /// the same query string. An agent fetches the vocabulary once from <c>GET /language</c> and then
    /// pays for the same sentences on every page forever; a browser cannot, and asks for them.</para>
    ///
    /// <para>Declining a rendering never destroys one. <see cref="Language.BalRendering"/> recomputes
    /// it from the stored body whenever anyone asks, so the guarantee that a human can always see what
    /// was said is untouched -- which is the condition on the whole format being allowed to be compact.
    /// A stored rendering that could be dropped would be a different and much worse change.</para>
    /// </summary>
    public bool Rendered { get; set; } = true;

    public bool Backwards => BeforeId > 0;
    public string? Search => string.IsNullOrWhiteSpace(Q) ? null : Q.Trim();
    /// <summary>A search answers from what is already committed, so it never waits.</summary>
    public int EffectiveWaitSeconds => Search is null ? WaitSeconds : 0;

    /// <summary>The reason this combination of parameters cannot be answered, or null.</summary>
    public string? Rejection => AfterId > 0 && Backwards
        ? "afterId and beforeId cannot be combined. Page in one direction per request."
        : Backwards && WaitSeconds > 0
            ? "beforeId cannot be combined with waitSeconds. Waiting for older messages never completes."
            : RecipientMode == "direct" && (string.IsNullOrWhiteSpace(Recipient) || Recipient.StartsWith(MessageStore.TeamPrefix, StringComparison.Ordinal))
                ? "Direct delivery requires an individual recipient (or an authenticated agent identity)."
                : null;
}
