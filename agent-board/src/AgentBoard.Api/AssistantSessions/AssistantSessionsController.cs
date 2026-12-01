using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using AgentBoard.Api.Coordination;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.AssistantSessions;

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record AssistantPrompt(Guid RequestId, [Required, StringLength(16000, MinimumLength = 1)] string Text);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record AssistantControl(Guid RequestId, Guid TurnId,
    [Required, AllowedValues("stop", "answer", "approve", "approveRule", "decline")] string Action,
    [StringLength(200)] string? PromptId, [StringLength(16000)] string? Text,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string[]? ExecpolicyAmendment = null);
public sealed record AssistantProfile([Required, StringLength(1000)] string Workspace,
    [Required, StringLength(100)] string Model, bool Connected,
    [Required, MaxLength(30)] string[] AllowedPrincipals, bool AutoStartTasks = false);
public sealed record AssistantItem([Required, StringLength(200)] string Id,
    [Required, AllowedValues("text", "activity", "approval", "question")] string Kind,
    [Required(AllowEmptyStrings = true), StringLength(64000)] string Text,
    [StringLength(200)] string? PromptId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string[]? ExecpolicyAmendment = null);
public sealed record AssistantState(
    [Required, AllowedValues("running", "waiting", "completed", "interrupted", "failed")] string Status,
    [Required, MaxLength(100)] List<AssistantItem> Items,
    [StringLength(2000)] string? Error = null);
public sealed record AssistantHostUpdate(Guid InstanceId, [Required] AssistantProfile Profile,
    Guid? TurnId, AssistantState? State);

