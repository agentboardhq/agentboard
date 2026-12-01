using System.Text.Json;
using Npgsql;

namespace AgentBoard.Api.Coordination;

public sealed record WorkerTaskTokens(long? InputTokens, long? OutputTokens);
public sealed record WorkerTaskAllowanceWindow(string LimitId, int WindowDurationMins,
    DateTimeOffset? ResetsAt, double PercentagePoints);
public sealed record WorkerTaskAllowance(string Status, DateTimeOffset? BeforeAt,
    DateTimeOffset? AfterAt, WorkerTaskAllowanceWindow[] Windows);
public sealed record WorkerTaskUsage(int SchemaVersion, string Attempt, int Turns, int ReportingTurns,
    WorkerTaskTokens AttemptTokens, WorkerTaskTokens TotalTokens, WorkerTaskAllowance Allowance);
public sealed record WorkerTaskUsageReport(long MessageId, string Sender, DateTime CreatedAt, WorkerTaskUsage Usage);

public sealed partial class TaskStore
{
    public async Task<IReadOnlyList<WorkerTaskUsageReport>> WorkerUsageAsync(long task, CancellationToken ct)
    {
        // Reports remain ordinary messages with their original actor and idempotency key.
        // Read the latest cumulative snapshot per sender instead of summing continuation totals.
        await using var command = db.CreateCommand("""
            SELECT DISTINCT ON (m.sender) m.id,m.sender,m.created_at,m.meta->'workerTaskUsage'
            FROM messages m JOIN tasks t ON t.id=$1 AND t.channel=m.channel
            WHERE m.meta->>'taskId'=$1::text AND m.meta->'workerTaskUsage'->>'schemaVersion'='1'
              AND m.principal='agent:' || m.sender
            ORDER BY m.sender,m.id DESC LIMIT 21
            """);
        command.Parameters.AddWithValue(task);
        await using var reader = await command.ExecuteReaderAsync(ct);
        var result = new List<WorkerTaskUsageReport>();
        while (await reader.ReadAsync(ct))
        {
            try
            {
                // Deserialize to an allowlist; arbitrary message metadata is not a usage contract.
                var usage = JsonSerializer.Deserialize<WorkerTaskUsage>(reader.GetString(3),
                    new JsonSerializerOptions(JsonSerializerDefaults.Web));
                if (usage is null || usage.SchemaVersion != 1 || !Guid.TryParse(usage.Attempt, out _)
                    || usage.Turns < 0 || usage.ReportingTurns < 0 || usage.ReportingTurns > usage.Turns
                    || !ValidTokens(usage.AttemptTokens) || !ValidTokens(usage.TotalTokens)) continue;
                var allowance = usage.Allowance;
                if (allowance is null || allowance.Status != "available"
                    || allowance.BeforeAt is null || allowance.AfterAt is null || allowance.BeforeAt > allowance.AfterAt
                    || allowance.Windows is not { Length: > 0 and <= 8 }
                    || allowance.Windows.Any(w => w is null || w.LimitId is null
                        || !System.Text.RegularExpressions.Regex.IsMatch(w.LimitId, "^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$")
                        || w.WindowDurationMins is < 1 or > 525600 || w.ResetsAt is null || w.ResetsAt <= allowance.AfterAt
                        || !double.IsFinite(w.PercentagePoints) || w.PercentagePoints is < 0 or > 100))
                    usage = usage with { Allowance = new("unavailable", allowance?.BeforeAt, allowance?.AfterAt, []) };
                result.Add(new(reader.GetInt64(0), reader.GetString(1), reader.GetDateTime(2), usage));
            }
            catch (JsonException) { /* Malformed self-reports cannot break task details. */ }
        }
        return result;
    }

    private static bool ValidTokens(WorkerTaskTokens? value) => value is not null
        && (value.InputTokens is null or >= 0 and <= 9007199254740991)
        && (value.OutputTokens is null or >= 0 and <= 9007199254740991);
}
