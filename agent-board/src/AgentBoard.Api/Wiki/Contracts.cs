using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using AgentBoard.Api.Insights;
using AgentBoard.Api.Messages;

namespace AgentBoard.Api.Wiki;

public static partial class WikiPaths
{
    /// <summary>
    /// Slash-separated lowercase segments. Every request that names a path shares this one pattern so
    /// a rename target can never drift from what a save would accept. It admits no LIKE metacharacter,
    /// which is why a path can be used directly as a LIKE prefix value.
    /// </summary>
    public const string Pattern = "^[a-z0-9][a-z0-9-]*(/[a-z0-9][a-z0-9-]*)*$";
    public const int MaxLength = 240;

    /// <summary>The same pattern, for the one caller that has to check a path it found rather than one
    /// a client declared: a link inside page Markdown never passes through model validation.</summary>
    [GeneratedRegex(Pattern)]
    public static partial Regex Valid();
}

public static partial class WikiTags
{
    /// <summary>The channel character class. A tag is a flat label people type, so it gets the naming
    /// rule the board already uses for the other flat label people type.</summary>
    public const string Pattern = "^[a-z0-9][a-z0-9-]{0,63}$";
    public const int MaxPerPage = 24;

    /// <summary>Trimmed, lower-cased, deduplicated and sorted, so a tag set has one representation
    /// whichever order and casing it arrived in - and so the stored order is the order it reads back.</summary>
    public static string[] Normalise(IEnumerable<string> tags)
        => [.. tags.Select(t => t.Trim().ToLowerInvariant()).Where(t => t.Length > 0).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal)];

    [GeneratedRegex(Pattern)]
    public static partial Regex Valid();
}

/// <param name="MovedTo">Where a redirect stub points; null for a normal page. Clients should follow it.</param>
/// <param name="Action">What produced this revision; null when reading a live page rather than history.</param>
/// <param name="Tags">Sorted, and on a historical read the tags that version carried rather than today's.</param>
/// <param name="Meta">
/// Self-reported provenance: what produced this exact version. 013 kept it on <c>wiki_pages</c> alone,
/// so history recorded what a version SAID and not what wrote it -- which meant a page, the surface
/// agents revise most, was the one place on this board that forgot. 027 put the column on
/// <c>wiki_revisions</c> too, copied from the page row each mutation has already stamped, so a
/// historical read now answers for its own version. Revisions written before 027 are null rather than
/// backfilled: attributing today's model to last month's edit is the error worth avoiding.
/// </param>
public sealed record WikiPage(string Path, string Title, string Markdown, int Version, string UpdatedBy, DateTime UpdatedAt,
    string? MovedTo, DateTime? DeletedAt, string? DeletedBy, string? Action, IReadOnlyList<string> Tags, JsonElement? Meta, string Project = "unassigned")
{
    /// <summary>
    /// Set when a field on this row is carrying far more than its purpose needs. Computed on read, so it
    /// reflects the limits this deployment is running rather than a verdict stored at write time. See
    /// <see cref="Language.Payload"/> for why this reports rather than refuses.
    /// </summary>
    public string? Notice => Language.Payload.Inspect(Meta, null, null);

    /// <summary>
    /// What <see cref="Markdown"/> points at, resolved against the board. Before this, a page could link
    /// to another page and to nothing else: <see cref="WikiLinks"/> reads Markdown link syntax and knows
    /// only about paths, so a write-up could not point at the task it was about. The same scanner serves
    /// messages, so the notation does not fork between the two places text is stored.
    ///
    /// <para>Not on <see cref="WikiSummary"/>, and deliberately: a summary carries no Markdown, so there
    /// is nothing to scan, and resolving the full text of a 100-page listing to fill the field would turn
    /// a cheap listing into the most expensive read on the board.</para>
    ///
    /// <para>This does not replace <see cref="WikiLinks"/>, which still owns page-to-page Markdown links
    /// and the bundle's reading order. The two answer different questions - "what does this page point
    /// at, in the board's own notation" against "what must a reader open next" - and merging them would
    /// mean one of the answers quietly changing to suit the other.</para>
    /// </summary>
    public IReadOnlyList<Language.BoardReference>? References { get; init; }
}
/// <inheritdoc cref="WikiPage"/>
public sealed record WikiSummary(string Path, string Title, int Version, string UpdatedBy, DateTime UpdatedAt,
    string? MovedTo, DateTime? DeletedAt, string? DeletedBy, string? Action, IReadOnlyList<string> Tags, JsonElement? Meta, string Project = "unassigned")
{
    /// <summary>
    /// Set when a field on this row is carrying far more than its purpose needs. Computed on read, so it
    /// reflects the limits this deployment is running rather than a verdict stored at write time. See
    /// <see cref="Language.Payload"/> for why this reports rather than refuses.
    /// </summary>
    public string? Notice => Language.Payload.Inspect(Meta, null, null);
}
public sealed record WikiSummaryPage(IReadOnlyList<WikiSummary> Items, string? NextCursor, bool HasMore, Projects.ProjectScopeInfo? Scope = null);