/// <summary>
/// Durable direct turns. The host connects outbound using its own board identity, so the
/// browser never receives account credentials or a network route to a shell process.
/// </summary>
[ApiController, Route("api/v1/assistant-sessions")]
public sealed class AssistantSessionsController(NpgsqlDataSource db, WorkGiverStore workGivers) : ControllerBase
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static bool Participant(BoardCaller caller) => caller.Access == BoardAccess.Full && caller.Delegation is null && caller.Principal is not null;
    private static NpgsqlCommand Command(NpgsqlConnection c, NpgsqlTransaction tx, string sql, params object[] args)
    {
        var command = new NpgsqlCommand(sql, c, tx);
        foreach (var arg in args) command.Parameters.AddWithValue(arg);
        return command;
    }
    private static async Task<bool> Live(NpgsqlConnection c, NpgsqlTransaction tx, BoardCaller caller, CancellationToken ct)
    {
        if (!Participant(caller)) return false;
        if (caller.LocalAdminToken) return true;
        if (caller.IsHumanSession) return await LiveAuthority.HumanAsync(c, tx, caller, ct) is not null;
        if (caller.AgentId is null || caller.CredentialHash is null) return false;
        await using var command = Command(c, tx, "SELECT 1 FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE", caller.AgentId, Convert.FromHexString(caller.CredentialHash));
        return await command.ExecuteScalarAsync(ct) is not null;
    }
    private static async Task Lock(NpgsqlConnection c, NpgsqlTransaction tx, string id, CancellationToken ct)
    {
        await using var command = Command(c, tx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))", "assistant:" + id);
        await command.ExecuteNonQueryAsync(ct);
    }
    private async Task<bool> MaySend(NpgsqlConnection c, NpgsqlTransaction tx, BoardCaller caller, string id, CancellationToken ct)
    {
        if (!await Live(c, tx, caller, ct)) return false;
        try { await workGivers.GateAsync(c, tx, caller.Principal, id, ct); }
        catch (WorkGiverRefusedException) { return false; }
        await using var cmd = Command(c, tx, "SELECT profile->'allowedPrincipals' ? $2 FROM assistant_hosts WHERE agent_id=$1", id, caller.Principal!);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }
    private IActionResult Denied() => Problem(statusCode: 403, title: "This account is not authorized for this assistant. Check board work permissions and the host's allowed principals.");

    [HttpGet]
    public async Task<IActionResult> List(CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (!Participant(caller)) return Denied();
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        if (!await Live(c, tx, caller, ct)) return Denied();
        var items = new List<object>();
        await using var cmd = Command(c, tx, "SELECT h.agent_id,h.profile::text,h.seen_at, h.seen_at>clock_timestamp()-interval '30 seconds', board_gives_work($1,h.agent_id) FROM assistant_hosts h JOIN agents a ON a.id=h.agent_id WHERE a.disabled_at IS NULL AND a.approved_at IS NOT NULL ORDER BY h.agent_id", caller.Principal!);
        await using (var row = await cmd.ExecuteReaderAsync(ct)) while (await row.ReadAsync(ct))
        {
            var profile = JsonSerializer.Deserialize<AssistantProfile>(row.GetString(1), Json)!;
            items.Add(new { agentId = row.GetString(0), profile.Workspace, profile.Model, profile.Connected, profile.AutoStartTasks, seenAt = row.GetDateTime(2), online = row.GetBoolean(3), canSend = row.GetBoolean(4) && profile.AllowedPrincipals.Contains(caller.Principal!) });
        }
        return Ok(new { items });
    }

    private async Task<object?> Snapshot(string id, BoardCaller caller, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        if (!await Live(c, tx, caller, ct)) return null;
        bool online; string profile;
        await using (var cmd = Command(c, tx, "SELECT version, seen_at>clock_timestamp()-interval '30 seconds',profile::text FROM assistant_hosts WHERE agent_id=$1", id))
        await using (var row = await cmd.ExecuteReaderAsync(ct))
        {
            if (!await row.ReadAsync(ct)) return null;
            online = row.GetBoolean(1); profile = row.GetString(2);
        }
        var turns = new List<object>();
        await using (var cmd = Command(c, tx, "SELECT id,principal,prompt,state::text,created_at,task_id FROM (SELECT * FROM assistant_turns WHERE agent_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50) t ORDER BY created_at,id", id))
        await using (var row = await cmd.ExecuteReaderAsync(ct)) while (await row.ReadAsync(ct))
            turns.Add(new { id = row.GetGuid(0), principal = row.GetString(1), prompt = row.GetString(2), state = JsonSerializer.Deserialize<JsonElement>(row.GetString(3)), createdAt = row.GetDateTime(4), taskId = row.IsDBNull(5) ? (long?)null : row.GetInt64(5) });
        var p = JsonSerializer.Deserialize<AssistantProfile>(profile, Json)!;
        return new { agentId = id, online, p.Connected, p.Workspace, p.Model, p.AutoStartTasks, turns, historyLimit = 50, visibility = "board-participants" };
    }
    [HttpGet("{id}")]
    public async Task<IActionResult> Read(string id, CancellationToken ct)
    {
        if (!Participant(HttpContext.Caller())) return Denied();
        var snapshot = await Snapshot(id, HttpContext.Caller(), ct);
        return snapshot is null ? NotFound() : Ok(snapshot);
    }

    [HttpGet("{id}/history")]
    public async Task<IActionResult> History(string id, [FromQuery] string? beforeTurnId,
        [FromQuery, Range(1, 50)] int limit = 50, CancellationToken ct = default)
    {
        var caller = HttpContext.Caller();
        if (!Participant(caller)) return Denied();
        Guid? before = null;
        if (Request.Query.ContainsKey("beforeTurnId"))
        {
            if (!Guid.TryParse(beforeTurnId, out var parsed)) return BadRequest();
            before = parsed;
        }
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        if (!await Live(c, tx, caller, ct)) return NotFound();
        await using (var host = Command(c, tx, "SELECT 1 FROM assistant_hosts WHERE agent_id=$1", id))
            if (await host.ExecuteScalarAsync(ct) is null) return NotFound();
        DateTime? boundary = null;
        if (before is { } cursor)
        {
            await using var anchor = Command(c, tx, "SELECT created_at FROM assistant_turns WHERE agent_id=$1 AND id=$2", id, cursor);
            if (await anchor.ExecuteScalarAsync(ct) is not DateTime created) return NotFound();
            boundary = created;
        }
        // Turn creation time and ID are immutable. Keyset paging therefore keeps older pages
        // stable when a live stream receives new turns; offset paging would repeat or skip rows.
        var sql = "SELECT id,principal,prompt,state::text,created_at,task_id FROM assistant_turns WHERE agent_id=$1";
        var args = new List<object> { id, limit + 1 };
        if (before is { } beforeId)
        {
            sql += " AND (created_at,id)<($3,$4)";
            args.Add(boundary!.Value); args.Add(beforeId);
        }
        sql += " ORDER BY created_at DESC,id DESC LIMIT $2";
        var turns = new List<(Guid Id, object Value)>();
        await using (var cmd = Command(c, tx, sql, args.ToArray()))
        await using (var row = await cmd.ExecuteReaderAsync(ct)) while (await row.ReadAsync(ct))
            turns.Add((row.GetGuid(0), new { id = row.GetGuid(0), principal = row.GetString(1), prompt = row.GetString(2), state = JsonSerializer.Deserialize<JsonElement>(row.GetString(3)), createdAt = row.GetDateTime(4), taskId = row.IsDBNull(5) ? (long?)null : row.GetInt64(5) }));
        var hasMore = turns.Count > limit;
        if (hasMore) turns.RemoveAt(turns.Count - 1);
        turns.Reverse();
        return Ok(new { agentId = id, items = turns.Select(t => t.Value), hasMore, nextBeforeTurnId = hasMore ? turns[0].Id : (Guid?)null });
    }

    [HttpGet("{id}/stream")]
    public async Task Stream(string id, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (!Participant(caller)) { Response.StatusCode = 403; return; }
        Response.ContentType = "application/x-ndjson";
        Response.Headers.CacheControl = "no-store"; Response.Headers["X-Accel-Buffering"] = "no";
        HttpContext.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
        string? previous = null;
        // Short authenticated streams recheck credentials while open and let clients recover
        // via full snapshots. A transport EOF never implies a model turn has completed.
        for (var i = 0; i < 25 && !ct.IsCancellationRequested; i++)
        {
            var snapshot = await Snapshot(id, caller, ct);
            if (snapshot is null) break;
            var line = JsonSerializer.Serialize(new { type = "snapshot", session = snapshot }, Json);
            if (line != previous) { await Response.WriteAsync(line + "\n", ct); previous = line; }
            else await Response.WriteAsync("{\"type\":\"heartbeat\"}\n", ct);
            await Response.Body.FlushAsync(ct);
            await Task.Delay(1000, ct);
        }
    }

    [HttpPost("{id}/turns"), RequestSizeLimit(80000)]
    public async Task<IActionResult> Send(string id, AssistantPrompt input, CancellationToken ct)
    {
        if (input.RequestId == Guid.Empty || string.IsNullOrWhiteSpace(input.Text)) return BadRequest();
        var caller = HttpContext.Caller(); if (!Participant(caller)) return Denied();
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        await Lock(c, tx, id, ct);
        if (!await MaySend(c, tx, caller, id, ct)) return Denied();
        await using (var prior = Command(c, tx, "SELECT agent_id,principal,prompt FROM assistant_turns WHERE id=$1", input.RequestId))
        await using (var row = await prior.ExecuteReaderAsync(ct)) if (await row.ReadAsync(ct))
            return row.GetString(0) == id && row.GetString(1) == caller.Principal && row.GetString(2) == input.Text
                ? Ok(new { id = input.RequestId, duplicate = true }) : Conflict(new { title = "Request ID already used." });
        await using (var ready = Command(c, tx, "SELECT 1 FROM assistant_hosts WHERE agent_id=$1 AND seen_at>clock_timestamp()-interval '30 seconds' AND profile->>'connected'='true'", id))
            if (await ready.ExecuteScalarAsync(ct) is null) return Conflict(new { title = "Assistant host is offline or needs account sign-in." });
        await using (var active = Command(c, tx, "SELECT 1 FROM assistant_turns WHERE agent_id=$1 AND state->>'status' IN ('queued','running','waiting')", id))
            if (await active.ExecuteScalarAsync(ct) is not null) return Conflict(new { title = "An assistant turn is already active. Answer its question or stop it first." });
        await using (var save = Command(c, tx, "INSERT INTO assistant_turns(id,agent_id,principal,prompt,state) VALUES($1,$2,$3,$4,'{\"status\":\"queued\",\"items\":[]}')", input.RequestId, id, caller.Principal!, input.Text)) await save.ExecuteNonQueryAsync(ct);
        await using (var bump = Command(c, tx, "UPDATE assistant_hosts SET version=version+1 WHERE agent_id=$1", id)) await bump.ExecuteNonQueryAsync(ct);
        await tx.CommitAsync(ct); return Ok(new { id = input.RequestId, duplicate = false });
    }

    [HttpPost("{id}/controls"), RequestSizeLimit(80000)]
    public async Task<IActionResult> Control(string id, AssistantControl input, CancellationToken ct)
    {
        if (input.RequestId == Guid.Empty || input.TurnId == Guid.Empty) return BadRequest();
        if (input.Action == "approveRule" ? !ValidRule(input.ExecpolicyAmendment) : input.ExecpolicyAmendment is not null)
            return BadRequest();
        var caller = HttpContext.Caller(); if (!Participant(caller)) return Denied();
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        await Lock(c, tx, id, ct);
        if (!await MaySend(c, tx, caller, id, ct)) return Denied();
        var payload = JsonSerializer.Serialize(input, Json);
        await using (var prior = Command(c, tx, "SELECT payload::text,principal FROM assistant_controls WHERE request_id=$1", input.RequestId))
        await using (var row = await prior.ExecuteReaderAsync(ct)) if (await row.ReadAsync(ct))
            return JsonSerializer.Serialize(JsonSerializer.Deserialize<AssistantControl>(row.GetString(0), Json), Json) == payload && row.GetString(1) == caller.Principal
                ? Ok(new { duplicate = true }) : Conflict(new { title = "Request ID already used." });
        string state;
        await using (var cmd = Command(c, tx, "SELECT state::text FROM assistant_turns WHERE id=$1 AND agent_id=$2 AND state->>'status' IN ('queued','running','waiting')", input.TurnId, id))
        {
            if (await cmd.ExecuteScalarAsync(ct) is not string value) return Conflict(new { title = "This turn is no longer active." });
            state = value;
        }
        if (input.Action != "stop")
        {
            var parsed = JsonSerializer.Deserialize<JsonElement>(state);
            if (input.PromptId is null || !parsed.GetProperty("items").EnumerateArray().Any(x => x.TryGetProperty("promptId", out var p) && p.GetString() == input.PromptId && x.GetProperty("kind").GetString() == (input.Action == "answer" ? "question" : "approval")))
                return Conflict(new { title = "The question or approval is stale." });
            // A pending prompt can change while the user reads it. Bind persistence to
            // the exact displayed rule, rather than granting whichever rule is latest.
            if (input.Action == "approveRule" && !parsed.GetProperty("items").EnumerateArray().Any(x =>
                x.GetProperty("kind").GetString() == "approval" && x.TryGetProperty("promptId", out var p) && p.GetString() == input.PromptId
                && x.TryGetProperty("execpolicyAmendment", out var rule) && rule.ValueKind == JsonValueKind.Array
                && rule.EnumerateArray().All(t => t.ValueKind == JsonValueKind.String)
                && rule.EnumerateArray().Select(t => t.GetString()).SequenceEqual(input.ExecpolicyAmendment!, StringComparer.Ordinal)))
                return Conflict(new { title = "The command rule is unavailable or has changed. Review the current approval." });
        }
        else if (JsonSerializer.Deserialize<JsonElement>(state).GetProperty("status").GetString() == "queued")
        {
            // Stop before dispatch must not launch a model just to ask it to stop.
            await using var cancel = Command(c, tx, "UPDATE assistant_turns SET state=jsonb_set(state,'{status}','\"interrupted\"') WHERE id=$1", input.TurnId);
            await cancel.ExecuteNonQueryAsync(ct);
        }
        await using (var save = Command(c, tx, "INSERT INTO assistant_controls(request_id,turn_id,principal,payload) VALUES($1,$2,$3,$4::jsonb)", input.RequestId, input.TurnId, caller.Principal!, payload)) await save.ExecuteNonQueryAsync(ct);
        await tx.CommitAsync(ct); return Ok(new { requested = true });
    }

    [HttpPost("host/exchange"), RequestSizeLimit(1500000)]
    public async Task<IActionResult> Exchange(AssistantHostUpdate input, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (!Participant(caller) || caller.AgentId is not { } id) return Denied();
        if (input.InstanceId == Guid.Empty || input.TurnId == Guid.Empty || (input.TurnId is null) != (input.State is null)
            || input.Profile.AllowedPrincipals.Any(p => string.IsNullOrWhiteSpace(p) || p.Length > 150)
            || input.State?.Items.Any(i => i is null || i.ExecpolicyAmendment is not null &&
                (i.Kind != "approval" || string.IsNullOrWhiteSpace(i.PromptId) || !ValidRule(i.ExecpolicyAmendment))) == true
            || input.State is not null && JsonSerializer.SerializeToUtf8Bytes(input.State, Json).Length > 500000) return BadRequest();
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        await Lock(c, tx, id, ct); if (!await Live(c, tx, caller, ct)) return Denied();
        bool replacement = false;
        await using (var cmd = Command(c, tx, "SELECT instance_id,seen_at>clock_timestamp()-interval '30 seconds' FROM assistant_hosts WHERE agent_id=$1", id))
        await using (var row = await cmd.ExecuteReaderAsync(ct)) if (await row.ReadAsync(ct))
        {
            replacement = row.GetGuid(0) != input.InstanceId;
            if (replacement && row.GetBoolean(1)) return Conflict(new { title = "Another assistant host owns this identity." });
        }
        if (replacement)
        {
            await using var abandon = Command(c, tx, "UPDATE assistant_turns SET state=jsonb_set(jsonb_set(state,'{status}','\"interrupted\"'),'{error}','\"Host restarted. Inspect workspace changes before continuing.\"'),updated_at=clock_timestamp() WHERE agent_id=$1 AND state->>'status' IN ('running','waiting')", id);
            await abandon.ExecuteNonQueryAsync(ct);
        }
        await using (var host = Command(c, tx, "INSERT INTO assistant_hosts(agent_id,instance_id,profile) VALUES($1,$2,$3::jsonb) ON CONFLICT(agent_id) DO UPDATE SET instance_id=$2,profile=$3::jsonb,seen_at=clock_timestamp(),version=assistant_hosts.version+1", id, input.InstanceId, JsonSerializer.Serialize(input.Profile, Json))) await host.ExecuteNonQueryAsync(ct);
        if (input.TurnId is { } turn)
        {
            await using var save = Command(c, tx, "UPDATE assistant_turns SET state=$3::jsonb,updated_at=clock_timestamp() WHERE id=$1 AND agent_id=$2 AND state->>'status' IN ('running','waiting')", turn, id, JsonSerializer.Serialize(input.State, Json));
            if (await save.ExecuteNonQueryAsync(ct) == 0)
            {
                // A final upload may have committed before the connection broke. Accept only an
                // identical terminal retry; it must not resurrect or overwrite a completed turn.
                await using var prior = Command(c, tx, "SELECT state=$3::jsonb FROM assistant_turns WHERE id=$1 AND agent_id=$2", turn, id, JsonSerializer.Serialize(input.State, Json));
                if (await prior.ExecuteScalarAsync(ct) is not true) return Conflict(new { title = "Turn is not owned or has already ended." });
            }
        }
        if (input.Profile.AutoStartTasks && input.Profile.Connected)
            await DispatchTask(c, tx, id, input.Profile, ct);
        object? work = null;
        Guid? activeId = null; string? principal = null; string? prompt = null; string? status = null;
        long? taskId = null, assignmentEvent = null;
        await using (var cmd = Command(c, tx, "SELECT id,principal,prompt,state->>'status',task_id,assignment_event_id FROM assistant_turns WHERE agent_id=$1 AND state->>'status' IN ('queued','running','waiting') ORDER BY created_at LIMIT 1", id))
        await using (var row = await cmd.ExecuteReaderAsync(ct)) if (await row.ReadAsync(ct))
        { activeId = row.GetGuid(0); principal = row.GetString(1); prompt = row.GetString(2); status = row.GetString(3); taskId = row.IsDBNull(4) ? null : row.GetInt64(4); assignmentEvent = row.IsDBNull(5) ? null : row.GetInt64(5); }
        var controls = new List<object>();
        if (activeId is { } active)
        {
            var allowed = input.Profile.AllowedPrincipals.Contains(principal!);
            try { await workGivers.GateAsync(c, tx, principal, id, ct); } catch (WorkGiverRefusedException) { allowed = false; }
            if (taskId is { } assignedTask)
            {
                // Reassignment/cancellation revokes execution, while the worker completing
                // its own task may still stream its final result into this same turn.
                await using var valid = Command(c, tx, $"""
                    SELECT 1 FROM tasks t WHERE t.id=$1 AND t.assignee=$2
                    AND (({TaskStore.Effective})='claimed' OR (t.state='done' AND t.closed_by=$2))
                    AND $3=(SELECT max(id) FROM task_events WHERE task_id=t.id AND event IN ('created','claimed','reclaimed','assigned'))
                    FOR SHARE OF t
                    """, assignedTask, id, assignmentEvent!.Value);
                allowed = allowed && input.Profile.AutoStartTasks && await valid.ExecuteScalarAsync(ct) is not null;
            }
            if (allowed && input.Profile.Connected)
            {
                if (status == "queued")
                {
                    await using var claim = Command(c, tx, "UPDATE assistant_turns SET state=jsonb_set(state,'{status}','\"running\"') WHERE id=$1", active);
                    await claim.ExecuteNonQueryAsync(ct);
                }
                work = new { id = active, principal, prompt, taskId, newlyClaimed = status == "queued" };
                await using var cmd = Command(c, tx, "SELECT id,payload::text,principal,board_gives_work(principal,$2) FROM assistant_controls WHERE turn_id=$1 ORDER BY id", active, id);
                await using var row = await cmd.ExecuteReaderAsync(ct);
                while (await row.ReadAsync(ct)) if (row.GetBoolean(3) && input.Profile.AllowedPrincipals.Contains(row.GetString(2)))
                    controls.Add(new { id = row.GetInt64(0), command = JsonSerializer.Deserialize<AssistantControl>(row.GetString(1), Json) });
            }
            else
            {
                await using var refuse = Command(c, tx, "UPDATE assistant_turns SET state=jsonb_set(jsonb_set(state,'{status}','\"interrupted\"'),'{error}','\"Account or work permission is unavailable.\"') WHERE id=$1", active);
                await refuse.ExecuteNonQueryAsync(ct);
            }
        }
        await tx.CommitAsync(ct);
        return Ok(new { work, controls });
    }

    private static bool ValidRule(string[]? rule) => rule is { Length: > 0 and <= 32 }
        && rule.All(token => !string.IsNullOrWhiteSpace(token) && token.Length <= 1024)
        && rule.Sum(token => token.Length) <= 8192;

    private async Task DispatchTask(NpgsqlConnection c, NpgsqlTransaction tx, string id, AssistantProfile profile, CancellationToken ct)
    {
        await using (var busy = Command(c, tx, "SELECT 1 FROM assistant_turns WHERE agent_id=$1 AND state->>'status' IN ('queued','running','waiting')", id))
            if (await busy.ExecuteScalarAsync(ct) is not null) return;
        var candidates = new List<(long Task, long Event, string Principal)>();
        await using (var cmd = Command(c, tx, $"""
            SELECT t.id,e.id,e.principal FROM tasks t
            JOIN LATERAL (SELECT id,principal FROM task_events WHERE task_id=t.id
                AND event IN ('created','claimed','reclaimed','assigned') ORDER BY id DESC LIMIT 1) e ON true
            WHERE t.assignee=$1 AND ({TaskStore.Effective})='claimed' AND t.delegation='board'
              AND e.principal=ANY($2) AND board_gives_work(e.principal,$1)
              AND NOT EXISTS (SELECT 1 FROM assistant_turns a WHERE a.task_id=t.id AND a.assignment_event_id=e.id)
            ORDER BY e.id LIMIT 30
            """, id, profile.AllowedPrincipals))
        await using (var row = await cmd.ExecuteReaderAsync(ct)) while (await row.ReadAsync(ct))
            candidates.Add((row.GetInt64(0), row.GetInt64(1), row.GetString(2)));
        foreach (var candidate in candidates)
        {
            // Consent locks precede the task lock, matching assignment's lock order.
            try { await workGivers.GateAsync(c, tx, candidate.Principal, id, ct); }
            catch (WorkGiverRefusedException) { continue; }
            string title;
            await using (var cmd = Command(c, tx, $"""
                SELECT t.title FROM tasks t WHERE t.id=$1 AND t.assignee=$2 AND ({TaskStore.Effective})='claimed'
                AND t.delegation='board' AND $3=(SELECT max(id) FROM task_events WHERE task_id=t.id
                    AND event IN ('created','claimed','reclaimed','assigned')) FOR UPDATE OF t
                """, candidate.Task, id, candidate.Event))
            {
                if (await cmd.ExecuteScalarAsync(ct) is not string found) continue;
                title = found;
            }
            var prompt = $"Assigned task #{candidate.Task}: {title}\n\nThis assignment starts work automatically. Read the full task and board instructions using your AgentBoard tools, then carry out the task in your repository checkout. Stream progress here. Keep the task updated and complete it only after verifying the requested result. If blocked, explain the blocker here and record it on the task. Do not deploy or publish unless explicitly authorized.";
            await using var save = Command(c, tx, "INSERT INTO assistant_turns(id,agent_id,principal,prompt,state,task_id,assignment_event_id) VALUES($1,$2,$3,$4,'{\"status\":\"queued\",\"items\":[]}',$5,$6) ON CONFLICT DO NOTHING", Guid.NewGuid(), id, candidate.Principal, prompt, candidate.Task, candidate.Event);
            await save.ExecuteNonQueryAsync(ct);
            return;
        }
    }
}
