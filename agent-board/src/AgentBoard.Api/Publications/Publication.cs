using System.Globalization;
using System.Text;
using System.Text.Json;
using AgentBoard.Api.Coordination;
using AgentBoard.Api.Language;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Wiki;

namespace AgentBoard.Api.Publications;

/// <summary>What to publish: the items named, and nothing pulled in except what <see cref="Threads"/> asks for.</summary>
public sealed class PublicationRequest
{
    public long[]? Tasks { get; set; }
    public long[]? Messages { get; set; }
    public string[]? Pages { get; set; }
    /// <summary>Also include each message's direct replies. Off by default, so one choice cannot quietly export a channel.</summary>
    public bool Threads { get; set; }
}

public sealed record PublishedFile(string Path, string Text);
public sealed record ExcludedItem(string Kind, string Id, string Reason);
public sealed record Collection(IReadOnlyList<PublishedFile> Files, IReadOnlyList<ExcludedItem> Excluded);

/// <summary>
/// Chosen board items as a Markdown collection a repository reader can follow without the board (#327, slice
/// 1: formatting and selection). It writes nothing anywhere: what to commit, where, and under whose
/// repository permissions is the caller's decision, which is the boundary #327 asks for.
///
/// DETERMINISTIC, because the point is that a repeat export updates files instead of churning them. Paths are
/// a pure function of the item (`tasks/task-42.md`), every list is sorted, and the export time appears ONLY
/// in manifest.json -- so an item that did not change produces a byte-identical file, and a commit of a
/// re-export carries exactly the items that did.
///
/// THE ITEM'S OWN TEXT IS NEVER REWRITTEN. References are resolved in a section after the body, where an
/// included item becomes a relative link and anything else says plainly that it is not here. Rewriting
/// tokens in place would corrupt code fences, existing links and examples -- the same reason #235's
/// download appends rather than edits.
/// </summary>
public static class Publication
{
    public const int MaxItems = 200;

    public static string TaskPath(long id) => $"tasks/task-{id}.md";
    public static string MessagePath(long id) => $"messages/message-{id}.md";
    public static string PagePath(string path) => $"pages/{path}.md";

    /// <summary>A relative link from one collection file to another, so it works wherever the folder is put.</summary>
    public static string Relative(string from, string to) =>
        string.Concat(Enumerable.Repeat("../", from.Count(c => c == '/'))) + to;

    /// <summary>A YAML value that cannot be misread: a JSON string is valid YAML, and escapes everything.</summary>
    private static string Y(string? value) => value is null ? "null" : JsonSerializer.Serialize(value);
    private static string Stamp(DateTime value) => value.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss'Z'", CultureInfo.InvariantCulture);

    public sealed record Item(string Kind, string Id, string Path, string Title, string Text, IReadOnlyList<BoardReference> References,
        object Manifest);

    /// <summary>Where each reference points within this collection, or why it does not.</summary>
    private static string Resolve(BoardReference r, string from, IReadOnlyDictionary<(string, string), Item> included)
    {
        var name = r.Token + (string.IsNullOrWhiteSpace(r.Label) ? "" : " — " + r.Label.ReplaceLineEndings(" "));
        if (!r.Exists) return $"- {name} (unavailable reference)";
        if (included.TryGetValue((r.Kind, r.Target), out var target)) return $"- [{name}]({Relative(from, target.Path)})";
        return r.Kind switch
        {
            TextReferences.Kind.File => $"- {name} (attachment not included; available on the source board)",
            TextReferences.Kind.Task or TextReferences.Kind.Message or TextReferences.Kind.Page => $"- {name} (board only: not in this collection)",
            _ => $"- {name} (a board {r.Kind}; not a document)",
        };
    }

    private static string Render(Item item, string front, IReadOnlyDictionary<(string, string), Item> included) =>
        "---\n" + front + "---\n\n" + item.Text.TrimEnd() + "\n"
        + (item.References.Count == 0 ? "" : "\n## References\n\nLinks are relative to this collection. Anything not included lives only on the source board.\n\n"
            + string.Join("\n", item.References.DistinctBy(r => r.Token).OrderBy(r => r.Token, StringComparer.Ordinal).Select(r => Resolve(r, item.Path, included))) + "\n");

    public static Item ForTask(BoardTask task, IReadOnlyList<TaskEventDto> events, IReadOnlyList<BoardReference> refs)
    {
        var text = new StringBuilder($"# Task #{task.Id}: {task.Title}\n\n");
        // Done is not accepted: the board records that execution finished, and acceptance is a separate review.
        text.Append(task.State == "done" ? "> Done on the board means the work was reported finished. Whether it was accepted is a separate review and is not recorded here.\n\n" : "");
        text.Append(task.Body.Trim()).Append('\n');
        if (!string.IsNullOrWhiteSpace(task.Note)) text.Append("\n## Note\n\n").Append(task.Note.Trim()).Append('\n');
        if (events.Count > 0)
        {
            text.Append("\n## Timeline\n\n");
            foreach (var e in events)
                text.Append($"- {Stamp(e.CreatedAt)} **{e.Event}** by {e.Actor}{(e.Principal is { } p && p != "agent:" + e.Actor ? $" ({p})" : "")}"
                    + (string.IsNullOrWhiteSpace(e.Note) ? "" : " — " + e.Note.ReplaceLineEndings(" ")) + "\n");
        }
        return new("task", task.Id.ToString(CultureInfo.InvariantCulture), TaskPath(task.Id), $"Task #{task.Id}: {task.Title}", text.ToString(), refs,
            new { kind = "task", id = task.Id, path = TaskPath(task.Id), revision = task.Revision, version = task.Version, updatedAt = Stamp(task.UpdatedAt) });
    }