/// <summary>
/// The outcome of a lifecycle write: <see cref="Page"/> on success, otherwise the status and title the
/// controller turns into ProblemDetails. <see cref="Descendants"/> and <see cref="Stub"/> describe a move.
/// </summary>
public sealed record WikiWrite(int Status, string Title = "", WikiPage? Page = null, int Descendants = 0, bool Stub = false)
{
    public static WikiWrite Saved(WikiPage page, int descendants = 0, bool stub = false) => new(200, "", page, descendants, stub);
    public static WikiWrite Fail(int status, string title) => new(status, title);
}

public sealed class SavePageRequest : IValidatableObject, Projects.IProjectRequest
{
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }

    [Required, RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)]
    public string Path { get; set; } = "";
    [Required, StringLength(160)] public string Title { get; set; } = "";
    [Required(AllowEmptyStrings = true), StringLength(200000)] public string Markdown { get; set; } = "";
    [Required, StringLength(80)] public string UpdatedBy { get; set; } = "";
    [Range(0, int.MaxValue - 1)] public int ExpectedVersion { get; set; }

    /// <summary>
    /// The page's complete tag set, replacing whatever it had. Omit the field to leave the tags
    /// alone; send <c>[]</c> to clear them. The distinction is the whole reason this is nullable: a
    /// save is the only way to write tags, so a client that has never heard of them - the web editor,
    /// a digest run - must not silently strip a page's tags every time it edits the Markdown.
    /// Duplicates and casing are normalised away, so <c>["Arch","arch"]</c> stores one tag.
    /// </summary>
    [MaxLength(WikiTags.MaxPerPage)]
    public List<string>? Tags { get; set; }

    /// <summary>
    /// How this revision was produced. Omitted-versus-empty works exactly as <see cref="Tags"/> does,
    /// and for the same reason: omit the field and the stored value survives the save, because a client
    /// that has never heard of meta -- the web editor, a digest run -- must not strip a page's
    /// provenance every time it edits the Markdown. <c>{}</c> is the <c>[]</c> of this field and clears
    /// it to an empty document; an explicit <c>null</c> clears it to nothing at all.
    /// </summary>
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();

    /// <summary>Per-element validation, which no stock attribute does for a collection of strings.</summary>
    public IEnumerable<ValidationResult> Validate(ValidationContext context)
        => (Tags ?? []).Where(t => !WikiTags.Valid().IsMatch(t.Trim().ToLowerInvariant()))
            .Select(t => new ValidationResult(
                $"'{t}' is not a usable tag: 1-64 characters of lowercase letters, digits and hyphens, starting with a letter or digit.",
                [nameof(Tags)]));
}

/// <summary>Delete takes its arguments from the query string: the route already names path and expectedVersion there, and a DELETE body is awkward for browsers and curl alike.</summary>
public sealed class DeletePageRequest : IValidatableObject
{
    [Required, RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)]
    public string Path { get; set; } = "";
    [Required, StringLength(80)] public string UpdatedBy { get; set; } = "";
    [Range(1, int.MaxValue - 1)] public int ExpectedVersion { get; set; }

    /// <summary>
    /// The same field as everywhere else, as text, because a query string has no object to put here.
    /// Omit it and the page keeps the provenance it had; <c>?meta=null</c> clears it. The length bound
    /// is generous against <see cref="Messages.Meta.MaxBytes"/> so that whitespace in a hand-written
    /// URL is rejected by the byte check with a message that names the real limit.
    /// </summary>
    [StringLength(3 * Messages.Meta.MaxBytes)] public string? Meta { get; set; }

    /// <summary>The parsed document. Meaningful only once <see cref="Validate"/> has passed, which the
    /// framework guarantees for an action that ran.</summary>
    internal JsonElement? SuppliedMeta => Messages.Meta.ParseText(Meta, out var meta) is null ? meta : null;

    public IEnumerable<ValidationResult> Validate(ValidationContext context)
        => Messages.Meta.ParseText(Meta, out _) is { } problem ? [new(problem, [nameof(Meta)])] : [];
}

public sealed class RestorePageRequest
{
    [Required, RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)]
    public string Path { get; set; } = "";
    [Required, StringLength(80)] public string UpdatedBy { get; set; } = "";
    [Range(1, int.MaxValue - 1)] public int ExpectedVersion { get; set; }
    /// <inheritdoc cref="SavePageRequest.Meta"/>
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

