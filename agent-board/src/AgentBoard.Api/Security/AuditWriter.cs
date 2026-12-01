using System.Threading.Channels;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Security;

public sealed record AuditEntry(DateTime OccurredAt, string Actor, bool IsAdmin,
    string Method, string Path, int Status, string? ClientAddress);

/// <summary>
/// Persists audit rows off the request path. A send already pays for one advisory-locked
/// transaction; making it wait for a second insert would make the audit trail a latency tax on
/// every write and a reason to want it turned off.
///
/// The queue is bounded. An unbounded one trades a slow database for unbounded memory, and dropping
/// rows silently would make the trail untrustworthy in exactly the situation where it matters, so a
/// full queue logs a warning naming the request it could not record -- the same way
/// <c>MessageService</c> reports a hub notification it could not deliver.
/// </summary>
public sealed class AuditWriter(NpgsqlDataSource db, ILogger<AuditWriter> logger) : BackgroundService
{
    /// <summary>The actor recorded for the shared workspace token. Not a legal agent id, so it cannot collide.</summary>
    public const string WorkspaceActor = "@workspace";

    // DropWrite returns success even when it discards a row, hiding overload from Enqueue's warning.
    // Wait mode with TryWrite refuses immediately when full; no request waits for the consumer.
    private readonly Channel<AuditEntry> queue = Channel.CreateBounded<AuditEntry>(
        new BoundedChannelOptions(4096) { SingleReader = true, FullMode = BoundedChannelFullMode.Wait });

    public void Enqueue(AuditEntry entry)
    {
        if (!queue.Writer.TryWrite(entry))
            logger.LogWarning("Audit queue is full or closed; {Method} {Path} by {Actor} was not recorded", entry.Method, entry.Path, entry.Actor);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Shutdown completes the queue instead of cancelling the drain: the rows written in the
        // seconds before a restart are the ones an operator is most likely to be looking for, and
        // flushing a bounded backlog of inserts is fast.
        stoppingToken.Register(() => queue.Writer.TryComplete());
        await foreach (var entry in queue.Reader.ReadAllAsync(CancellationToken.None))
        {
            try { await WriteAsync(entry); }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Audit write failed for {Method} {Path} by {Actor}", entry.Method, entry.Path, entry.Actor);
            }
        }
    }

    private async Task WriteAsync(AuditEntry entry)
    {
        await using var cmd = db.CreateCommand("""
            INSERT INTO audit_events(occurred_at, actor, is_admin, method, path, status, client_address)
            VALUES ($1,$2,$3,$4,$5,$6,$7)
            """);
        cmd.Parameters.AddWithValue(entry.OccurredAt);
        cmd.Parameters.AddWithValue(entry.Actor);
        cmd.Parameters.AddWithValue(entry.IsAdmin);
        cmd.Parameters.AddWithValue(entry.Method);
        cmd.Parameters.AddWithValue(entry.Path);
        cmd.Parameters.AddWithValue(entry.Status);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)entry.ClientAddress ?? DBNull.Value });
        await cmd.ExecuteNonQueryAsync();
    }
}
