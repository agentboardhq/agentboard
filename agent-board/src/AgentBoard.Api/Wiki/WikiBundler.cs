using System.Globalization;
using System.Text;
using AgentBoard.Api.Insights;

namespace AgentBoard.Api.Wiki;

/// <summary>Either the bundle, or the 404 the controller should answer with for its named page.</summary>
public sealed record WikiBundleResult(WikiBundle? Bundle, string Title = "", string? Detail = null);

/// <summary>
/// Resolves a curated reading path into the pages it names.
///
/// There is no bundle table, and that is the feature. A reading order is prose with links in it, so
/// it is an ordinary wiki page: versioned, diffable, reviewable, and editable with the tools an agent
/// already has. A second CRUD surface would be a second place for the same knowledge to rot.
///
/// The traversal is breadth-first by design rather than by convenience. Depth is "the named page,
/// then what it links, then what those link", so a level is a round trip: one query for every path
/// at that level, never one per link.
/// </summary>
public sealed class WikiBundler(WikiStore store)
{
    /// <summary>Curated pages may link curated pages, but a wiki is densely linked and each level
    /// multiplies. Three is the point past which a bundle stops being a reading list.</summary>
    public const int MaxDepth = 3;

    /// <summary>Roughly 100k tokens of Markdown. Past this a bundle is not a thing anyone can read in
    /// one sitting, and returning it unbounded turns one GET into a context-window accident.</summary>
    public const int MaxCharacters = 400_000;

    /// <summary>
    /// The other end that has to be bounded. A level is fetched whole before the character cap can be
    /// applied to it, so without this an index page linking ten thousand paths would have the server
    /// read ten thousand pages to return two. Links discovered past this are not looked up at all.
    /// </summary>
    public const int MaxPages = 200;

    /// <summary>The redirect budget in Wiki.tsx, so a chain the reader can follow is one this follows.</summary>
    private const int MaxHops = 8;

    public async Task<WikiBundleResult> BundleAsync(WikiBundleQuery query, CancellationToken ct)
    {
        var generatedAt = DateTime.UtcNow;
        var items = new List<WikiBundleItem>();
        StringBuilder? body = query.ManifestOnly ? null : new StringBuilder();
        // Two paths reach the same page when one of them is a stub, so both the link target and what it
        // resolved to are marked seen. First occurrence in traversal order wins and later ones vanish.
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var frontier = new List<Link>([new(query.Path, null, null, true)]);
        long characters = 0;
        // Two different stops: `full` means no more content is affordable and the traversal ends here;
        // `overflowed` means links were left unexplored. Both make the answer a prefix of the real one.
        var full = false;
        var overflowed = false;

        for (var depth = 0; depth <= query.Depth && frontier.Count > 0 && !full; depth++)
        {
            var resolved = await ResolveAsync([.. frontier.Where(l => l.IsPath && !seen.Contains(l.Path)).Select(l => l.Path)], ct);
            var next = new List<Link>();
            foreach (var link in frontier)
            {
                if (!seen.Add(link.Path)) continue;
                if (!link.IsPath)
                {
                    Add(items, body, new(items.Count, link.Path, depth, "invalid", link.LinkedFrom, link.Href, null, null, null, null,
                        [], null, null, "This link stays inside the wiki but is not a wiki path, so no page can exist at it. The reader sees a broken link here too."));
                    continue;
                }
                var (page, movedFrom, status, note) = resolved[link.Path];
                if (page is not null && query.Project is not null && page.Project != query.Project)
                {
                    Add(items, body, new(items.Count, link.Path, depth, "excluded", link.LinkedFrom, link.Href,
                        null, null, null, null, [], null, movedFrom,
                        "This link belongs to another project. Read it without the project filter to follow the cross-project reference."));
                    continue;
                }
                if (page is null || status is not "included")
                {
                    Add(items, body, new(items.Count, link.Path, depth, status, link.LinkedFrom, link.Href,
                        page?.Title, page?.Version, page?.UpdatedBy, page?.UpdatedAt, page?.Tags ?? [], null, movedFrom, note));
                    continue;
                }
                // Everything discovered but not affordable is still reported, so the answer names what it
                // cut rather than silently ending. Nothing past this level is even looked up.
                if (characters + page.Markdown.Length > MaxCharacters) full = true;
                if (full)
                {
                    Add(items, body, new(items.Count, page.Path, depth, "omitted", link.LinkedFrom, link.Href,
                        page.Title, page.Version, page.UpdatedBy, page.UpdatedAt, page.Tags, TokenEstimate.Of(page.Markdown.Length), movedFrom,
                        $"The bundle reached its {Count(MaxCharacters)} character cap before this page. Read it on its own, or bundle a narrower page."));
                    continue;
                }
                seen.Add(page.Path);
                characters += page.Markdown.Length;
                Add(items, body, new(items.Count, page.Path, depth, "included", link.LinkedFrom, link.Href,
                    page.Title, page.Version, page.UpdatedBy, page.UpdatedAt, page.Tags, TokenEstimate.Of(page.Markdown.Length), movedFrom, null), page.Markdown);
                if (depth >= query.Depth) continue;
                foreach (var outbound in WikiLinks.Extract(page.Markdown))
                {
                    if (items.Count + next.Count >= MaxPages) { overflowed = true; break; }
                    next.Add(new(outbound.Path, outbound.Href, page.Path, outbound.IsPath));
                }
            }
            frontier = next;
        }

        if (items is [{ Status: not "included" } root, ..])
            return new(null, root.Status == "deleted" ? "This wiki page was deleted." : "No wiki page has ever been written at this path.",
                root is { Status: "missing", MovedFrom: null }
                    ? "A bundle is a wiki page with links in it, so the page it is named after has to exist. Write the reading list, then bundle it."
                    : root.Note);

        var tokens = TokenEstimate.Of(characters);
        var pages = items.Count(i => i.Status == "included");
        var stopped = full ? $"**Truncated at the {Count(MaxCharacters)} character cap** - the pages below are the start of the reading order, not all of it."
            : overflowed ? $"**Stopped at {MaxPages} entries** - some links were left unexplored. Split the reading list, or bundle it a level shallower."
            : null;
        var title = items[0].Title ?? query.Path;
        return new(new(query.Path, title, query.Depth, generatedAt, pages, items.Count - pages,
            tokens, full || overflowed, MaxCharacters, MaxPages, TokenMethod.Default, items,
            body is null ? null : Preamble(query, title, generatedAt, pages, tokens, stopped) + body.ToString(), Projects.ProjectScopeInfo.For(query.Project,items.Count(i=>i.Status=="excluded"))));
    }

