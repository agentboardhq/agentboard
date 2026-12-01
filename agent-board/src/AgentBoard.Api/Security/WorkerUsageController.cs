using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Provisioning;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Security;

[JsonNumberHandling(JsonNumberHandling.Strict),JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class WorkerUsageWindow
{
    [JsonRequired,Required,StringLength(64),RegularExpression("^[a-zA-Z0-9][a-zA-Z0-9._:-]*$")] public string LimitId {get;set;}="";
    [JsonRequired,Range(1,525600)] public int WindowDurationMins {get;set;}
    [JsonRequired,Range(0d,100d)] public double UsedPercent {get;set;}
    [JsonRequired,JsonConverter(typeof(AllowanceUtcConverter))] public DateTimeOffset? ResetsAt {get;set;}
}
[JsonNumberHandling(JsonNumberHandling.Strict),JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class WorkerUsageSnapshot
{
    // Hosts mask before publication; reject ordinary email addresses at this boundary.
    [StringLength(260),RegularExpression(@"^(?:[A-Za-z0-9]{0,2}\*{2}@(?:[A-Za-z0-9]?\*\.)+[A-Za-z0-9]?\*|[A-Za-z0-9]{0,2}\*{3}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)$")]
    [JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingNull)] public string? MaskedEmail {get;set;}

    [JsonRequired,Range(1,1)] public int SchemaVersion {get;set;}
    [JsonRequired,Required,AllowedValues("available","unavailable","unsupported","signed-out")] public string Status {get;set;}="";
    [JsonRequired,JsonConverter(typeof(AllowanceUtcConverter))] public DateTimeOffset ObservedAt {get;set;}
    [JsonRequired,Required,MaxLength(8)] public WorkerUsageWindow[] Windows {get;set;}=[];
}

[RuntimeJson,ApiController,Route("api/v1/agents")]
public sealed class WorkerUsageController(NpgsqlDataSource db):ControllerBase
{
    private static readonly JsonSerializerOptions Json=new(JsonSerializerDefaults.Web);
    [HttpPost("me/worker-usage"),RequestSizeLimit(16384)]
    public async Task<IActionResult> Report(WorkerUsageSnapshot input,CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        if(caller.Access!=BoardAccess.Full || caller.AgentId is null || caller.CredentialHash is null || caller.Delegation is not null)return Problem(statusCode:403,title:"This credential is not authorized for worker usage.");
        if(input.Status=="signed-out" && input.MaskedEmail is not null)
            return Problem(statusCode:400,title:"Signed-out reports must not carry an account label.");
        if(input.Windows.Any(w=>w is null) || input.Windows.Select(w=>(w.LimitId,w.WindowDurationMins)).Distinct().Count()!=input.Windows.Length
            || input.Status!="available" && input.Windows.Length!=0)
            return Problem(statusCode:400,title:"Use distinct quota windows; unavailable states must not carry stale quota values.");
        if(input.ObservedAt<DateTimeOffset.UtcNow.AddDays(-30) || input.ObservedAt>DateTimeOffset.UtcNow.AddMinutes(1))
            return Problem(statusCode:400,title:"Observation must be within the last 30 days and not more than one minute in the future.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        // Serialize before checking freshness so delayed telemetry cannot replace a newer snapshot.
        await using(var gate=new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",c,tx))
        {gate.Parameters.AddWithValue("worker-usage:"+caller.AgentId);await gate.ExecuteNonQueryAsync(ct);}
        await using(var prior=new NpgsqlCommand("SELECT observed_at FROM agent_worker_usage WHERE agent_id=$1",c,tx))
        {
            prior.Parameters.AddWithValue(caller.AgentId);
            if(await prior.ExecuteScalarAsync(ct) is DateTime observed && input.ObservedAt.UtcDateTime<observed)
                return Problem(statusCode:409,title:"A newer worker usage observation already exists.");
        }
        DateTime received;
        await using(var save=new NpgsqlCommand("INSERT INTO agent_worker_usage(agent_id,snapshot,observed_at) VALUES($1,$2,$3) ON CONFLICT(agent_id) DO UPDATE SET snapshot=EXCLUDED.snapshot,observed_at=EXCLUDED.observed_at,received_at=clock_timestamp() RETURNING received_at",c,tx))
        {
            save.Parameters.AddWithValue(caller.AgentId);save.Parameters.AddWithValue(NpgsqlDbType.Jsonb,JsonSerializer.Serialize(input,Json));save.Parameters.AddWithValue(input.ObservedAt.UtcDateTime);
            received=(DateTime)(await save.ExecuteScalarAsync(ct))!;
        }
        // A retired agent or rotated credential may have won while this report waited on storage.
        // Retaining the actor lock through commit closes that window without trusting request labels.
        await using(var live=new NpgsqlCommand("SELECT 1 FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE",c,tx))
        {
            live.Parameters.AddWithValue(caller.AgentId);live.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
            if(await live.ExecuteScalarAsync(ct) is null)return Problem(statusCode:403,title:"This credential is not authorized for worker usage.");
        }
        await tx.CommitAsync(ct);return Ok(new{schemaVersion=1,accepted=true,receivedAt=received});
    }

    [HttpGet("{id}/worker-usage"),AdminOnly]
    public async Task<IActionResult> Read(string id,CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        if(caller.AgentId is not null || !(caller.IsHumanSession || caller.LocalAdminToken))return Problem(statusCode:403,title:"This credential is not authorized for worker usage.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        WorkerUsageSnapshot? snapshot=null;DateTime? received=null;var stale=true;
        await using(var read=new NpgsqlCommand("SELECT u.snapshot::text,u.received_at,coalesce(u.observed_at<clock_timestamp()-interval '5 minutes' OR u.received_at<clock_timestamp()-interval '5 minutes',true) FROM agents a LEFT JOIN agent_worker_usage u ON u.agent_id=a.id WHERE a.id=$1",c,tx))
        {
            read.Parameters.AddWithValue(id);await using var row=await read.ExecuteReaderAsync(ct);
            if(!await row.ReadAsync(ct))return NotFound();
            if(!row.IsDBNull(0)){snapshot=JsonSerializer.Deserialize<WorkerUsageSnapshot>(row.GetString(0),Json);received=row.GetDateTime(1);}
            stale=row.GetBoolean(2);
        }
        if(!await LiveAuthority.AdminAsync(c,tx,caller,ct))return Problem(statusCode:403,title:"This credential is not authorized for worker usage.");
        await tx.CommitAsync(ct);
        Response.Headers.CacheControl="no-store";
        return Ok(new{schemaVersion=1,agentId=id,snapshot,receivedAt=received,stale,staleAfterSeconds=300,source="host-reported; not provider-verified"});
    }
}
