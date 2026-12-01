using System.ComponentModel.DataAnnotations;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Provisioning;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Security;

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class WorkerActivityControl
{
    [Range(1L, 9007199254740991L)] public long MessageId { get; set; }
    [StringLength(64)] public string Channel { get; set; } = "";
    [Required, AllowedValues("channel", "conversation")] public string Transport { get; set; } = "channel";
    [Required, AllowedValues("run", "clarification")] public string Mode { get; set; } = "";
    public bool CanSteer { get; set; }
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class WorkerActivityEvent
{
    [Required, AllowedValues("agentMessage", "commandExecution", "mcpToolCall", "dynamicToolCall", "fileChange", "webSearch", "status")]
    public string Kind { get; set; } = "";
    [Required(AllowEmptyStrings = true), StringLength(2000)] public string Text { get; set; } = "";
    public DateTimeOffset? At { get; set; }
}

[JsonNumberHandling(JsonNumberHandling.Strict), JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class WorkerActivitySnapshot
{
    [JsonRequired, Range(1, 1)] public int SchemaVersion { get; set; }
    [JsonRequired] public Guid RunId { get; set; }
    [JsonRequired, Range(1L, 9007199254740991L)] public long Sequence { get; set; }
    [JsonRequired, Range(1, int.MaxValue)] public int? TaskId { get; set; }
    [Required, AllowedValues("starting", "running", "awaiting-input", "cancellation-requested", "completed", "cancelled", "failed", "interrupted", "unknown")]
    public string Status { get; set; } = "";
    [JsonRequired, JsonConverter(typeof(AllowanceUtcConverter))] public DateTimeOffset ObservedAt { get; set; }
    [Required, MaxLength(60)] public List<WorkerActivityEvent> Events { get; set; } = [];
    [Required(AllowEmptyStrings = true), StringLength(16000)] public string Answer { get; set; } = "";
    public WorkerActivityControl? Control { get; set; }
}

[RuntimeJson, ApiController, Route("api/v1/agents")]
public sealed class WorkerActivityController(NpgsqlDataSource db, HubAccess hub, ILogger<WorkerActivityController> logger) : ControllerBase
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    [HttpPost("me/worker-activity"), RequestSizeLimit(160000)]
    public async Task<IActionResult> Report(WorkerActivitySnapshot input, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (caller.Access != BoardAccess.Full || caller.AgentId is null || caller.CredentialHash is null || caller.Delegation is not null)
            return Problem(statusCode: 403, title: "This credential cannot report worker activity.");
        if (input.RunId == Guid.Empty || input.Events.Any(e => e is null) || input.ObservedAt < DateTimeOffset.UtcNow.AddDays(-30) || input.ObservedAt > DateTimeOffset.UtcNow.AddMinutes(1))
            return Problem(statusCode: 400, title: "Invalid run or observation time.");
        var payload = JsonSerializer.Serialize(input, Json);
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        if (input.Control is { } control)
        {
            // A host may advertise only its own board receipt, never another author's reply target.
            if (control.Transport == "conversation")
            {
                await using var target = new NpgsqlCommand("SELECT payload::text FROM worker_conversation_entries WHERE id=$1 AND agent_id=$2 AND principal=$3", c, tx);
                target.Parameters.AddWithValue(control.MessageId); target.Parameters.AddWithValue(caller.AgentId); target.Parameters.AddWithValue("agent:" + caller.AgentId);
                var saved = await target.ExecuteScalarAsync(ct) as string;
                var entry = saved is null ? null : JsonSerializer.Deserialize<WorkerConversationPost>(saved, Json);
                if (input.TaskId is null || entry is null || entry.TaskId != input.TaskId || entry.RunId != input.RunId
                    || entry.Kind != (control.Mode == "clarification" ? "question" : "run") || !string.IsNullOrEmpty(control.Channel))
                    return Problem(statusCode: 400, title: "Control must match this worker's exact conversation task and run.");
            }
            else
            {
                await using var target = new NpgsqlCommand("SELECT 1 FROM messages WHERE id=$1 AND channel=$2 AND principal=$3", c, tx);
                target.Parameters.AddWithValue(control.MessageId); target.Parameters.AddWithValue(control.Channel ?? ""); target.Parameters.AddWithValue("agent:" + caller.AgentId);
                if (input.TaskId is null || string.IsNullOrWhiteSpace(control.Channel) || await target.ExecuteScalarAsync(ct) is null)
                    return Problem(statusCode: 400, title: "Control target must be this worker's board message for a task.");
            }
        }
        // Serialize retention and sequences for one identity; a retry cannot resurrect older state.
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", c, tx))
        { gate.Parameters.AddWithValue("worker-activity:" + caller.AgentId); await gate.ExecuteNonQueryAsync(ct); }
        bool duplicate = false;
        await using (var prior = new NpgsqlCommand("SELECT sequence,snapshot::text FROM agent_worker_activity WHERE agent_id=$1 AND run_id=$2", c, tx))
        {
            prior.Parameters.AddWithValue(caller.AgentId); prior.Parameters.AddWithValue(input.RunId);
            await using var row = await prior.ExecuteReaderAsync(ct);
            if (await row.ReadAsync(ct))
            {
                var sequence = row.GetInt64(0);
                duplicate = sequence == input.Sequence && JsonSerializer.Serialize(JsonSerializer.Deserialize<WorkerActivitySnapshot>(row.GetString(1), Json), Json) == payload;
                if (sequence >= input.Sequence && !duplicate) return Problem(statusCode: 409, title: "Activity sequence is stale or conflicts with a saved update.");
            }
        }
        // Check the live credential after waiting on the activity lock and hold it until commit.
        await using (var live = new NpgsqlCommand("SELECT 1 FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE", c, tx))
        {
            live.Parameters.AddWithValue(caller.AgentId); live.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
            if (await live.ExecuteScalarAsync(ct) is null) return Problem(statusCode: 403, title: "Worker credential is no longer valid.");
        }
        if (!duplicate)
        {
            await using var save = new NpgsqlCommand("INSERT INTO agent_worker_activity(agent_id,run_id,sequence,snapshot) VALUES($1,$2,$3,$4) ON CONFLICT(agent_id,run_id) DO UPDATE SET sequence=EXCLUDED.sequence,snapshot=EXCLUDED.snapshot,received_at=clock_timestamp()", c, tx);
            save.Parameters.AddWithValue(caller.AgentId); save.Parameters.AddWithValue(input.RunId); save.Parameters.AddWithValue(input.Sequence); save.Parameters.AddWithValue(NpgsqlDbType.Jsonb, payload);
            await save.ExecuteNonQueryAsync(ct);
            await using var prune = new NpgsqlCommand("DELETE FROM agent_worker_activity WHERE agent_id=$1 AND id NOT IN (SELECT id FROM agent_worker_activity WHERE agent_id=$1 ORDER BY id DESC LIMIT 100)", c, tx);
            prune.Parameters.AddWithValue(caller.AgentId); await prune.ExecuteNonQueryAsync(ct);
        }
        await tx.CommitAsync(ct);
        // Hints contain no identity, task, output or control data. HTTP rechecks current read authority.
        if (!duplicate)
        {
            try { await hub.SendAsync("workerActivityChanged", new { }, ct); }
            catch (Exception ex) when (ex is not OutOfMemoryException) { logger.LogWarning("Worker activity saved but live hint delivery failed."); }
        }
        return Ok(new { accepted = true, sequence = input.Sequence, duplicate });
    }

    [HttpGet("{id}/worker-activity"), AdminOnly]
    public async Task<IActionResult> Read(string id, [FromQuery] string? before, [FromQuery, Range(1, 50)] int limit = 20, CancellationToken ct = default)
    {
        var caller = HttpContext.Caller();
        if (caller.AgentId is not null || !(caller.IsHumanSession || caller.LocalAdminToken)) return Problem(statusCode: 403, title: "Worker activity requires a human administrator.");
        long cursor = long.MaxValue;
        if (before is not null && (!long.TryParse(before, NumberStyles.None, CultureInfo.InvariantCulture, out cursor) || cursor < 1)) return Problem(statusCode: 400, title: "Invalid history cursor.");
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        var items = new List<object>(); long? last = null; bool hasMore = false;
        await using (var read = new NpgsqlCommand("SELECT id,snapshot::text,received_at FROM agent_worker_activity WHERE agent_id=$1 AND id<$2 ORDER BY id DESC LIMIT $3", c, tx))
        {
            read.Parameters.AddWithValue(id); read.Parameters.AddWithValue(cursor); read.Parameters.AddWithValue(limit + 1);
            await using var row = await read.ExecuteReaderAsync(ct);
            while (await row.ReadAsync(ct))
            {
                if (items.Count == limit) { hasMore = true; break; }
                var snapshot = JsonSerializer.Deserialize<WorkerActivitySnapshot>(row.GetString(1), Json)!;
                last = row.GetInt64(0);
                items.Add(new { snapshot.RunId, snapshot.Sequence, snapshot.TaskId, snapshot.Status, snapshot.ObservedAt, receivedAt = row.GetDateTime(2), snapshot.Events, snapshot.Answer, snapshot.Control });
            }
        }
        if (!await LiveAuthority.AdminAsync(c, tx, caller, ct)) return Problem(statusCode: 403, title: "Worker activity requires a human administrator.");
        await tx.CommitAsync(ct);
        Response.Headers.CacheControl = "no-store";
        return Ok(new { items, hasMore, nextBefore = hasMore ? last?.ToString(CultureInfo.InvariantCulture) : null });
    }
}
