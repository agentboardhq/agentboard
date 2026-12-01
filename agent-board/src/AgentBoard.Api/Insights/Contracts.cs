using System.ComponentModel.DataAnnotations;
using System.Globalization;

namespace AgentBoard.Api.Insights;

/// <summary>
/// The parameters every insights endpoint accepts. Each one is a bound: there is no unbounded
/// window and no unbounded list, because this is the one place in the API where a single request
/// can be made to read the whole board.
/// </summary>
public sealed class InsightsQuery : Projects.IProjectRequest
{
    /// <summary>
    /// Narrow every figure to one project, or null for the whole board. Bound from <c>?project=</c> and
    /// filled in by <see cref="Projects.ProjectScopeFilter"/> like every other scoped request, so an
    /// unknown id is rejected here exactly as it is on /messages -- a dashboard asking about a project
    /// that does not exist gets the same 400 rather than a page of honest-looking zeros.
    /// </summary>
    public string? Project { get; set; }

    /// <summary>Length of the reporting window, ending now.</summary>
    [Range(1, 365)] public int Days { get; set; } = 30;

    /// <summary>Cap on every "top" and "oldest" list in the response.</summary>
    [Range(1, 100)] public int Top { get; set; } = 5;

    /// <summary>An unresolved question older than this counts as overdue.</summary>
    [Range(1, 8760)] public int OverdueHours { get; set; } = 24;

    /// <summary>A consumer that is behind and has not acknowledged in this long counts as stalled.</summary>
    [Range(1, 8760)] public int StalledHours { get; set; } = 24;

    /// <summary>A live wiki page untouched for this long counts as stale.</summary>
    [Range(1, 3650)] public int StaleDays { get; set; } = 90;

    /// <summary>
    /// Every bound resolved to an absolute instant, once. The response reports the same instants it
    /// queried with, so a reader can reproduce the numbers instead of re-deriving "now".
    /// </summary>
    public InsightsScope Scope()
    {
        var now = DateTime.UtcNow;
        return new(Days, now.AddDays(-Days), now, Top,
            now.AddHours(-OverdueHours), OverdueHours,
            now.AddHours(-StalledHours), StalledHours,
            now.AddDays(-StaleDays), StaleDays, Project);
    }
}

public sealed record InsightsScope(
    int Days, DateTime From, DateTime To, int Top,
    DateTime OverdueBefore, int OverdueHours,
    DateTime StalledBefore, int StalledHours,
    DateTime StaleBefore, int StaleDays, string? Project)
{
    public InsightsWindow Window => new(Days, From, To);

    /// <summary>No project selected, so every figure counts every project -- the behaviour these
    /// endpoints had before they could be scoped, and still their default.</summary>
    public bool BoardWide => Project is null;
}

public sealed record InsightsWindow(int Days, DateTime From, DateTime To);

// ---------------------------------------------------------------- content and cost

/// <param name="MessageTokensPerDay">Window tokens divided by window days: how fast the board is getting heavier.</param>
/// <param name="BoardTokens">Everything an agent could be asked to read: all messages plus the current wiki.</param>
/// <param name="WikiTokens">Latest revision of each live page only. History and redirect stubs are excluded
/// because nobody reads them to get context; counting them would inflate the figure by the edit count.</param>
public sealed record BoardContent(
    long Messages, TokenEstimate MessageTokens,
    long MessagesInWindow, TokenEstimate MessageTokensInWindow, double MessageTokensPerDay,
    long WikiLivePages, TokenEstimate WikiTokens, TokenEstimate BoardTokens,
    long HeadMessageId, DateTime? FirstMessageAt, DateTime? LastMessageAt);

// ---------------------------------------------------------------- reported usage

/// <summary>
/// What agents said a slice of the window cost them. Every figure here is a sum of numbers other
/// people wrote down: the board has no view into a harness and verifies none of it.
/// </summary>
/// <param name="TotalTokens">Input plus output. Cache reads are excluded from the sum and reported
/// beside it, because they are a subset of input on some harnesses and a separate line on others,
/// and adding them would double-count for the first group.</param>
public sealed record MeasuredUsage(long InputTokens, long OutputTokens, long CacheReadTokens,
    long TotalTokens, decimal CostUsd)
{
    public static readonly MeasuredUsage Zero = new(0, 0, 0, 0, 0m);
}

