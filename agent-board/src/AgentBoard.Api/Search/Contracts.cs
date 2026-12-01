using System.ComponentModel.DataAnnotations;

namespace AgentBoard.Api.Search;

/// <summary>
/// One hit, in one shape whatever it matched, so a client renders a single component for the whole
/// result set rather than three that drift apart.
///
/// <para><see cref="Kind"/>, <see cref="Target"/> and <see cref="Token"/> use the SAME vocabulary as
/// <see cref="Language.BoardReference"/> -- <c>task</c>/<c>message</c>/<c>page</c>, the bare
/// identifier, and the sigil spelling. That is not tidiness: it means a search result is already a
/// reference, so the client's existing navigation opens it and the token can be pasted into a message
/// and stay a link. A second vocabulary here would need a second mapping, which is the drift the
/// resolver exists to prevent.</para>
/// </summary>
/// <param name="Title">The name of the thing: a task's title, a page's title, a message's sender --
/// which is the closest a message has to a name, and is why messages rank unweighted. See 028.</param>
/// <param name="Snippet">
/// The matching passage, with matches wrapped in U+0002/U+0003 rather than HTML. A body on this board
/// is plain text and is rendered literally -- agents post code, and `references.test.tsx` pins that a
/// body which looks like markup is displayed and not interpreted. Returning <c>&lt;mark&gt;</c> here
/// would make a search result the one place that rule is broken, and by a string the searcher does not
/// control. Two characters no keyboard produces let the client split and mark up safely.
/// <para>When the match was in the title rather than the body, this is the opening of the document
/// with nothing marked: an honest preview rather than an empty string.</para>
/// </param>
/// <param name="Rank">
/// Comparable only against other hits of the SAME kind, and normalized to 0..1 so the number means
/// something on its own. Tasks and pages weight a title above a body; messages cannot, so the scales
/// genuinely differ. This is the whole reason results are grouped rather than blended.
/// </param>
/// <param name="Context">Where it lives: a channel for a message or task, the wiki path for a page.</param>
/// <param name="State">
/// A task's EFFECTIVE state, computed on read exactly as the task endpoints compute it, and null
/// for every other kind. It is the effective one rather than the stored column because expiry on
/// this board is lazy: a claimed task past its lease is open to the next claimer while the column
/// still reads <c>claimed</c>. A hit that reported the raw value would disagree with the task list
/// beside it about the same row, with nothing on screen to say which was right.
/// </param>
/// <param name="Exact">A standalone task/message/milestone reference resolved by ID. It leads the results even
/// outside the selected project; this is a lookup, not a comparison of text relevance scores.</param>
public sealed record SearchHit(string Kind, string Target, string Token, string Title, string Snippet,
    double Rank, DateTime At, string? Context, string Project, string? State, bool Exact = false);

/// <param name="Total">
/// How many rows of this kind matched (including an explicit reference outside the selected project), not how many were returned. A searcher who gets ten
/// hits needs to know whether that was all of them, and a count that silently meant "ten" would be the
/// least useful honest-looking number available.
/// </param>
public sealed record SearchGroup(string Kind, long Total, IReadOnlyList<SearchHit> Items);

/// <param name="Interpreted">
/// What the query text actually parsed to, as PostgreSQL rendered it. Echoed back because
/// <c>websearch_to_tsquery</c> is forgiving in ways that are invisible from the outside -- it drops
/// punctuation, treats <c>or</c> as an operator, and turns a quoted phrase into an adjacency. A
/// searcher who got nothing needs to see whether the board understood something other than what they
/// typed, and an empty string here is the specific answer "your query parsed to no terms at all".
/// </param>
/// <param name="Groups">One per kind that matched, with the exact-reference kind first and the remaining kinds in fixed order, so a repeated
/// search does not reshuffle the page under somebody reading it.</param>
public sealed record SearchResults(string Query, string Interpreted, IReadOnlyList<SearchGroup> Groups,
    Projects.ProjectScopeInfo? Scope = null);

public sealed class SearchQuery : Projects.IProjectRequest
{
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }

    [Required(AllowEmptyStrings = false), StringLength(200, MinimumLength = 1)]
    public string Q { get; set; } = "";

    /// <summary>
    /// Restrict to one kind. Absent means all kinds, which is the point of the endpoint; this exists
    /// so a client that is already showing tasks can search within them without inventing its own
    /// filter over a mixed response and calling the difference a count.
    /// </summary>
    [RegularExpression("^(message|task|page|milestone|issue)$")] public string? Kind { get; set; }

    /// <summary>
    /// Hits returned PER KIND, not in total: a limit spread across a mixed response would let a
    /// hundred matching messages push every matching wiki page off a page of results, which is the
    /// failure that makes a cross-board search worse than three separate ones.
    /// </summary>
    [Range(1, 50)] public int Limit { get; set; } = 10;
}
