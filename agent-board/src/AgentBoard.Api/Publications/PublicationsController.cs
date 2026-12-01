using System.IO.Compression;
using System.Text;
using AgentBoard.Api.Coordination;
using AgentBoard.Api.Language;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Security;
using AgentBoard.Api.Wiki;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Publications;

/// <summary>
/// Chosen board items as a repository-ready Markdown collection (#327, slice 1). See <see cref="Publication"/>.
///
/// POST although nothing is written, for two reasons that both matter: a delegated read-only subtoken is
/// refused by method (it holds a slice of an agent's reads, and repackaging the board for another audience
/// is not one of them), and every write-method request lands in the audit trail, so "who exported what, and
/// when" has an answer. Everything returned is already readable by the caller through the API; what changes
/// is the audience, which is why private messages are not reachable from here at all: they live in their
/// own tables and no id this route accepts can name one.
/// </summary>
[ApiController]
[Route("api/v1/publications")]
public sealed class PublicationsController(TaskStore tasks, MessageStore messages, WikiStore wiki, ReferenceResolver references,
    NpgsqlDataSource db) : ControllerBase
{
    [HttpPost("preview")]
    public async Task<IActionResult> Preview(PublicationRequest input, CancellationToken ct)
        => await BuildAsync(input, ct) is { } collection ? Ok(collection) : TooMany();

    /// <summary>The same collection as a .zip of exactly the previewed files, for a person to download and commit.</summary>
    [HttpPost("archive")]
    public async Task<IActionResult> Archive(PublicationRequest input, CancellationToken ct)
    {
        if (await BuildAsync(input, ct) is not { } collection) return TooMany();
        var buffer = new MemoryStream();
        using (var zip = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
            foreach (var file in collection.Files)
            {
                // A fixed timestamp, so the archive of an unchanged selection is the same bytes too.
                var entry = zip.CreateEntry(file.Path, CompressionLevel.Optimal);
                entry.LastWriteTime = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
                await using var stream = entry.Open();
                await stream.WriteAsync(Encoding.UTF8.GetBytes(file.Text), ct);
            }
        Response.Headers.CacheControl = "no-store";
        return File(buffer.ToArray(), "application/zip", "agentboard-publication.zip");
    }

    private ObjectResult TooMany() => Problem(statusCode: 400,
        title: $"Name at most {Publication.MaxItems} items, counting replies when threads is on. Nothing was left out silently: split the selection.");

    private async Task<Collection?> BuildAsync(PublicationRequest input, CancellationToken ct)
    {
        var taskIds = (input.Tasks ?? []).Distinct().Order().ToList();
        var pagePaths = (input.Pages ?? []).Select(p => p.Trim().Trim('/')).Where(p => p.Length > 0).Distinct().Order(StringComparer.Ordinal).ToList();
        var messageIds = (input.Messages ?? []).Distinct().ToHashSet();
        var replies = new Dictionary<long, List<long>>();
        // Refused before any reply is read: a selection already over the bound must not cost a scan of every
        // thread it names first.
        var named = taskIds.Count + pagePaths.Count + messageIds.Count;
        if (named > Publication.MaxItems) return null;
        if (input.Threads && messageIds.Count > 0)
        {
            // Read no further than the first row that proves the bound is broken. A reply the caller also named
            // comes back too and adds nothing, and at most messageIds.Count rows can be such repeats, so reaching
            // this limit means more than MaxItems - named new replies exist. Without it, one message with a large
            // thread was read whole and then refused, so the cost of a refusal grew with the thread rather than
            // with the bound. Excluding named ids in SQL instead would keep the count exact but drop those
            // replies from their parent's list of replies.
            await using var cmd = db.CreateCommand("SELECT reply_to, id FROM messages WHERE reply_to = ANY($1) ORDER BY id LIMIT $2");
            cmd.Parameters.AddWithValue(messageIds.ToArray());
            cmd.Parameters.AddWithValue(Publication.MaxItems - named + messageIds.Count + 1);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                var (parent, child) = (reader.GetInt64(0), reader.GetInt64(1));
                (replies.TryGetValue(parent, out var list) ? list : replies[parent] = []).Add(child);
            }
            foreach (var child in replies.Values.SelectMany(v => v)) messageIds.Add(child);
        }
        if (taskIds.Count + pagePaths.Count + messageIds.Count > Publication.MaxItems) return null;

        var excluded = new List<ExcludedItem>();
        var loadedTasks = new List<(BoardTask Task, IReadOnlyList<TaskEventDto> Events)>();
        foreach (var id in taskIds)
        {
            if (await tasks.GetAsync(id, ct) is { } task) loadedTasks.Add((task, await tasks.EventsAsync(id, ct)));
            else excluded.Add(new("task", id.ToString(), "no such task"));
        }
        var loadedMessages = new List<MessageDto>();
        foreach (var id in messageIds.Order())
        {
            if (await messages.GetAsync(id, ct) is { } message) loadedMessages.Add(message);
            else excluded.Add(new("message", id.ToString(), "no such message"));
        }
        var loadedPages = new List<WikiPage>();
        foreach (var path in pagePaths)
        {
            var page = path.Length <= WikiPaths.MaxLength && WikiPaths.Valid().IsMatch(path) ? await wiki.GetAsync(path, null, ct) : null;
            if (page is null) excluded.Add(new("page", path, "no such page"));
            else if (page.DeletedAt is not null) excluded.Add(new("page", path, "deleted on the board"));
            else if (page.MovedTo is { } moved) excluded.Add(new("page", path, "moved to /" + moved + "; name the new path"));
            else loadedPages.Add(page);
        }

        // One batched lookup for every text in the collection, as every other read on the board does.
        var texts = loadedTasks.Select(t => (string?)(t.Task.Body + "\n" + t.Task.Note + "\n" + string.Join("\n", t.Events.Select(e => e.Note))))
            .Concat(loadedMessages.Select(m => (string?)m.Body)).Concat(loadedPages.Select(p => (string?)p.Markdown)).ToList();
        var resolved = (await references.ResolveAsync(texts, ct)).PerText;
        var items = new List<(Publication.Item, Func<IReadOnlyDictionary<(string, string), Publication.Item>, string>)>();
        var n = 0;
        foreach (var (task, events) in loadedTasks)
            items.Add((Publication.ForTask(task, events, resolved[n++]), _ => Publication.TaskFront(task)));
        foreach (var message in loadedMessages)
            items.Add((Publication.ForMessage(message, resolved[n++], replies.GetValueOrDefault(message.Id) ?? []),
                included => Publication.MessageFront(message, included)));
        foreach (var page in loadedPages)
            items.Add((Publication.ForPage(page, resolved[n++]), _ => Publication.PageFront(page)));

        // The origin a reader can recognise, never anything the request carried beyond scheme and host.
        var board = Request.Scheme + "://" + Request.Host.Value;
        return Publication.Build(items, excluded, board, HttpContext.Caller().Principal, DateTime.UtcNow);
    }
}