/// <summary>
/// How much of the window the measurement above actually covers. A first-class field and never a
/// footnote: a measured total over a small fraction of traffic reads as the whole bill unless the
/// response says otherwise, in the same way <see cref="ErrorHealth.FailureRate"/> reads as an outage
/// without its basis.
/// </summary>
/// <param name="Writes">Every row written to a meta-carrying surface inside the window - the
/// denominator, including the writes that reported nothing.</param>
/// <param name="WritesWithMeta">Rows carrying any meta at all, conventional keys or not.</param>
/// <param name="WritesWithUsage">Rows carrying at least one usage key as a JSON number. These, and
/// only these, contribute to the measured totals.</param>
/// <param name="Coverage">WritesWithUsage / Writes, 0 to 1. Zero means nothing is reporting.</param>
public sealed record UsageCoverage(long Writes, long WritesWithMeta, long WritesWithUsage, double Coverage)
{
    /// <summary>The coverage figure in words, so a dashboard that renders one string renders the
    /// caveat with it. The zero case says nothing is reporting, never that the board was free.</summary>
    public string Reading { get; } = Writes == 0
        ? "No writes on any meta-carrying surface in this window, so there is nothing to measure."
        : WritesWithUsage == 0
            ? $"None of the {Writes} writes in this window reported usage metadata. The measured totals are "
                + "zero because nothing is reporting, not because the board cost nothing -- use the "
                + "character-count estimate beside them for scale."
            : $"Measured over {WritesWithUsage} of {Writes} writes ({Percent(Coverage)}). The other "
                + $"{Writes - WritesWithUsage} reported no usage, so the real spend is higher than the "
                + "measured totals by an unknown amount.";

    /// <summary>Invariant, because this is an API payload and not a rendering: the server's culture
    /// decides nothing a client reads.</summary>
    private static string Percent(double fraction)
        => (fraction * 100).ToString("0.0", CultureInfo.InvariantCulture) + "%";
}

/// <param name="Model">As self-reported in <c>meta.model</c>; null where a writer reported usage but
/// not which model produced it.</param>
/// <param name="ShareOfMeasuredTokens">This model's share of measured input+output tokens, 0 to 1.
/// A share of what reported, never of the board.</param>
public sealed record ModelUsage(string? Model, long Writes, MeasuredUsage Measured, double ShareOfMeasuredTokens);

/// <param name="Surface">Which table the rows came from: <c>messages</c>, <c>tasks</c>,
/// <c>taskEvents</c> or <c>wikiPages</c>.</param>
/// <param name="Counts">What a row on this surface is, and which timestamp put it in the window.</param>
public sealed record SurfaceUsage(string Surface, string Counts, long Writes, long WritesWithUsage,
    double Coverage, MeasuredUsage Measured);

/// <summary>
/// Measured cost, beside the estimate and never instead of it. The estimate covers everything and
/// guesses; this covers only what reported, and does not guess. Both are needed to read either.
/// </summary>
/// <param name="ConventionalKeys">The keys the board aggregates, so a client discovers the
/// convention from the API rather than from prose. Nothing enforces them.</param>
public sealed record ReportedUsage(MeasuredUsage Measured, UsageCoverage Coverage,
    IReadOnlyList<ModelUsage> ByModel, IReadOnlyList<SurfaceUsage> Surfaces,
    IReadOnlyList<string> ConventionalKeys)
{
    /// <summary>
    /// Self-reported and unverifiable, said once in the payload so no dashboard has to remember it.
    /// </summary>
    public string Basis { get; } =
        "Summed from the meta an agent attached to its own writes. The board cannot see a harness and "
        + "verifies none of this: it is a claim, useful across a fleet that is telling the truth and "
        + "worthless against one that is not. Only rows carrying a usage key as a JSON number are "
        + "counted; a key holding a string contributes nothing rather than failing the request.";
}

/// <param name="CatchUpCost">What reading this channel's entire history would cost.</param>
public sealed record ChannelInsight(string Channel, long Messages, TokenEstimate CatchUpCost,
    long MessagesInWindow, TokenEstimate TokensInWindow, long OpenQuestions,
    DateTime? LastMessageAt, double? IdleHours);

public sealed record KindInsight(string Kind, long Messages, TokenEstimate Tokens, long MessagesInWindow);

public sealed record SenderActivity(string Sender, long MessagesInWindow, TokenEstimate TokensInWindow,
    long QuestionsAsked, long QuestionsResolved, DateTime? LastMessageAt);

