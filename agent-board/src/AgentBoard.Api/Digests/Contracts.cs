using System.ComponentModel.DataAnnotations;
using System.Globalization;
using System.Text.RegularExpressions;
using AgentBoard.Api.Wiki;

namespace AgentBoard.Api.Digests;

/// <summary>
/// Turns a stored <c>path_template</c> into a wiki path. Substitution happens here, in C#, and the
/// result is validated against <see cref="WikiPaths.Pattern"/> - the same constant every other wiki
/// caller uses - before it reaches the store, so a template can never widen what a path may be.
/// </summary>
public static partial class DigestTemplates
{
    public const string DateToken = "{date}";
    public const string ChannelToken = "{channel}";
    public const string DateFormat = "yyyy-MM-dd";
    public const string Default = "digests/{channel}/{date}";

    public static string Format(DateOnly date) => date.ToString(DateFormat, CultureInfo.InvariantCulture);

    public static string Expand(string template, string channel, DateOnly date)
        => template.Replace(ChannelToken, channel, StringComparison.Ordinal)
            .Replace(DateToken, Format(date), StringComparison.Ordinal);

    /// <summary>
    /// Why this can be checked once at configuration time rather than on every run: {date} always
    /// expands to exactly ten characters of the shape 0000-00-00, and the channel is fixed for the
    /// life of the schedule, so one probe date decides every date. An unrecognised token needs no
    /// special case either - braces are not in the path pattern, so it fails the same check.
    /// </summary>
    public static string? Rejection(string template, string channel)
    {
        if (!template.Contains(DateToken, StringComparison.Ordinal))
            return $"pathTemplate must contain the literal token {DateToken}, or every run would overwrite the same page.";
        var probe = Expand(template, channel, new DateOnly(2000, 1, 1));
        if (probe.Length > WikiPaths.MaxLength)
            return $"pathTemplate expands to {probe.Length} characters, past the {WikiPaths.MaxLength} character wiki path limit.";
        return WikiPath().IsMatch(probe)
            ? null
            : $"pathTemplate expands to '{probe}', which is not a valid wiki path: slash-separated lowercase segments of letters, digits and hyphens.";
    }

    [GeneratedRegex(WikiPaths.Pattern)]
    private static partial Regex WikiPath();
}

/// <param name="Watermark">Highest message id already folded into a page for this schedule.</param>
public sealed record DigestSchedule(int Id, string Channel, string PathTemplate, int EveryHours,
    DateTime NextRunAt, DateTime? LastRunAt, long Watermark, bool RequestSummary, bool Enabled,
    string CreatedBy, DateTime CreatedAt);

/// <summary>One UTC date that has messages newer than the watermark, and what is new on it.</summary>
public sealed record DigestWindowDay(DateOnly Date, int NewMessages, long MinId, long MaxId);

public sealed record DigestMessage(long Id, string Sender, string? Recipient, string Kind, string Body,
    DateTime CreatedAt, DateTime? ResolvedAt, string? ResolvedBy);

/// <param name="Created">The task was created on this UTC date.</param>
/// <param name="Closed">The task reached <c>done</c> or <c>cancelled</c> on this UTC date.</param>
public sealed record DigestTaskLine(long Id, string Title, string State, bool Created, bool Closed, string? ClosedBy);

/// <summary>
/// Everything the renderer is allowed to see: one channel, one UTC day, already fetched. Keeping this
/// a plain value is what makes <see cref="DigestRenderer"/> pure and directly testable.
/// </summary>
/// <param name="TotalMessages">Rows matching the day, which exceeds <paramref name="Messages"/> when the fetch was capped.</param>
public sealed record DigestDay(string Channel, DateOnly Date, IReadOnlyList<DigestMessage> Messages,
    int TotalMessages, IReadOnlyList<DigestTaskLine> Tasks, DateTime GeneratedAt)
{
    public bool Truncated => TotalMessages > Messages.Count;
}

/// <param name="Markdown">The page body to save.</param>
/// <param name="PreservedEmpty">Nothing but generated content is on the page, so a prose summary is still missing.</param>
public sealed record DigestCompose(string Markdown, bool PreservedEmpty);

/// <summary>What happened to one page in one run. <paramref name="Outcome"/> is one of the DigestOutcome constants.</summary>
public sealed record DigestPageWrite(string Path, DateOnly Date, string Outcome, int? Version,
    int Messages, long? TaskId, bool TaskCreated, string? Note);

public static class DigestOutcome
{
    public const string Created = "created";
    public const string Updated = "updated";
    public const string SkippedDeleted = "skipped-deleted";
    public const string SkippedRedirect = "skipped-redirect";
    public const string Conflict = "conflict";
}

/// <summary>
/// The full result of a run, returned verbatim by <c>POST /digests/{id}/run</c>. A digest that reports
/// nothing is indistinguishable from a digest that silently did nothing, which is why every field a
/// caller would otherwise have to infer from the wiki is here.
/// </summary>
/// <param name="Ran">At least one page was written.</param>
public sealed record DigestRunResult(int ScheduleId, string? Channel, bool Ran, string Message,
    long FromId, long ToId, int NewMessages, IReadOnlyList<DigestPageWrite> Pages,
    long Watermark, DateTime? NextRunAt)
{
    public static DigestRunResult Missing(int id) =>
        new(id, null, false, "No digest schedule with this id.", 0, 0, 0, [], 0, null);

    public static DigestRunResult Idle(DigestSchedule schedule, DateTime nextRunAt) =>
        new(schedule.Id, schedule.Channel, false,
            $"Nothing new in '{schedule.Channel}' since message #{schedule.Watermark}. No page was written.",
            0, 0, 0, [], schedule.Watermark, nextRunAt);
}

public sealed class CreateDigestRequest
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string Channel { get; set; } = "general";
    [Required, StringLength(WikiPaths.MaxLength, MinimumLength = 1)]
    public string PathTemplate { get; set; } = DigestTemplates.Default;
    [Range(1, 168)] public int EveryHours { get; set; } = 24;
    /// <summary>Ask an agent, through a task, for the prose summary the server cannot write.</summary>
    public bool RequestSummary { get; set; } = true;
}

/// <summary>
/// Every field is optional and only the supplied ones change. Channel and template are deliberately
/// absent: both are part of the page identity a run writes to, and the deterministic task id is
/// derived from the date and schedule id, so moving either would orphan pages and tasks silently.
/// Delete and recreate instead.
/// </summary>
public sealed class UpdateDigestRequest
{
    [Range(1, 168)] public int? EveryHours { get; set; }
    public bool? RequestSummary { get; set; }
    public bool? Enabled { get; set; }
}
