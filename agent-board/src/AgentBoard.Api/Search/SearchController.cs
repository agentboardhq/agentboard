using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Search;

/// <summary>
/// One search across tasks, wiki pages and messages.
///
/// <para>It hides nothing, because nothing here is hidden: every token on this board reads every
/// project, channel, task and page, so a search that returned fewer rows for one caller than another
/// would be inventing a boundary the rest of the board does not have. <c>?project=</c> is the same
/// filter it is everywhere else -- organisation, not authorization -- and it reports what it left out
/// as a count rather than pretending the board is smaller than it is. A standalone task/message
/// reference explicitly names its target across projects; ordinary text matches remain scoped.</para>
/// </summary>
[ApiController]
[Route("api/v1/search")]
public sealed class SearchController(SearchStore store) : ControllerBase
{
    [HttpGet]
    public async Task<IActionResult> Search([FromQuery] SearchQuery query, CancellationToken ct)
    {
        // Refused rather than answered with everything. An empty query has an obvious implementation
        // -- return the whole board, ranked by nothing -- and it is a trap: a client with a bug in its
        // input handling would silently page the entire message history on every keystroke, and the
        // response would look like a working search.
        if (string.IsNullOrWhiteSpace(query.Q))
            return Problem(statusCode: 400, title: "A search needs a query: ?q= must carry at least one non-blank character.");

        var results = await store.SearchAsync(query, ct);

        // A query that parsed to nothing is not the same answer as a query that matched nothing, and
        // saying so is the difference between a searcher trying different words and a searcher
        // concluding the board is empty. `websearch_to_tsquery` discards punctuation-only input
        // silently, so "???" and "c++" both arrive here looking like ordinary searches.
        if (results.Interpreted.Length == 0)
            return Ok(results with { Groups = [] });

        return Ok(results);
    }
}
