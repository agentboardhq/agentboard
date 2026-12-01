namespace AgentBoard.Api.Digests;

/// <summary>
/// The timer. It owns no logic beyond "which schedules are due" - a tick is indistinguishable from an
/// operator's <c>POST /digests/{id}/run</c>, because both call the same <see cref="DigestRunner"/> under
/// the same advisory lock.
///
/// One failing schedule must never take the loop down with it: a bad path template, a deleted page or a
/// database blip is a warning naming the schedule, and the sweep carries on - the same contract
/// <c>MessageService</c> applies to a hub notification it could not deliver.
/// </summary>
public sealed class DigestScheduler(DigestStore store, DigestRunner runner,
    IConfiguration configuration, ILogger<DigestScheduler> logger) : BackgroundService
{
    private static readonly TimeSpan Poll = TimeSpan.FromSeconds(60);
    /// <summary>Long enough that migrations and the first connections are settled before any wiki write.</summary>
    private static readonly TimeSpan Startup = TimeSpan.FromSeconds(10);

    /// <summary>
    /// The anti-stampede bound. A host that was down for a day comes back to every schedule overdue at
    /// once; draining a few per tick, oldest deadline first, spreads the wiki writes over minutes instead
    /// of opening all of them together, and every one of them still runs.
    /// </summary>
    private const int MaxPerTick = 4;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!configuration.GetValue("Board:Digests:Enabled", true))
        {
            logger.LogInformation("Digest scheduling is off (Board:Digests:Enabled=false); the API surface stays available.");
            return;
        }
        try
        {
            await Task.Delay(Startup, stoppingToken);
            while (!stoppingToken.IsCancellationRequested)
            {
                await SweepAsync(stoppingToken);
                await Task.Delay(Poll, stoppingToken);
            }
        }
        // Shutdown, not a fault: the host cancelled us and the delay observed it.
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
    }

    private async Task SweepAsync(CancellationToken ct)
    {
        IReadOnlyList<int> due;
        try { due = await store.DueAsync(MaxPerTick, ct); }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Could not read due digest schedules; retrying on the next tick");
            return;
        }
        foreach (var id in due)
        {
            if (ct.IsCancellationRequested) return;
            try
            {
                var result = await runner.RunAsync(id, ct);
                if (result.Ran)
                    logger.LogInformation("Digest schedule {ScheduleId} for '{Channel}': {Message} Watermark is now #{Watermark}",
                        id, result.Channel, result.Message, result.Watermark);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception ex) { logger.LogWarning(ex, "Digest schedule {ScheduleId} failed; the scheduler continues", id); }
        }
    }
}
