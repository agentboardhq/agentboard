using System.Text.RegularExpressions;

namespace AgentBoard.Api.Wiki;

/// <param name="Href">The destination exactly as the page wrote it, before normalisation.</param>
/// <param name="Path">The wiki path it normalises to.</param>
/// <param name="IsPath">Whether <paramref name="Path"/> is a path the wiki could hold. False means the
/// link is internal but malformed - the reader sees a broken wiki link, so a bundle has to say so.</param>
public sealed record WikiLink(string Href, string Path, bool IsPath);

/// <summary>
/// The internal links of a page, in document order.
///
/// This exists to agree with <c>Wiki.tsx</c>, which is the only other place that decides what a wiki
/// link is. Its three rules are reproduced here character for character - <see cref="Internal"/> is
/// its <c>internal</c>, <see cref="Normalise"/> is its <c>wikiPath</c>, and the <c>code</c> and
/// <c>wiki</c> alternatives of <see cref="Scanner"/> are its <c>wikiLinks</c> rewrite, in the same
/// alternation order so that a path shown inside a fence or a code span stays literal in both. A
/// bundle that disagreed with the rendered page would send a reader somewhere the page never pointed.
///
/// The remaining alternatives stand in for the CommonMark parser the client gets from react-markdown:
/// inline links, images (matched only to be discarded - an image is not a reading step), and the three
/// reference forms. Link destinations are taken as a run without whitespace or parentheses rather than
/// with CommonMark's balanced-paren rule; a wiki path contains neither, so the two agree on every href
/// that could name a page, and the cases where they differ are external links this drops anyway.
/// </summary>
public static partial class WikiLinks
{
    /// <summary>A link belongs to the wiki unless it names a scheme, a protocol-relative host, or an in-page anchor.</summary>
    public static bool Internal(string href)
        => href.Length > 0 && !Scheme().IsMatch(href) && !href.StartsWith("//", StringComparison.Ordinal) && !href.StartsWith('#');

    /// <summary><c>/project/x</c>, <c>./project/x</c>, <c>project/x/</c> and <c>project/x?v=2#top</c> all name one page.</summary>
    public static string Normalise(string href)
        => TrailingSlash().Replace(LeadingSlash().Replace(href.Split('?', '#')[0], ""), "");

    public static IReadOnlyList<WikiLink> Extract(string markdown)
    {
        // Reference definitions may follow their uses, so the scan records label references as they
        // appear and resolves them afterwards; the order of the uses is the reading order.
        var definitions = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var uses = new List<(string Value, bool IsLabel)>();
        foreach (Match m in Scanner().Matches(markdown))
        {
            if (m.Groups["code"].Success) continue;
            if (m.Groups["defline"].Success)
                definitions.TryAdd(m.Groups["deflabel"].Value.Trim(),
                    m.Groups["defangle"].Success ? m.Groups["defangle"].Value : m.Groups["defbare"].Value);
            else if (m.Groups["wikipath"].Success) uses.Add((m.Groups["wikipath"].Value.Trim(), false));
            else if (m.Groups["inline"].Success)
                uses.Add((m.Groups["angle"].Success ? m.Groups["angle"].Value : m.Groups["bare"].Value, false));
            // `[text][]` collapses onto its own text as the label; `[label]` is the shortcut form.
            else if (m.Groups["refuse"].Success)
                uses.Add((m.Groups["reflabel"].Value is { Length: > 0 } l ? l.Trim() : m.Groups["reftext"].Value.Trim(), true));
            else if (m.Groups["shortcut"].Success) uses.Add((m.Groups["shortcut"].Value.Trim(), true));
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var links = new List<WikiLink>();
        foreach (var (value, isLabel) in uses)
        {
            if ((isLabel ? definitions.GetValueOrDefault(value) : value) is not { } href || !Internal(href)) continue;
            var path = Normalise(href);
            if (path.Length == 0 || !seen.Add(path)) continue;
            links.Add(new(href, path, path.Length <= WikiPaths.MaxLength && WikiPaths.Valid().IsMatch(path)));
        }
        return links;
    }

    [GeneratedRegex("^[a-z][a-z0-9+.-]*:", RegexOptions.IgnoreCase)]
    private static partial Regex Scheme();
    [GeneratedRegex(@"^\.?/")]
    private static partial Regex LeadingSlash();
    [GeneratedRegex(@"/+\z")]
    private static partial Regex TrailingSlash();

    // The timeout is the one concession to this being a server rather than a browser: page Markdown is
    // up to 200,000 characters of arbitrary text, and a hostile arrangement of unclosed brackets can
    // make any scanner of this shape quadratic. A failed bundle is better than a pinned request thread.
    [GeneratedRegex("""
        (?<code>```[\s\S]*?```|`[^`\n]*`)|\[\[(?<wikipath>[^\[\]|\n]+)(?:\|[^\[\]\n]+)?\]\]|(?<image>!\[[^\]]*\]\(\s*(?:<[^>\n]*>|[^()\s]*)[^)]*\))|(?<inline>\[[^\]]*\]\(\s*(?:<(?<angle>[^>\n]*)>|(?<bare>[^()\s]*))[^)]*\))|(?<refuse>\[(?<reftext>[^\]\n]*)\]\[(?<reflabel>[^\]\n]*)\])|(?<defline>^[ ]{0,3}\[(?<deflabel>[^\]\n]+)\]:[ \t]*(?:<(?<defangle>[^>\n]*)>|(?<defbare>\S+)))|\[(?<shortcut>[^\]\n]+)\]
        """, RegexOptions.Multiline, matchTimeoutMilliseconds: 2000)]
    private static partial Regex Scanner();
}
