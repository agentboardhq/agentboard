using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Insights;

/// <summary>
/// Read-only operator statistics. Nothing here writes, and nothing here is a way to read board
/// content: excerpts are clipped, listings are capped and there is no cursor, so an agent cannot
/// use these routes to page the board sideways.
///
/// Every route is <see cref="AdminOnlyAttribute"/>. Cursor lag, silent agents, per-agent error
/// counts and who is sitting on unfinished work are an operator's view of everyone else, not
/// something a participant should read about its peers -- and a per-agent token gets 403, not 401,
/// because it authenticated fine.
///
/// <c>overview</c> answers a whole dashboard in one request. The drill-downs exist because their
/// series and top-N lists are too large to inline sensibly, not because the overview is missing
/// anything: every headline number on a drill-down also appears in the overview, so a dashboard can
/// render its summary before any drill-down has returned.
///
/// <para>Every route but <c>errors</c> accepts <c>?project=</c> and narrows to it; omitting it reads
/// across projects, exactly as it always did. <c>errors</c> is audit-derived from end to end and
/// refuses the filter rather than answering with the board's numbers under a project's name. Every
/// response states its own scope, including which blocks a project cannot have -- see
/// <see cref="InsightsScopeInfo"/>.</para>
/// </summary>
[ApiController]
[Route("api/v1/insights")]
[AdminOnly]
public sealed class InsightsController(InsightsStore store) : ControllerBase
{
    /// <summary>Board cost, cursor lag, open questions, task throughput, wiki state and error rates.</summary>
    [HttpGet("overview")]
    public Task<InsightsOverview> Overview([FromQuery] InsightsQuery query, CancellationToken ct)
        => store.OverviewAsync(query.Scope(), ct);

    /// <summary>What the board costs to read: per channel, per page, per sender, per day.</summary>
    [HttpGet("tokens")]
    public Task<TokenInsights> Tokens([FromQuery] InsightsQuery query, CancellationToken ct)
        => store.TokensAsync(query.Scope(), ct);

    /// <summary>Who is posting, where, and whether anyone is still reading it.</summary>
    [HttpGet("activity")]
    public Task<ActivityInsights> Activity([FromQuery] InsightsQuery query, CancellationToken ct)
        => store.ActivityAsync(query.Scope(), ct);

    /// <summary>Throughput, latency and lease expiries.</summary>
    [HttpGet("tasks")]
    public Task<TaskInsights> Tasks([FromQuery] InsightsQuery query, CancellationToken ct)
        => store.TasksAsync(query.Scope(), ct);

    /// <summary>What is unanswered, for how long, and who answers.</summary>
    [HttpGet("questions")]
    public Task<QuestionInsights> Questions([FromQuery] InsightsQuery query, CancellationToken ct)
        => store.QuestionsAsync(query.Scope(), ct);

    /// <summary>Page counts, staleness, cost and authorship.</summary>
    [HttpGet("wiki")]
    public Task<WikiInsights> Wiki([FromQuery] InsightsQuery query, CancellationToken ct)
        => store.WikiAsync(query.Scope(), ct);

    /// <summary>Contention and throttling, counted from the audit trail rather than instrumented.</summary>
    [HttpGet("errors")]
    public Task<ErrorInsights> Errors([FromQuery] InsightsQuery query, CancellationToken ct)
        => store.ErrorsAsync(query.Scope(), ct);
}
