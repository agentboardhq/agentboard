namespace AgentBoard.Api.PrivateMessaging;

/// <summary>
/// Deletes private report evidence once its retention has passed, on a timer (#530, review ^1318). Reads and
/// writes of reports already purge as they go, but that bounds only what is SERVED: on a board where nobody
/// reads reports, expired private text would stay in the database indefinitely. Hourly, so physical retention is
/// the stated period plus at most an hour while the API runs; the first sweep runs shortly after start, so a
/// host that was down catches up at once rather than an hour later. Nothing here runs while the API is stopped.
///
/// <para>A failed sweep is a warning and the next one tries again, the contract <see cref="Digests.DigestScheduler"/>
/// keeps: one database blip must not stop the loop that enforces retention.</para>
/// </summary>
public sealed class EvidenceSweeper(PrivateMessageStore store, ILogger<EvidenceSweeper> logger) : BackgroundService
{
    private static readonly TimeSpan Every = TimeSpan.FromHours(1);
    /// <summary>Long enough that migrations have run before the first sweep touches their tables.</summary>
    private static readonly TimeSpan Startup = TimeSpan.FromSeconds(10);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await Task.Delay(Startup, stoppingToken);
            while (!stoppingToken.IsCancellationRequested)
            {
                try
                {
                    var removed = await store.Execute(PrivateMessageStore.PurgeExpiredEvidence, stoppingToken);
                    if (removed > 0) logger.LogInformation("Deleted {Count} expired private report evidence row(s)", removed);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Could not delete expired private report evidence; retrying on the next sweep");
                }
                await Task.Delay(Every, stoppingToken);
            }
        }
        // Shutdown, not a fault: the host cancelled us and the delay observed it.
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
    }
}
