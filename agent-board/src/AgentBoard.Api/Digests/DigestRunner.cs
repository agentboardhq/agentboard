using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using AgentBoard.Api.Coordination;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Wiki;
using Microsoft.AspNetCore.SignalR;
using Npgsql;

namespace AgentBoard.Api.Digests;

/// <summary>
/// One digest run, whether the timer asked for it or an operator did.
///
/// The rule the whole feature turns on: a page covers one UTC day, and a run regenerates every day that
/// has a message newer than the watermark <em>in full</em>, from all of that day's messages rather than
/// from the new ones. Regenerating the whole day is what makes a re-run idempotent, and iterating the
/// dates the window query returns is what makes midnight need no special case.
/// </summary>
public sealed class DigestRunner(NpgsqlDataSource db, WikiStore wiki, TaskStore tasks,
    AgentBoard.Api.Security.HubAccess hub, ILogger<DigestRunner> logger)
{
    /// <summary>The author recorded for a generated page and for the summary task. A timer run has no caller identity.</summary>
    public const string Author = "digest";

    /// <summary>
    /// Runs one schedule. <paramref name="caller"/> is null for the trusted timer, and is the requesting
    /// session for a manual run.
    ///
    /// <para>WHAT A MANUAL RUN GUARANTEES (#531, #562). A run is not one transaction: each page is saved, and
    /// each summary task filed, by its own store in its own transaction, while this one only holds the run lock
    /// and advances the watermark. So a manual run's authority is checked where each effect commits -- inside
    /// every page save and task create, after their writes and immediately before their commit -- and once
    /// more here before the watermark moves. Every effect that commits was therefore made by an administrator
    /// who was live at that commit; nothing is broadcast for a write that was refused. What it does NOT
    /// promise is all-or-nothing: if the session stops being an administrator's part-way, pages already
    /// committed stay (each was authorized when it committed), the remaining ones are not written, the
    /// watermark is not advanced, and the caller gets 403. The next authorized or timer run regenerates
    /// those days in full, which a digest does anyway.</para>
    ///
    /// <para>Making it all-or-nothing instead would mean the wiki and task stores accepting this transaction,
    /// and holding the caller's account lock across their waits would invert the order account changes take.
    /// Neither is done: each check takes the account and session locks only inside the short transaction it
    /// guards.</para>
    /// </summary>
    public async Task<DigestRunResult> RunAsync(int scheduleId, CancellationToken ct,
        AgentBoard.Api.Security.BoardCaller? caller = null)
    {
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? authority = caller is null ? null
            : async (c, t, token) =>
            {
                if (!await AgentBoard.Api.Security.LiveAuthority.AdminAsync(c, t, caller, token))
                    throw new AgentBoard.Api.Security.AdminIdentityRefused();
            };
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // Held for the whole run, so the 60s timer and a manual POST /run cannot render the same day twice
        // and race each other into a wiki version conflict. The wiki writes below run on their own pooled
        // connections; only this transaction holds the lock.
        var schedule = await DigestStore.LockAndLoadAsync(connection, transaction, scheduleId, ct);
        if (schedule is null) return DigestRunResult.Missing(scheduleId);

        var window = await DigestStore.WindowAsync(connection, transaction, schedule.Channel, schedule.Watermark, ct);
        if (window.Count == 0)
        {
            // Nothing new: no page is written, because an empty digest page is noise - but the schedule
            // still moves on, or a quiet channel would make every tick re-ask the same question.
            var idle = await DigestStore.CompleteRunAsync(connection, transaction, scheduleId, null, ct);
            // Deleted while this run held only the run lock: there is no schedule left to report on.
            if (idle is not { } idleNext) return DigestRunResult.Missing(scheduleId);
            if (authority is not null) await authority(connection, transaction, ct);
            await transaction.CommitAsync(ct);
            return DigestRunResult.Idle(schedule, idleNext);
        }

        var generatedAt = DateTime.UtcNow;
        var pages = new List<DigestPageWrite>(window.Count);
        foreach (var day in window)
        {
            var path = DigestTemplates.Expand(schedule.PathTemplate, schedule.Channel, day.Date);
            // Defence in depth: the template was validated when the schedule was created, so this can only
            // fire if the row was edited outside the API. Never let an unchecked string reach the wiki.
            if (DigestTemplates.Rejection(schedule.PathTemplate, schedule.Channel) is { } rejection)
            {
                logger.LogWarning("Digest schedule {ScheduleId} has an unusable path template: {Rejection}", scheduleId, rejection);
                pages.Add(new(path, day.Date, DigestOutcome.Conflict, null, 0, null, false, rejection));
                continue;
            }
            var content = await DigestStore.DayAsync(connection, transaction, schedule.Channel, day.Date, generatedAt, ct);
            pages.Add(await WriteAsync(schedule, content, path, authority, ct));
        }

        var watermark = window.Max(d => d.MaxId);
        var nextRunAt = await DigestStore.CompleteRunAsync(connection, transaction, scheduleId, watermark, ct);
        // Last, after the schedule row the watermark update waited on: a session revoked during the page
        // writes cannot advance the watermark past days it was refused for.
        if (authority is not null) await authority(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        var newMessages = window.Sum(d => d.NewMessages);
        var written = pages.Count(p => p.Outcome is DigestOutcome.Created or DigestOutcome.Updated);
        // A schedule deleted during the run used to make this a 500 after its pages were already committed.
        // The pages stand -- they were written while the schedule existed -- and the result says the schedule
        // is gone rather than reporting a next run that will never happen.
        var deleted = nextRunAt is null ? " The schedule was deleted during this run and will not run again." : "";
        return new(scheduleId, schedule.Channel, written > 0,
            $"{newMessages} new message(s) over {window.Count} UTC day(s); {written} of {pages.Count} page(s) written.{deleted}",
            window.Min(d => d.MinId), watermark, newMessages, pages, watermark, nextRunAt);
    }

    /// <summary>
    /// Renders and saves one day's page, then asks for the prose layer if it is still missing.
    ///
    /// On a 409 the page is re-read and re-rendered exactly once. Blind retries here would eventually
    /// overwrite the concurrent edit that caused the conflict, and an agent's prose is precisely what the
    /// marker exists to protect, so a second conflict is a logged warning and nothing else.
    /// </summary>
    private async Task<DigestPageWrite> WriteAsync(DigestSchedule schedule, DigestDay day, string path,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? authority, CancellationToken ct)
    {
        await using var projectLookup = db.CreateCommand("SELECT project_id FROM channels WHERE name=$1");
        projectLookup.Parameters.AddWithValue(schedule.Channel);
        var project = (string)(await projectLookup.ExecuteScalarAsync(ct))!;
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var existing = await wiki.GetAsync(path, null, ct);
            if (existing is not null && existing.Project != project)
                return new(path, day.Date, DigestOutcome.Conflict, existing.Version, day.TotalMessages, null, false,
                    "The digest target belongs to another project. Choose a target in the channel project.");
            // A deleted page and a redirect stub are both deliberate states somebody put this path in.
            // Saving over either would resurrect a page nobody wants or silently break a redirect chain,
            // and neither is worth a digest, so the run reports the skip instead of forcing the write.
            if (existing is { DeletedAt: not null })
                return new(path, day.Date, DigestOutcome.SkippedDeleted, existing.Version, day.TotalMessages, null, false,
                    $"The page was deleted by {existing.DeletedBy}. Restore it to resume this digest.");
            if (existing is { MovedTo: { } movedTo })
                return new(path, day.Date, DigestOutcome.SkippedRedirect, existing.Version, day.TotalMessages, null, false,
                    $"The page is a redirect stub pointing at {movedTo}. Point the schedule elsewhere or move the target back.");

            var composed = DigestRenderer.Compose(existing?.Markdown, DigestRenderer.Section(day));
            var write = await wiki.SaveAsync(new SavePageRequest
            {
                Path = path,
                Project = project,
                // An existing title is somebody's choice; only a page this run creates gets the generated one.
                Title = existing?.Title ?? $"{schedule.Channel} digest {DigestTemplates.Format(day.Date)}",
                Markdown = composed.Markdown,
                ExpectedVersion = existing?.Version ?? 0,
            }, Author, ct, authority);

            if (write.Page is not { } page)
            {
                if (attempt == 0) continue;
                logger.LogWarning("Digest schedule {ScheduleId} lost two races for {Path}: {Reason}", schedule.Id, path, write.Title);
                return new(path, day.Date, DigestOutcome.Conflict, null, day.TotalMessages, null, false, write.Title);
            }

            await NotifyAsync(page);
            var (taskId, created) = schedule.RequestSummary && composed.PreservedEmpty
                ? await RequestSummaryAsync(schedule, day, path, authority, ct)
                : (null, false);
            return new(path, day.Date, existing is null ? DigestOutcome.Created : DigestOutcome.Updated,
                page.Version, day.TotalMessages, taskId, created, null);
        }
        throw new UnreachableException();
    }

    /// <summary>
    /// Layer two, and the honest edge of it: the board cannot summarise anything, so it files a task and
    /// waits for an agent to show up. Nothing here starts a turn, and nothing pretends to.
    /// </summary>
    private async Task<(long? TaskId, bool Created)> RequestSummaryAsync(DigestSchedule schedule, DigestDay day,
        string path, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? authority, CancellationToken ct)
    {
        try
        {
            // The body must be byte-identical across runs: TaskStore treats the same clientTaskId with
            // different content as a 409, so no count, timestamp or id may appear in it -- and the
            // literal is normalised to LF because .gitattributes checks it out CRLF on Windows and LF
            // in the Linux image. Without that, a date whose summary was first requested by one build
            // is never requested again by the other: the create 409s, the warning is swallowed, and the
            // run reports success with a null task id.
            var (task, created) = await tasks.CreateAsync(new CreateTaskRequest
            {
                Channel = schedule.Channel,
                Title = $"Summarise {schedule.Channel} for {DigestTemplates.Format(day.Date)}",
                Body = $"""
                    The board generated a digest for channel `{schedule.Channel}` covering the UTC day {DigestTemplates.Format(day.Date)}.

                    Wiki page: `{path}`
                    Marker line: `{DigestRenderer.Marker}`

                    Write a short prose summary **above** the marker line and save the page. Everything from the
                    marker down is regenerated by the board on every digest run and will be overwritten; nothing
                    above the marker is ever touched. Use the generated section below the marker for the facts:
                    open questions, handoffs, tasks and who took part.

                    Complete this task once the summary is saved.
                    """.ReplaceLineEndings("\n"),
                CreatedBy = Author,
                ClientTaskId = SummaryTaskId(schedule.Id, day.Date),
                // No team: a digest summary is open to whoever picks it up. Scoping it to a team would
                // mean the board deciding who owns a channel's context, which is the operator's call.
            }, Author, assignee: null, assigneeTeam: null, ct, beforeCommit: authority);
            return (task.Id, created);
        }
        // The page is already written and committed; failing the whole run because the prose request could
        // not be filed would throw away the part that worked. A refused authority is NOT caught here: it
        // stops the run, like a refused page save does.
        catch (Exception ex) when (ex is CoordinationConflictException or PostgresException)
        {
            logger.LogWarning(ex, "Digest schedule {ScheduleId} could not request a summary for {Path}", schedule.Id, path);
            return (null, false);
        }
    }

    /// <summary>
    /// A stable idempotency key for the summary task, so four runs a day file one task rather than four.
    /// This is UUIDv5 in spirit but not in letter: RFC 4122 name-based UUIDs use SHA-1 over a namespace
    /// UUID, and this codebase has no helper for that, so it is the first 16 bytes of SHA-256 over a
    /// fixed namespace string plus the schedule id and date, with the version and variant bits stamped
    /// to keep the value a well-formed UUID. What matters is that it is a pure function of (schedule,
    /// date), which is exactly the uniqueness the tasks table already enforces on (created_by, client_task_id).
    /// </summary>
    public static Guid SummaryTaskId(int scheduleId, DateOnly date)
    {
        var name = string.Create(CultureInfo.InvariantCulture, $"agentboard:digest-summary:{scheduleId}:{DigestTemplates.Format(date)}");
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(name))[..16];
        bytes[6] = (byte)((bytes[6] & 0x0F) | 0x50);
        bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
        // Big-endian, so those two bytes land where a reader of the textual UUID expects the version and
        // variant nibbles rather than wherever the platform's byte order happens to put them.
        return new Guid(bytes, bigEndian: true);
    }

    // Same contract as WikiController: SignalR is a hint over an already committed write, so a failed
    // broadcast is logged and the run still succeeded.
    private async Task NotifyAsync(WikiPage page)
    {
        try
        {
            await hub.SendAsync("wikiChanged",
                new { page.Path, page.Version, action = "save" }, CancellationToken.None);
        }
        catch (Exception ex) { logger.LogWarning(ex, "Digest notification failed for {Path}", page.Path); }
    }
}