    /// <summary>
    /// Every path at one level, in one query, plus the redirect chases they need - also batched, one
    /// query per hop rather than one per chain, because a level of ten links is at most one chain deep
    /// in practice and never worth ten round trips.
    /// </summary>
    private async Task<Dictionary<string, Resolution>> ResolveAsync(IReadOnlyList<string> paths, CancellationToken ct)
    {
        var resolved = new Dictionary<string, Resolution>(StringComparer.Ordinal);
        var chains = paths.Distinct(StringComparer.Ordinal).ToDictionary(p => p, p => new Chain(p), StringComparer.Ordinal);
        var pending = chains.Keys.ToList();
        for (var hop = 0; hop < MaxHops && pending.Count > 0; hop++)
        {
            var fetched = await store.PagesAsync([.. pending.Select(p => chains[p].At).Distinct(StringComparer.Ordinal)], ct);
            var again = new List<string>();
            foreach (var requested in pending)
            {
                var chain = chains[requested];
                if (!fetched.TryGetValue(chain.At, out var page))
                    resolved[requested] = new(null, chain.Origin, "missing", chain.Origin is null
                        ? "No page has ever been written at this path. The curated page points at something that does not exist."
                        : $"The redirect at {chain.Origin} points to {chain.At}, where no page exists.");
                else if (page.DeletedAt is not null)
                    resolved[requested] = new(page, chain.Origin, "deleted",
                        $"Deleted by {page.DeletedBy} at {page.DeletedAt:O}. A deleted page is deliberately not content any more, so it is named here rather than read.");
                else if (page.MovedTo is not { } target)
                    resolved[requested] = new(page, chain.Origin, "included", null);
                else if (!chain.Seen.Add(target))
                    resolved[requested] = new(null, chain.Origin ?? chain.At, "missing",
                        $"Redirects from {requested} run in a circle and never reach a page. Point one of those stubs somewhere real.");
                else
                {
                    chain.Origin ??= chain.At;
                    chain.At = target;
                    again.Add(requested);
                }
            }
            pending = again;
        }
        foreach (var requested in pending)
            resolved[requested] = new(null, chains[requested].Origin, "missing",
                $"Redirects from {requested} are more than {MaxHops} pages deep. Point the stub straight at the page.");
        return resolved;
    }

    private static void Add(List<WikiBundleItem> items, StringBuilder? body, WikiBundleItem item, string? markdown = null)
    {
        items.Add(item);
        if (body is null) return;
        body.Append("\n---\n\n## ").Append(item.Order + 1).Append(". ")
            .Append(item.Status == "included" ? item.Title : $"{Sentence(item.Status)}: {item.Path}").Append("\n\n");
        body.Append('`').Append(item.Path).Append('`');
        if (item.Version is { } version) body.Append(" · v").Append(version.ToString(CultureInfo.InvariantCulture));
        if (item.UpdatedBy is { } author) body.Append(" · updated by ").Append(author);
        if (item.UpdatedAt is { } at) body.Append(" · ").Append(at.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture));
        if (item.Tags is [_, ..] tags) body.Append(" · tags: ").Append(string.Join(", ", tags));
        if (item.LinkedFrom is { } from) body.Append(" · linked from `").Append(from).Append('`');
        if (item.MovedFrom is { } stub) body.Append(" · reached through the redirect at `").Append(stub).Append('`');
        body.Append("\n\n");
        if (item.Note is { } note) body.Append('*').Append(note).Append("*\n");
        if (markdown is not null) body.Append(markdown.TrimEnd()).Append('\n');
    }

    private static string Preamble(WikiBundleQuery query, string title, DateTime generatedAt, int pages, TokenEstimate tokens, string? stopped)
        => $"""
            # Reading bundle: {title}

            Assembled from the wiki page `{query.Path}` at {generatedAt:O}, following its internal links {query.Depth} level{(query.Depth == 1 ? "" : "s")} deep.
            {pages} page{(pages == 1 ? "" : "s")}, {Count(tokens.Characters)} characters, about {Count(tokens.EstimatedTokens)} tokens.{(stopped is null ? "" : " " + stopped)}

            {TokenMethod.Default.Caveat}

            """;

    private static string Sentence(string status) => char.ToUpperInvariant(status[0]) + status[1..];

    /// <summary>The prose is English wherever the server happens to be, so its digits are grouped that
    /// way too rather than by the host's locale.</summary>
    private static string Count(long value) => value.ToString("N0", CultureInfo.InvariantCulture);

    private sealed record Link(string Path, string? Href, string? LinkedFrom, bool IsPath);
    private sealed record Resolution(WikiPage? Page, string? MovedFrom, string Status, string? Note);
    private sealed class Chain(string at)
    {
        public string At { get; set; } = at;
        public string? Origin { get; set; }
        public HashSet<string> Seen { get; } = new(StringComparer.Ordinal) { at };
    }
}
