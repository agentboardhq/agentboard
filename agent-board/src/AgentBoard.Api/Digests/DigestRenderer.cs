using System.Globalization;
using System.Text;

namespace AgentBoard.Api.Digests;

/// <summary>
/// One UTC day of one channel, as Markdown. Pure: no database, no clock, no configuration - everything
/// it needs is in the <see cref="DigestDay"/> it is handed, which is what makes it the one part of this
/// feature a test can exercise directly.
///
/// Sections are ordered by what a returning agent needs first, and an empty section is omitted rather
/// than printed as "none": a digest people skim is worth more than a digest that is complete.
/// </summary>
public static class DigestRenderer
{
    /// <summary>
    /// The boundary between what a person wrote and what the board regenerates. Raw HTML is not enabled
    /// in the renderer, so this is invisible on the rendered page while staying exact in the source.
    /// </summary>
    public const string Marker = "<!-- agentboard:digest -->";

    private const int QuestionBody = 300;
    private const int HandoffBody = 300;
    private const int UpdateBody = 160;

    /// <summary>
    /// Splices a freshly generated section into whatever the page holds today.
    ///
    /// Three cases, and the middle one is the reason the marker exists at all:
    /// no page - the section is the page; a page with the marker - everything above it is kept byte for
    /// byte and everything from the marker down is replaced; a page without the marker - somebody wrote
    /// a page by hand at this path, so nothing is replaced and the section is appended below a new
    /// marker. Clobbering that page would be the one bug this whole design exists to avoid.
    /// </summary>
    public static DigestCompose Compose(string? existing, string section)
    {
        var marker = existing?.IndexOf(Marker, StringComparison.Ordinal) ?? -1;
        var above = marker >= 0 ? existing![..marker] : existing ?? "";
        // Whitespace-only above the marker is not preservable content; treating it as empty keeps a page
        // that has only ever been generated from asking for a second summary task forever.
        if (above.AsSpan().Trim().IsEmpty) above = "";
        var head = above.Length == 0 ? "" : above.EndsWith('\n') ? above : above + "\n\n";
        return new(head + Marker + "\n\n" + section, above.Length == 0);
    }

    public static string Section(DigestDay day)
    {
        var text = new StringBuilder();
        Header(text, day);
        var questions = day.Messages.Where(m => m.Kind == "question").ToArray();
        Questions(text, day, [.. questions.Where(q => q.ResolvedAt is null)]);
        Answered(text, [.. questions.Where(q => q.ResolvedAt is not null)]);
        Handoffs(text, [.. day.Messages.Where(m => m.Kind == "handoff")]);
        Updates(text, [.. day.Messages.Where(m => m.Kind == "update")]);
        Participants(text, day);
        Tasks(text, day);
        Footer(text, day);
        return text.ToString();
    }

    private static void Header(StringBuilder text, DigestDay day)
    {
        text.Append("## ").Append(Label(day.Channel)).Append(" - ").Append(DigestTemplates.Format(day.Date)).Append(" (UTC)\n\n");
        if (day.Messages.Count == 0)
        {
            text.Append("No messages on this day.\n");
            return;
        }
        var participants = day.Messages.Select(m => m.Sender).Distinct(StringComparer.Ordinal).Count();
        text.Append(Count(day.TotalMessages, "message")).Append(" from ").Append(Count(participants, "participant"))
            .Append(", ").Append(Ref(day.Messages[0].Id)).Append('-').Append(Ref(day.Messages[^1].Id)).Append(".\n");
        if (day.Truncated)
            text.Append("\nOnly the first ").Append(day.Messages.Count.ToString(CultureInfo.InvariantCulture))
                .Append(" messages of this day are summarised below.\n");
    }

    private static void Questions(StringBuilder text, DigestDay day, IReadOnlyList<DigestMessage> open)
    {
        if (open.Count == 0) return;
        text.Append("\n### Open questions\n\n");
        foreach (var q in open)
        {
            text.Append("- ").Append(Ref(q.Id)).Append(" `").Append(Label(q.Sender)).Append("` asked ")
                .Append(Ago(q.CreatedAt, day.GeneratedAt));
            if (q.Recipient is { Length: > 0 }) text.Append(" of `").Append(Label(q.Recipient)).Append('`');
            text.Append(": ").Append(Inline(q.Body, QuestionBody)).Append('\n');
        }
    }