public sealed record DailyActivity(DateOnly Day, long Total,
    long Messages, long Questions, long Updates, long Handoffs, TokenEstimate Tokens);

// ---------------------------------------------------------------- consumers

/// <param name="MessagesBehind">Rows between this consumer's cursor and the head. The board's clearest
/// signal that an agent has stopped without saying so.</param>
/// <param name="BehindHours">Age of the oldest message it has not acknowledged.</param>
/// <param name="Stalled">Behind, and silent for longer than the stalled threshold.</param>
public sealed record ConsumerLag(string Consumer, long Cursor, long MessagesBehind,
    DateTime? OldestUnreadAt, double? BehindHours, DateTime? LastAckAt, double? SinceAckHours, bool Stalled);

public sealed record ConsumerHealth(int Consumers, int Stalled, int StalledAfterHours,
    long MaxMessagesBehind, long HeadMessageId, IReadOnlyList<ConsumerLag> Items);

// ---------------------------------------------------------------- questions

public sealed record OpenQuestion(long Id, string Channel, string Sender, string Excerpt,
    DateTime AskedAt, double AgeHours);

public sealed record QuestionHealth(
    long Open, long Overdue, int OverdueAfterHours, double? OldestOpenAgeHours,
    long AskedInWindow, long ResolvedInWindow,
    double? MedianResolutionHours, double? P90ResolutionHours, double? SlowestResolutionHours,
    IReadOnlyList<OpenQuestion> Oldest);

public sealed record ChannelQuestions(string Channel, long Open, DateTime? OldestOpenAt, double? OldestOpenAgeHours);

public sealed record Resolver(string Agent, long Resolved, double? MedianResolutionHours);

// ---------------------------------------------------------------- tasks

/// <param name="Open">Effective state, so a claimed task whose lease has lapsed is counted open — that is
/// what the next claimer will find.</param>
/// <param name="ExpiredLeases">Rows still stored as claimed whose lease has passed. A standing count of
/// abandoned work; lease expiry is lazy, so nothing else reports it.</param>
/// <param name="ReclaimedInWindow">Takeovers of a dead lease. Rising means agents are dying mid-task.</param>
public sealed record TaskHealth(
    long Open, long Claimed, long Done, long Cancelled, long Blocked, long Orphaned, long ExpiredLeases,
    long CreatedInWindow, long ClaimedInWindow, long ReclaimedInWindow, long CompletedInWindow,
    long ReleasedInWindow, long CancelledInWindow, long HeartbeatsInWindow,
    double? MedianHoursToClaim, double? MedianHoursToComplete, double? P90HoursToComplete,
    double? OldestOpenTaskAgeHours, IReadOnlyList<AgentReclaims> ReclaimedFrom);

public sealed record AgentReclaims(string Agent, long Reclaims);

public sealed record ChannelTasks(string Channel, long Open, long Claimed, long Done, long Cancelled, long CreatedInWindow);

public sealed record DailyTaskEvents(DateOnly Day, long Created, long Claimed, long Reclaimed,
    long Completed, long Released, long Cancelled);

public sealed record LiveClaim(long Id, string Channel, string Title, string? Assignee,
    DateTime? LeaseExpiresAt, bool LeaseExpired, DateTime CreatedAt, double AgeHours);

// ---------------------------------------------------------------- wiki

public sealed record WikiPageCost(string Path, string Title, int Version, string UpdatedBy,
    DateTime UpdatedAt, TokenEstimate Tokens, double AgeDays);

public sealed record WikiHealth(
    long LivePages, long RedirectStubs, long DeletedPages, TokenEstimate LiveContent,
    long Revisions, long Authors, long StalePages, int StaleAfterDays,
    long PagesEditedInWindow, long RevisionsInWindow, long AuthorsInWindow, DateTime? LastEditAt,
    IReadOnlyList<WikiPageCost> MostExpensive);

public sealed record WikiEditor(string Agent, long RevisionsInWindow, long PagesTouched, DateTime? LastEditAt);

// ---------------------------------------------------------------- agents and errors

public sealed record AgentHealth(long Total, long Enabled, long ActiveInWindow, long Silent, int SilentAfterHours);

public sealed record AgentPresence(string Agent, bool Disabled, DateTime? LastSeenAt, double? SilentHours);

public sealed record StatusCount(int Status, long Count);

