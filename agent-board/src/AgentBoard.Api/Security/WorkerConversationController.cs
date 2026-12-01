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
public sealed class WorkerConversationPost
{
    [JsonRequired] public Guid RequestId { get; set; }
    [Required, AllowedValues("message", "run", "question", "command", "receipt", "result")]
    public string Kind { get; set; } = "message";
    [Required(AllowEmptyStrings = true), StringLength(16000)] public string Body { get; set; } = "";
    [Range(1, int.MaxValue)] public int? TaskId { get; set; }
    public Guid? RunId { get; set; }
    [Range(1L, 9007199254740991L)] public long? ReplyTo { get; set; }
    [AllowedValues(null, "steer", "answer", "stop", "accept-review")] public string? Action { get; set; }
    [AllowedValues(null, "steering-accepted", "answer-sent", "stop-requested", "review-accepted", "refused", "unsupported", "uncertain")]
    public string? ReceiptState { get; set; }
    [AllowedValues(null, "cancelled", "review", "stopped", "quarantined", "permission", "waiting", "waiting_child", "exhausted", "ready")]
    public string? ResultState { get; set; }
}

/// <summary>Board-visible operational chat, independent of project messages and personal inboxes.</summary>
[RuntimeJson, ApiController, Route("api/v1/agents/{id}/worker-conversation")]
public sealed class WorkerConversationController(NpgsqlDataSource db, HubAccess hub, WorkGiverStore workGivers,
    ILogger<WorkerConversationController> logger) : ControllerBase
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static bool Participant(BoardCaller caller) => caller.Access == BoardAccess.Full
        && caller.Delegation is null && caller.Principal is not null;

    private static async Task<bool> Live(NpgsqlConnection c, NpgsqlTransaction tx, BoardCaller caller, CancellationToken ct)
    {
        if (!Participant(caller)) return false;
        if (caller.LocalAdminToken) return true;
        if (caller.IsHumanSession) return await LiveAuthority.HumanAsync(c, tx, caller, ct) is not null;
        if (caller.AgentId is null || caller.CredentialHash is null) return false;
        await using var cmd = new NpgsqlCommand("SELECT 1 FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE", c, tx);
        cmd.Parameters.AddWithValue(caller.AgentId);
        cmd.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
        return await cmd.ExecuteScalarAsync(ct) is not null;
    }

    private IActionResult Denied() => Problem(statusCode: 403, title: "Worker conversations require an active full board participant.");

    [HttpPost, RequestSizeLimit(80000)]
    public async Task<IActionResult> Post(string id, WorkerConversationPost input, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (!Participant(caller)) return Denied();
        var worker = caller.AgentId == id;
        if (input.RequestId == Guid.Empty || input.RunId == Guid.Empty
            || (input.Kind != "command" && input.Action is not null)
            || (input.Kind != "receipt" && input.ReceiptState is not null)
            || (input.ResultState is not null && (input.Kind != "result" || input.TaskId is null || input.RunId is null))
            || (input.Kind == "command" && (input.Action is null || input.ReplyTo is null || input.TaskId is null))
            || (input.Kind == "receipt" && (input.ReceiptState is null || input.ReplyTo is null))
            || (input.Kind is "run" or "question" && input.TaskId is null)
            || (input.Kind == "run" && input.RunId is null)
            || (string.IsNullOrWhiteSpace(input.Body) && !(input.Kind == "command" && input.Action == "stop")))
            return Problem(statusCode: 400, title: "Invalid worker conversation entry or control target.");
        if (!worker && input.Kind is not ("message" or "command")) return Denied();
        if (worker && input.Kind == "command") return Denied();
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        // All entry retries for a worker serialize before actor checks. A conflicting retry
        // must never become a second control, including when the first response was lost.
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", c, tx))
        { gate.Parameters.AddWithValue("worker-conversation:" + id); await gate.ExecuteNonQueryAsync(ct); }
        await using (var target = new NpgsqlCommand("SELECT 1 FROM agents WHERE id=$1 AND approved_at IS NOT NULL AND disabled_at IS NULL", c, tx))
        { target.Parameters.AddWithValue(id); if (await target.ExecuteScalarAsync(ct) is null) return NotFound(); }
        if (input.TaskId is int task)
        {
            await using var exists = new NpgsqlCommand("SELECT 1 FROM tasks WHERE id=$1", c, tx);
            exists.Parameters.AddWithValue(task);
            if (await exists.ExecuteScalarAsync(ct) is null) return Problem(statusCode: 400, title: "Task does not exist.");
        }
        if (input.ReplyTo is long reply)
        {
            WorkerConversationPost parent; string author;
            await using (var read = new NpgsqlCommand("SELECT payload::text,principal FROM worker_conversation_entries WHERE agent_id=$1 AND id=$2", c, tx))
            {
                read.Parameters.AddWithValue(id); read.Parameters.AddWithValue(reply);
                await using var row = await read.ExecuteReaderAsync(ct);
                if (!await row.ReadAsync(ct)) return Problem(statusCode: 400, title: "Reply target is not in this worker conversation.");
                parent = JsonSerializer.Deserialize<WorkerConversationPost>(row.GetString(0), Json)!;
                author = row.GetString(1);
            }
            var reviewTarget = input.Action == "accept-review";
            if (input.Kind == "command" && (author != "agent:" + id
                || (reviewTarget ? parent.Kind != "result" || parent.ResultState != "review" : parent.Kind is not ("run" or "question"))
                || input.TaskId != parent.TaskId || input.RunId != parent.RunId
                || (input.Action == "steer" && parent.Kind != "run") || (input.Action == "answer" && parent.Kind != "question")))
                return Problem(statusCode: 409, title: "Command does not match the exact worker target.");
            if (input.Kind == "receipt" && (parent.Kind != "command" || input.TaskId != parent.TaskId || input.RunId != parent.RunId))
                return Problem(statusCode: 409, title: "Receipt does not match its command.");
        }
        if (input.Kind == "command")
        {
            try { await workGivers.GateAsync(c, tx, caller.Principal, id, ct); }
            catch (WorkGiverRefusedException) { return Denied(); }
        }
        if (!await Live(c, tx, caller, ct)) return Denied();
        var payload = JsonSerializer.Serialize(input, Json);
        long entryId; DateTime createdAt; bool duplicate = false;
        await using (var prior = new NpgsqlCommand("SELECT id,payload::text,created_at FROM worker_conversation_entries WHERE agent_id=$1 AND principal=$2 AND request_id=$3", c, tx))
        {
            prior.Parameters.AddWithValue(id); prior.Parameters.AddWithValue(caller.Principal!); prior.Parameters.AddWithValue(input.RequestId);
            await using var row = await prior.ExecuteReaderAsync(ct);
            if (await row.ReadAsync(ct))
            {
                if (JsonSerializer.Serialize(JsonSerializer.Deserialize<WorkerConversationPost>(row.GetString(1), Json), Json) != payload)
                    return Problem(statusCode: 409, title: "Request ID already has a different payload.");
                entryId = row.GetInt64(0); createdAt = row.GetDateTime(2); duplicate = true;
            }
            else { entryId = 0; createdAt = default; }
        }
        if (!duplicate)
        {
            await using var save = new NpgsqlCommand("INSERT INTO worker_conversation_entries(agent_id,principal,request_id,payload) VALUES($1,$2,$3,$4) RETURNING id,created_at", c, tx);
            save.Parameters.AddWithValue(id); save.Parameters.AddWithValue(caller.Principal!); save.Parameters.AddWithValue(input.RequestId);
            save.Parameters.AddWithValue(NpgsqlDbType.Jsonb, payload);
            await using var row = await save.ExecuteReaderAsync(ct); await row.ReadAsync(ct);
            entryId = row.GetInt64(0); createdAt = row.GetDateTime(1);
        }
        if (!await Live(c, tx, caller, ct)) return Denied();
        await tx.CommitAsync(ct);
        if (!duplicate)
        {
            try { await hub.SendAsync("workerConversationChanged", new { }, ct); }
            catch (Exception ex) when (ex is not OutOfMemoryException) { logger.LogWarning("Worker conversation saved but notification failed."); }
        }
        return Ok(new { id = entryId, agentId = id, principal = caller.Principal, createdAt, duplicate, entry = input });
    }

    [HttpGet]
    public async Task<IActionResult> Read(string id, [FromQuery] string? after, [FromQuery] string? before,
        [FromQuery, Range(1, 100)] int limit = 50, CancellationToken ct = default)
    {
        var caller = HttpContext.Caller();
        if (!Participant(caller)) return Denied();
        if (after is not null && before is not null) return BadRequest();
        long cursor = after is null ? long.MaxValue : 0;
        var supplied = after ?? before;
        if (supplied is not null && (!long.TryParse(supplied, NumberStyles.None, CultureInfo.InvariantCulture, out cursor) || cursor < 0)) return BadRequest();
        var forward = after is not null;
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        var items = new List<object>(); long? last = null; bool hasMore = false;
        await using (var read = new NpgsqlCommand($"SELECT id,principal,payload::text,created_at,board_gives_work(principal,agent_id) FROM worker_conversation_entries WHERE agent_id=$1 AND id{(forward ? ">" : "<")}$2 ORDER BY id {(forward ? "ASC" : "DESC")} LIMIT $3", c, tx))
        {
            read.Parameters.AddWithValue(id); read.Parameters.AddWithValue(cursor); read.Parameters.AddWithValue(limit + 1);
            await using var row = await read.ExecuteReaderAsync(ct);
            while (await row.ReadAsync(ct))
            {
                if (items.Count == limit) { hasMore = true; break; }
                last = row.GetInt64(0);
                items.Add(new { id = last, principal = row.GetString(1), entry = JsonSerializer.Deserialize<WorkerConversationPost>(row.GetString(2), Json), createdAt = row.GetDateTime(3), givesWork = row.GetBoolean(4) });
            }
        }
        if (!await Live(c, tx, caller, ct)) return Denied();
        await tx.CommitAsync(ct);
        Response.Headers.CacheControl = "no-store";
        return Ok(new { items, hasMore, nextCursor = last?.ToString(CultureInfo.InvariantCulture), direction = forward ? "forward" : "backward", visibility = "board-participants" });
    }
}