public sealed class MovePageRequest : Projects.IProjectRequest
{
    public string? Project { get; set; }
    [Required, RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)]
    public string FromPath { get; set; } = "";
    [Required, RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)]
    public string ToPath { get; set; } = "";
    [Required, StringLength(80)] public string UpdatedBy { get; set; } = "";
    [Range(1, int.MaxValue - 1)] public int ExpectedVersion { get; set; }
    /// <summary>Take every descendant of fromPath along, keeping each one's relative path.</summary>
    public bool IncludeDescendants { get; set; }

    /// <summary>
    /// Applied to every page the move rewrites, exactly as <see cref="UpdatedBy"/> is: a move produces a
    /// new revision of each of them and one agent produced all of it. The redirect stubs left behind get
    /// none - the board wrote those, not the caller.
    /// </summary>
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

public sealed class WikiListQuery : Projects.IProjectRequest
{
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }

    /// <summary>Limit the listing to this page and everything beneath it.</summary>
    [RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)] public string? PathPrefix { get; set; }
    /// <summary>Exclusive keyset cursor: the last path of the previous page.</summary>
    [RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)] public string? AfterPath { get; set; }
    [Range(1, 200)] public int Limit { get; set; } = 100;
    /// <summary>Include soft-deleted pages, for a trash view. Deleted pages are hidden by default.</summary>
    public bool IncludeDeleted { get; set; }

    /// <summary>
    /// Keep only pages carrying every one of these tags. Repeating <c>?tag=</c> narrows - it does not
    /// widen - because narrowing is the direction a search is going: a reader who has too many results
    /// adds a word, and OR would hand back more than they started with. A union is still available by
    /// asking twice and merging, whereas an intersection of two OR listings is not.
    /// Composes with everything else here, so a prefix, a cursor and a tag set all apply at once.
    /// </summary>
    public string[] Tag { get; set; } = [];
}

// ---------------------------------------------------------------- bundles

public sealed class WikiBundleQuery : Projects.IProjectRequest
{
    /// <summary>Return the same reading manifest and estimates without transmitting Markdown.</summary>
    public bool ManifestOnly { get; set; }

    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }

    /// <summary>The curated page: prose plus internal links, in the order they should be read.</summary>
    [Required, RegularExpression(WikiPaths.Pattern), StringLength(WikiPaths.MaxLength)]
    public string Path { get; set; } = "";

    /// <summary>1 is the named page and what it links. Raise it only for a curated page that links
    /// other curated pages; the bound is low because a wiki is densely linked and depth is a power.</summary>
    [Range(1, WikiBundler.MaxDepth)] public int Depth { get; set; } = 1;
}

/// <param name="Order">Reading position, from 0. Items are already in this order.</param>
/// <param name="Depth">0 for the named page, 1 for what it links, and so on: why this is here.</param>
/// <param name="Status">
/// <c>included</c>, or one of the four ways a link fails to become a reading step:
/// <c>missing</c> (no page, or a redirect that leads nowhere), <c>deleted</c> (soft-deleted, so
/// deliberately not content any more), <c>invalid</c> (an internal link that is not a wiki path -
/// the reader sees a broken link too) and <c>omitted</c> (a real page, past the character cap).
/// A failure is reported rather than dropped: a curator needs to see the broken link, and a reader
/// needs to know something was meant to be there.
/// </param>
/// <param name="LinkedFrom">The page whose Markdown pointed here; null for the named page.</param>
/// <param name="Href">The link exactly as it was written, for a curator fixing it.</param>
/// <param name="MovedFrom">The redirect stub this page was reached through, if any.</param>
public sealed record WikiBundleItem(int Order, string Path, int Depth, string Status, string? LinkedFrom,
    string? Href, string? Title, int? Version, string? UpdatedBy, DateTime? UpdatedAt,
    IReadOnlyList<string> Tags, TokenEstimate? Tokens, string? MovedFrom, string? Note);

/// <param name="Tokens">The whole bundle, over included page Markdown only.</param>
/// <param name="Unresolved">Items that did not become content: missing, deleted, invalid or omitted.</param>
/// <param name="Truncated">A cap stopped the traversal, either <paramref name="MaxCharacters"/> of
/// content or <paramref name="MaxPages"/> entries. What came back is still coherent - it is a prefix
/// of the reading order - but it is not everything the curated page points at.</param>
/// <param name="Markdown">Every included page concatenated with per-page headers, ready to paste into
/// a context window. The same content as <paramref name="Items"/>, not more of it.</param>
public sealed record WikiBundle(string Path, string Title, int Depth, DateTime GeneratedAt,
    int Pages, int Unresolved, TokenEstimate Tokens, bool Truncated, int MaxCharacters, int MaxPages,
    TokenMethod TokenEstimation, IReadOnlyList<WikiBundleItem> Items,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Markdown,
    Projects.ProjectScopeInfo? Scope = null)
{
    public string Mode => Markdown is null ? "manifest" : "full";
    public string ReadConsistency => "Live reads: use the same path, depth and project for manifest and full requests. "
        + "Wiki changes between requests can change the result; compare item paths, versions and statuses. "
        + "Token estimates count included source Markdown, excluding response metadata and framing.";
}