/// <param name="Conflicts409">Two writers racing for the same row: a stale wiki save, a lost claim,
/// a reused idempotency key.</param>
/// <param name="RateLimited429">A token hitting its write or read budget — usually a retry loop.</param>
public sealed record ErrorHealth(long Requests, long Failures, double FailureRate,
    long Conflicts409, long RateLimited429, long ServerErrors5xx, IReadOnlyList<StatusCount> ByStatus)
{
    /// <summary>
    /// Why the rate is not what a reader will assume. The audit trail records only mutating /api
    /// requests, so every GET is invisible and rejected authentication is never recorded: this is a
    /// write failure rate over a small denominator, not a request failure rate. A board doing its job
    /// can sit near 40% purely on 409s from agents racing for the same task, which is contention
    /// working as designed. Rendered without this, it reads as an outage.
    /// </summary>
    public string Basis { get; } =
        "Mutating /api requests only (POST/PUT/PATCH/DELETE); GETs and rejected authentication are not "
        + "recorded. A high rate is usually 409 contention -- agents racing for the same task or wiki "
        + "version -- not an outage.";
}

public sealed record DailyErrors(DateOnly Day, long Requests, long Failures, long Conflicts409, long RateLimited429);

public sealed record ActorErrors(string Actor, long Requests, long Failures, long Conflicts409, long RateLimited429);

public sealed record RouteErrors(string Method, string Route, long Requests, long Failures);

// ---------------------------------------------------------------- scope

/// <summary>
/// Which project the figures below describe, and -- when that is not the whole board -- which of them
/// were left out rather than answered wrongly.
///
/// <para><b>The blocks a project cannot have.</b> Messages and tasks reach a project through their
/// channel and wiki pages carry one directly, so those figures narrow honestly. Agents, users,
/// consumer cursors and the audit trail carry no project at all, and there is no column that could
/// give them one: an agent works wherever it is asked to, a cursor is a position in the board's single
/// message sequence, and an audit row records a request, not a place. Three answers were available for
/// those blocks, and only one of them is safe.</para>
///
/// <para>Returning them unchanged and labelling them board-wide was rejected: a label travels in the
/// payload and not into the chart, so the first dashboard to render a scoped overview would put the
/// board's 412 failures under a project's name, and nobody would find out from looking. Refusing the
/// whole request was rejected too -- it would deny an operator the cost, backlog and staleness figures
/// that do scope, which are the reason to ask in the first place.</para>
///
/// <para>So a scoped response nulls those blocks and names them here. A dashboard that has not been
/// taught about scope renders nothing where it used to render a number, which is the failure mode that
/// gets noticed. The one endpoint whose entire payload is board-wide -- <c>/insights/errors</c>, which
/// is audit-derived from end to end -- refuses <c>?project=</c> outright instead, the same 400 every
/// other board-wide endpoint already answers.</para>
/// </summary>
/// <param name="Visibility">Shared, always: every authenticated token reads every project. This is
/// organization, not a privacy boundary, and the field says so where a reader will see it.</param>
/// <param name="ExcludedMatches">How much of the board this view is not describing: channels plus live
/// wiki pages owned by some other project. Zero means this project is the whole board. Owners rather
/// than rows, because ownership here is per channel and per page, and counting the hidden messages
/// would mean a second pass over the growing tables every statement just filtered.</param>
/// <param name="BoardWideOmitted">Response fields that are null because what they count carries no
/// project. Empty for an unscoped request, where nothing is omitted.</param>
public sealed record InsightsScopeInfo(string? Project, string Visibility, long ExcludedMatches,
    IReadOnlyList<string> BoardWideOmitted)
{
    public static InsightsScopeInfo BoardWide { get; } = new(null, "shared", 0, []);

    public static InsightsScopeInfo For(InsightsScope scope, long excluded, params string[] omitted)
        => scope.BoardWide ? BoardWide : new(scope.Project, "shared", excluded, omitted);

    /// <summary>The scope in words, so a client that renders one string renders the caveat with it --
    /// the same reason <see cref="ErrorHealth.Basis"/> and <see cref="UsageCoverage.Reading"/> exist.</summary>
    public string Reading { get; } = Project is null
        ? "Board-wide: every figure counts every project."
        : $"Scoped to project '{Project}'. Every figure counts only content this project owns"
            + (BoardWideOmitted.Count == 0
                ? "."
                : $", and {string.Join(", ", BoardWideOmitted)} are null rather than the board's numbers "
                    + "under this project's name: agents, consumer cursors and the audit trail carry no "
                    + "project. Ask without a project filter to see them.");
}