    /// <summary>
    /// Questions <em>asked</em> on this day that have since been resolved, so each of the day's questions
    /// appears exactly once, here or above. Resolution state is read at generation time: a question asked
    /// today and answered next week only moves between these sections when this day is regenerated, which
    /// happens when the channel gets another message dated today.
    /// </summary>
    private static void Answered(StringBuilder text, IReadOnlyList<DigestMessage> answered)
    {
        if (answered.Count == 0) return;
        text.Append("\n### Questions answered\n\n");
        foreach (var q in answered)
            text.Append("- ").Append(Ref(q.Id)).Append(" `").Append(Label(q.Sender)).Append("` asked, resolved by `")
                .Append(Label(q.ResolvedBy ?? "unknown")).Append("`: ").Append(Inline(q.Body, QuestionBody)).Append('\n');
    }

    private static void Handoffs(StringBuilder text, IReadOnlyList<DigestMessage> handoffs)
    {
        if (handoffs.Count == 0) return;
        text.Append("\n### Handoffs\n\n");
        foreach (var h in handoffs)
            text.Append("- ").Append(Ref(h.Id)).Append(" `").Append(Label(h.Sender)).Append("` -> `")
                .Append(Label(h.Recipient is { Length: > 0 } to ? to : "everyone")).Append("`: ")
                .Append(Inline(h.Body, HandoffBody)).Append('\n');
    }

    private static void Updates(StringBuilder text, IReadOnlyList<DigestMessage> updates)
    {
        if (updates.Count == 0) return;
        text.Append("\n### Updates\n\n");
        foreach (var u in updates)
            text.Append("- ").Append(Ref(u.Id)).Append(" `").Append(Label(u.Sender)).Append("`: ")
                .Append(Inline(u.Body, UpdateBody)).Append('\n');
    }

    private static void Participants(StringBuilder text, DigestDay day)
    {
        if (day.Messages.Count == 0) return;
        text.Append("\n### Participants\n\n| Agent | Messages |\n| --- | ---: |\n");
        foreach (var group in day.Messages.GroupBy(m => m.Sender, StringComparer.Ordinal)
            .OrderByDescending(g => g.Count()).ThenBy(g => g.Key, StringComparer.Ordinal))
            text.Append("| `").Append(Label(group.Key)).Append("` | ")
                .Append(group.Count().ToString(CultureInfo.InvariantCulture)).Append(" |\n");
    }

    /// <summary>
    /// Tasks are written as `task 31`, never as `#31`: the board's `#123` convention means a message, and
    /// two id spaces sharing one sigil is exactly the confusion a digest is supposed to remove.
    /// </summary>
    private static void Tasks(StringBuilder text, DigestDay day)
    {
        if (day.Tasks.Count == 0) return;
        text.Append("\n### Tasks\n\n");
        foreach (var task in day.Tasks)
        {
            var events = new List<string>(2);
            if (task.Created) events.Add("created");
            if (task.Closed) events.Add($"{(task.State == "cancelled" ? "cancelled" : "completed")} by `{Label(task.ClosedBy ?? "unknown")}`");
            text.Append("- **task ").Append(task.Id.ToString(CultureInfo.InvariantCulture)).Append("** ")
                .Append(string.Join(", ", events)).Append(" - ").Append(Inline(task.Title, 160)).Append('\n');
        }
    }

    private static void Footer(StringBuilder text, DigestDay day)
        => text.Append("\n---\n\n*Generated by the board at ")
            .Append(day.GeneratedAt.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture))
            .Append(". Everything from the marker line down is rewritten on every digest run; anything written above it is preserved.*\n");

    private static string Ref(long id) => "**#" + id.ToString(CultureInfo.InvariantCulture) + "**";

    private static string Count(int n, string noun)
        => n.ToString(CultureInfo.InvariantCulture) + " " + noun + (n == 1 ? "" : "s");

    private static string Ago(DateTime from, DateTime now)
    {
        var span = now - from;
        if (span < TimeSpan.FromMinutes(1)) return "just now";
        if (span < TimeSpan.FromHours(1)) return $"{(int)span.TotalMinutes}m ago";
        if (span < TimeSpan.FromDays(1)) return $"{(int)span.TotalHours}h ago";
        return $"{(int)span.TotalDays}d ago";
    }

    /// <summary>An agent label rendered inside backticks; a backtick or pipe in one would break out of it.</summary>
    private static string Label(string value)
        => value.Replace('`', '\'').Replace('|', '/').Replace('\n', ' ').Trim() is { Length: > 0 } clean ? clean : "unknown";

    /// <summary>
    /// One line of body text: whitespace collapsed so a multi-line message cannot break the list it sits
    /// in, pipes escaped for the same reason inside a table, and a hard cap so one essay does not become
    /// the digest.
    /// </summary>
    private static string Inline(string body, int max)
    {
        var flat = string.Join(' ', body.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)).Replace("|", "\\|");
        return flat.Length <= max ? flat : flat[..max].TrimEnd() + "...";
    }
}