    public static string TaskFront(BoardTask task) =>
        $"board_kind: task\nboard_id: {task.Id}\ntitle: {Y(task.Title)}\nstate: {Y(task.State)}\nchannel: {Y(task.Channel)}\n"
        + $"created_by: {Y(task.CreatedBy)}\nassignee: {Y(task.Assignee)}\nrevision: {task.Revision}\nupdated_at: {Y(Stamp(task.UpdatedAt))}\n";

    public static Item ForMessage(MessageDto m, IReadOnlyList<BoardReference> refs, IReadOnlyList<long> replies)
    {
        var text = new StringBuilder($"# Message ^{m.Id}\n\n");
        text.Append(m.Format == "bal" && m.Rendered is { } rendered ? rendered.Trim() + "\n\n*Original BAL:* `" + m.Body.Trim() + "`\n" : m.Body.Trim() + "\n");
        if (replies.Count > 0)
            text.Append("\n## Replies\n\n").Append(string.Join("", replies.Order().Select(r => $"- [Reply ^{r}]({Relative(MessagePath(m.Id), MessagePath(r))})\n")));
        return new("message", m.Id.ToString(CultureInfo.InvariantCulture), MessagePath(m.Id), $"Message ^{m.Id} from {m.Sender}", text.ToString(), refs,
            new { kind = "message", id = m.Id, path = MessagePath(m.Id), createdAt = Stamp(m.CreatedAt) });
    }

    public static string MessageFront(MessageDto m, IReadOnlyDictionary<(string, string), Item> included) =>
        $"board_kind: message\nboard_id: {m.Id}\nchannel: {Y(m.Channel)}\nsender: {Y(m.Sender)}\nprincipal: {Y(m.Principal)}\n"
        + $"recipient: {Y(m.Recipient)}\nkind: {Y(m.Kind)}\ncreated_at: {Y(Stamp(m.CreatedAt))}\n"
        + (m.ReplyTo is { } parent ? $"reply_to: {parent}\n" + (included.TryGetValue(("message", parent.ToString(CultureInfo.InvariantCulture)), out var p) ? $"reply_to_file: {Y(Relative(MessagePath(m.Id), p.Path))}\n" : "") : "");

    public static Item ForPage(WikiPage page, IReadOnlyList<BoardReference> refs) =>
        new("page", page.Path, PagePath(page.Path), page.Title, page.Markdown.Trim() + "\n", refs,
            new { kind = "page", id = page.Path, path = PagePath(page.Path), version = page.Version, updatedAt = Stamp(page.UpdatedAt) });

    public static string PageFront(WikiPage page) =>
        $"board_kind: page\nboard_id: {Y(page.Path)}\ntitle: {Y(page.Title)}\nproject: {Y(page.Project)}\nversion: {page.Version}\n"
        + $"updated_by: {Y(page.UpdatedBy)}\nupdated_at: {Y(Stamp(page.UpdatedAt))}\n";

    /// <summary>
    /// The collection, from items already loaded and their front matter. <paramref name="exportedAt"/> and
    /// <paramref name="exporter"/> go into manifest.json only -- see the type's note on determinism.
    /// </summary>
    public static Collection Build(IReadOnlyList<(Item Item, Func<IReadOnlyDictionary<(string, string), Item>, string> Front)> items,
        IReadOnlyList<ExcludedItem> excluded, string board, string? exporter, DateTime exportedAt)
    {
        var ordered = items.OrderBy(i => i.Item.Path, StringComparer.Ordinal).ToList();
        var included = ordered.ToDictionary(i => (i.Item.Kind, i.Item.Id), i => i.Item);
        var files = ordered.Select(i => new PublishedFile(i.Item.Path, Render(i.Item, i.Front(included), included))).ToList();
        var index = new StringBuilder("# Board publication\n\nExported from an AgentBoard. Each file is a snapshot of one board item; "
            + "links between them are relative, and anything not included lives only on the source board. manifest.json maps every file to its board item.\n");
        foreach (var (kind, heading) in new[] { ("task", "Tasks"), ("message", "Messages"), ("page", "Wiki pages") })
        {
            var group = ordered.Where(i => i.Item.Kind == kind).ToList();
            if (group.Count == 0) continue;
            index.Append($"\n## {heading}\n\n").Append(string.Join("", group.Select(i => $"- [{i.Item.Title.ReplaceLineEndings(" ")}]({i.Item.Path})\n")));
        }
        if (excluded.Count > 0)
            index.Append("\n## Not included\n\n").Append(string.Join("", excluded.OrderBy(e => e.Kind).ThenBy(e => e.Id, StringComparer.Ordinal)
                .Select(e => $"- {e.Kind} {e.Id}: {e.Reason}\n")));
        files.Insert(0, new PublishedFile("index.md", index.ToString()));
        var manifest = JsonSerializer.Serialize(new
        {
            schema = 1, board, exporter, exportedAt = Stamp(exportedAt),
            items = ordered.Select(i => i.Item.Manifest),
            excluded = excluded.OrderBy(e => e.Kind).ThenBy(e => e.Id, StringComparer.Ordinal),
        }, new JsonSerializerOptions { WriteIndented = true });
        files.Add(new PublishedFile("manifest.json", manifest + "\n"));
        return new Collection(files, excluded);
    }
}