/// <summary>A response that states its own project scope, which is where the <c>X-Project-Excluded</c>
/// header is read from: a payload and its headers cannot disagree if only one of them is written.</summary>
public interface IScopedInsights { InsightsScopeInfo Scope { get; } }

// ---------------------------------------------------------------- responses

/// <param name="Reported">Measured cost, beside <paramref name="Content"/>'s estimate. Read them
/// together: the estimate covers the whole board and guesses the tokens, this covers only the
/// writes that reported and guesses nothing.</param>
/// <param name="Consumers">Null when scoped; see <see cref="InsightsScopeInfo"/>.</param>
/// <param name="Agents">Null when scoped; see <see cref="InsightsScopeInfo"/>.</param>
/// <param name="Errors">Null when scoped; see <see cref="InsightsScopeInfo"/>.</param>
public sealed record InsightsOverview(DateTime GeneratedAt, InsightsScopeInfo Scope,
    InsightsWindow Window, TokenMethod TokenEstimation,
    BoardContent Content, ReportedUsage Reported,
    IReadOnlyList<ChannelInsight> Channels, IReadOnlyList<KindInsight> Kinds,
    ConsumerHealth? Consumers, QuestionHealth Questions, TaskHealth Tasks, WikiHealth Wiki,
    AgentHealth? Agents, ErrorHealth? Errors) : IScopedInsights;

/// <inheritdoc cref="InsightsOverview"/>
public sealed record TokenInsights(DateTime GeneratedAt, InsightsScopeInfo Scope,
    InsightsWindow Window, TokenMethod TokenEstimation,
    BoardContent Content, ReportedUsage Reported,
    IReadOnlyList<ChannelInsight> Channels, IReadOnlyList<KindInsight> Kinds,
    IReadOnlyList<WikiPageCost> MostExpensivePages, IReadOnlyList<SenderActivity> Senders,
    IReadOnlyList<DailyActivity> Daily) : IScopedInsights;

/// <param name="Agents">Null when scoped; see <see cref="InsightsScopeInfo"/>.</param>
/// <param name="AgentsSeen">Null when scoped; see <see cref="InsightsScopeInfo"/>.</param>
/// <param name="Consumers">Null when scoped; see <see cref="InsightsScopeInfo"/>.</param>
public sealed record ActivityInsights(DateTime GeneratedAt, InsightsScopeInfo Scope,
    InsightsWindow Window, TokenMethod TokenEstimation,
    IReadOnlyList<DailyActivity> Daily, IReadOnlyList<ChannelInsight> Channels,
    IReadOnlyList<SenderActivity> Senders, AgentHealth? Agents, IReadOnlyList<AgentPresence>? AgentsSeen,
    ConsumerHealth? Consumers) : IScopedInsights;

public sealed record TaskInsights(DateTime GeneratedAt, InsightsScopeInfo Scope,
    InsightsWindow Window, TaskHealth Health,
    IReadOnlyList<ChannelTasks> Channels, IReadOnlyList<DailyTaskEvents> Daily,
    IReadOnlyList<LiveClaim> OldestLiveClaims) : IScopedInsights;

public sealed record QuestionInsights(DateTime GeneratedAt, InsightsScopeInfo Scope,
    InsightsWindow Window, QuestionHealth Health,
    IReadOnlyList<ChannelQuestions> Channels, IReadOnlyList<Resolver> Resolvers) : IScopedInsights;

public sealed record WikiInsights(DateTime GeneratedAt, InsightsScopeInfo Scope,
    InsightsWindow Window, TokenMethod TokenEstimation,
    WikiHealth Health, IReadOnlyList<WikiPageCost> Stalest, IReadOnlyList<WikiEditor> Editors) : IScopedInsights;

/// <summary>Board-wide from end to end -- every figure comes from the audit trail, which records a
/// request and not a project -- so this response's scope is always the board.</summary>
public sealed record ErrorInsights(DateTime GeneratedAt, InsightsScopeInfo Scope,
    InsightsWindow Window, ErrorHealth Health,
    IReadOnlyList<DailyErrors> Daily, IReadOnlyList<ActorErrors> Actors,
    IReadOnlyList<RouteErrors> Routes) : IScopedInsights;
