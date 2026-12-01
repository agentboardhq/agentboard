using System.ComponentModel.DataAnnotations;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Provisioning;

[JsonNumberHandling(JsonNumberHandling.Strict)]
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class RuntimeLimits
{
[JsonRequired]     [Range(1,100)] public int LifetimeTurns {get;set;}
[JsonRequired]     [Range(1,10000)] public int ModelCallsPerTurn {get;set;}
[JsonRequired]     [Range(0,10000)] public int ToolCallsPerTurn {get;set;}
[JsonRequired]     [Range(1,10000000)] public int OutputTokensPerTurn {get;set;}
[JsonRequired]     [Range(10,3600)] public int TurnTimeoutSeconds {get;set;}
[JsonRequired]     [Range(1,86400)] public int HostLifetimeSeconds {get;set;}
}
[JsonNumberHandling(JsonNumberHandling.Strict)]
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class RuntimeManifest
{
[JsonRequired]     [AllowedValues(1)] public int SchemaVersion {get;set;}
[JsonRequired]     [Required,AllowedValues("antigravity")] public string Runtime {get;set;}="";
[JsonRequired]     [Required,AllowedValues("gpu")] public string Backend {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string ConfigSha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string PolicySha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string ModelSha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string InterpreterSha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string SourceManifestSha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string WorkspaceIdentitySha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string CapabilitiesSha256 {get;set;}="";
[JsonRequired]     [Required] public RuntimeLimits EffectiveLimits {get;set;}=null!;
[JsonRequired]     [AllowedValues(false)] public bool Startup {get;set;}
}
[JsonNumberHandling(JsonNumberHandling.Strict)]
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class RuntimeProposal
{
[JsonRequired]     public Guid Id {get;set;}
[JsonRequired]     [Required,StringLength(80)] public string AgentId {get;set;}="";
[JsonRequired]     public Guid PlanId {get;set;}
[JsonRequired]     public Guid RequestId {get;set;}
    [JsonRequired] public Guid? ExpectedPreviousId {get;set;}
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string PreviousBindingSha256 {get;set;}="";
[JsonRequired]     public bool LegacyUnknownProvenance {get;set;}
[JsonRequired]     [Required] public RuntimeManifest Manifest {get;set;}=null!;
[JsonRequired]     [Required,StringLength(1000,MinimumLength=1)] public string Reason {get;set;}="";
}
[JsonNumberHandling(JsonNumberHandling.Strict)]
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class RuntimeDecision
{
[JsonRequired]     [Required,AllowedValues("approve","revoke")] public string Decision {get;set;}="";
}
[JsonNumberHandling(JsonNumberHandling.Strict)]
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class RuntimeAcknowledgement
{
[JsonRequired]     public Guid MigrationId {get;set;}
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string ManifestSha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string PreviousBindingSha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string NewBindingSha256 {get;set;}="";
[JsonRequired]     [Required,RegularExpression("^[a-f0-9]{64}$")] public string PreservedStateSha256 {get;set;}="";
[JsonRequired]     [Range(0,int.MaxValue)] public int AttemptsBefore {get;set;}
[JsonRequired]     [Range(0,int.MaxValue)] public int AttemptsAfter {get;set;}
[JsonRequired]     [Range(1,100)] public int LifetimeLimitBefore {get;set;}
[JsonRequired]     [Range(1,100)] public int LifetimeLimitAfter {get;set;}
}

[JsonNumberHandling(JsonNumberHandling.Strict)]
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class UnappliedRuntimeRecovery
{
[JsonRequired] public Guid Id {get;set;}
[JsonRequired] [Required,RegularExpression("^[a-f0-9]{64}$")] public string ObservedBindingSha256 {get;set;}="";
[JsonRequired] [Required,RegularExpression("^[a-f0-9]{64}$")] public string PreservedStateSha256 {get;set;}="";
[JsonRequired] [Required,RegularExpression("^[a-f0-9]{64}$")] public string EvidenceSha256 {get;set;}="";
[JsonRequired] [Range(0,int.MaxValue)] public int ObservedAttempts {get;set;}
[JsonRequired] public DateTimeOffset ObservedAt {get;set;}
[JsonRequired] [AllowedValues(true)] public bool HostStopped {get;set;}
[JsonRequired] [AllowedValues(true)] public bool NoLocalRevision {get;set;}
[JsonRequired] [AllowedValues(true)] public bool NoMigrationJournal {get;set;}
[JsonRequired] [Required,StringLength(2000,MinimumLength=1)] public string Reason {get;set;}="";
}

public sealed class RuntimeJsonAttribute:Attribute,IAsyncResourceFilter
{
    public async Task OnResourceExecutionAsync(ResourceExecutingContext context,ResourceExecutionDelegate next)
    {
        var request=context.HttpContext.Request;
        if(HttpMethods.IsPost(request.Method)){
            request.EnableBuffering();
            try{
                using var doc=await JsonDocument.ParseAsync(request.Body,cancellationToken:context.HttpContext.RequestAborted);
                if(Duplicates(doc.RootElement)){context.Result=new BadRequestObjectResult(new ProblemDetails{Status=400,Title="Duplicate JSON properties are not accepted."});return;}
            }catch(JsonException){context.Result=new BadRequestObjectResult(new ProblemDetails{Status=400,Title="Invalid JSON."});return;}
            finally{request.Body.Position=0;}
        }
        await next();
    }
    static bool Duplicates(JsonElement e){
        if(e.ValueKind==JsonValueKind.Object){var seen=new HashSet<string>(StringComparer.OrdinalIgnoreCase);foreach(var p in e.EnumerateObject())if(!seen.Add(p.Name)||Duplicates(p.Value))return true;}
        if(e.ValueKind==JsonValueKind.Array)foreach(var x in e.EnumerateArray())if(Duplicates(x))return true;
        return false;
    }
}

[RuntimeJson]
[ApiController,Route("api/v1/provisioning/runtime-approvals")]
public sealed class RuntimeApprovalController(NpgsqlDataSource db):ControllerBase
{
    static readonly JsonSerializerOptions Json=new(JsonSerializerDefaults.Web);
    static string Write<T>(T value)=>JsonSerializer.Serialize(value,Json);
    static T Read<T>(string value)=>JsonSerializer.Deserialize<T>(value,Json)!;
    // The wire subset contains only ASCII enum/digest strings, integers and false.
    // Sorting recursively gives the same bytes as Python's compact sort_keys JSON.
    static string Canonical(JsonElement value)=>value.ValueKind switch {
        JsonValueKind.Object=>"{"+string.Join(",",value.EnumerateObject().OrderBy(p=>p.Name,StringComparer.Ordinal).Select(p=>Write(p.Name)+":"+Canonical(p.Value)))+"}",
        _=>value.GetRawText()
    };
    static string Hash(RuntimeManifest manifest)=>Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(Canonical(JsonSerializer.SerializeToElement(manifest,Json)))));
    sealed record Row(RuntimeProposal Spec,string Sha,string State,RuntimeAcknowledgement? Ack);
    static object Envelope(Row r)=>new {r.Spec.Id,r.Spec.AgentId,r.Spec.PlanId,r.Spec.RequestId,r.Spec.ExpectedPreviousId,r.Spec.PreviousBindingSha256,r.Spec.LegacyUnknownProvenance,r.Spec.Manifest,r.Spec.Reason,manifestSha256=r.Sha,state=r.State,acknowledgement=r.Ack};
    async Task<IActionResult> Run(Func<Task<object>> action)
    {try{return Ok(await action());}catch(ProvisioningDenied e){return Problem(statusCode:e.Status,title:e.Message);}}
    static NpgsqlCommand Command(NpgsqlConnection c,NpgsqlTransaction tx,string sql,params object[] values)
    {var q=new NpgsqlCommand(sql,c,tx);foreach(var v in values)q.Parameters.AddWithValue(v);return q;}
    static async Task<Row> Load(NpgsqlConnection c,NpgsqlTransaction tx,Guid id,CancellationToken ct)
    {
        await using var q=Command(c,tx,"SELECT spec::text,manifest_sha256,state,acknowledgement::text FROM agent_runtime_approvals WHERE id=$1",id);
        await using var r=await q.ExecuteReaderAsync(ct);
        if(!await r.ReadAsync(ct))throw new ProvisioningDenied(404,"No runtime revision.");
        return new(Read<RuntimeProposal>(r.GetString(0)),r.GetString(1),r.GetString(2),r.IsDBNull(3)?null:Read<RuntimeAcknowledgement>(r.GetString(3)));
    }
    static async Task Lock(NpgsqlConnection c,NpgsqlTransaction tx,string agent,CancellationToken ct)
    {
        await using var q=Command(c,tx,"SELECT id FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR UPDATE",agent);
        if(await q.ExecuteScalarAsync(ct) is null)throw new ProvisioningDenied(403,"An active approved agent is required.");
    }
    static async Task<Guid?> Head(NpgsqlConnection c,NpgsqlTransaction tx,string agent,CancellationToken ct)
    {await using var q=Command(c,tx,"SELECT revision_id FROM agent_runtime_heads WHERE agent_id=$1",agent);return await q.ExecuteScalarAsync(ct) is Guid id?id:null;}
    static async Task Event(NpgsqlConnection c,NpgsqlTransaction tx,Guid id,string actor,string kind,CancellationToken ct)
    {await using var q=Command(c,tx,"INSERT INTO agent_runtime_approval_events(revision_id,actor,event) VALUES($1,$2,$3)",id,actor,kind);await q.ExecuteNonQueryAsync(ct);}
    static async Task Enrollment(NpgsqlConnection c,NpgsqlTransaction tx,RuntimeProposal p,CancellationToken ct)
    {
        // Share the plan lock with cancellation, rather than trusting an earlier bootstrap read.
        await using var q=Command(c,tx,"SELECT spec::text FROM agent_team_plans WHERE id=$1 AND state='approved' FOR SHARE",p.PlanId);
        if(await q.ExecuteScalarAsync(ct) is not string spec)throw new ProvisioningDenied(409,"Enrollment plan is not approved.");
        var m=Read<TeamPlan>(spec).Members.SingleOrDefault(x=>x.AgentId==p.AgentId&&x.RequestId==p.RequestId&&!x.ReuseExisting);
        if(m is null)throw new ProvisioningDenied(409,"Revision must reference original enrollment, not a reuse roster.");
        await using var match=Command(c,tx,"SELECT EXISTS(SELECT 1 FROM agent_invites i JOIN agent_team_plans p ON p.created_by=i.provisioning_parent WHERE p.id=$1 AND i.provisioning_request=$2 AND i.redeemed_agent=$3)",p.PlanId,p.RequestId,p.AgentId);
        if(!(bool)(await match.ExecuteScalarAsync(ct))!)throw new ProvisioningDenied(409,"Identity does not match enrollment.");
        if(p.Manifest.Runtime!=m.Runtime || p.Manifest.EffectiveLimits.LifetimeTurns>m.MaxTurns || p.Manifest.EffectiveLimits.TurnTimeoutSeconds>m.TimeoutSeconds)
            throw new ProvisioningDenied(409,"Runtime limits exceed enrollment.");
    }
    static void Compatible(RuntimeProposal p,Row prior)
    {
        if(prior.State!="approved" || prior.Ack is null || p.PlanId!=prior.Spec.PlanId || p.RequestId!=prior.Spec.RequestId || p.PreviousBindingSha256!=prior.Ack.NewBindingSha256 || p.LegacyUnknownProvenance)
            throw new ProvisioningDenied(409,"Previous acknowledged revision does not match.");
        SameScope(p,prior.Spec);
    }
    static void SameScope(RuntimeProposal p,RuntimeProposal prior)
    {
        var a=p.Manifest;var b=prior.Manifest;
        if(p.PlanId!=prior.PlanId || p.RequestId!=prior.RequestId)
            throw new ProvisioningDenied(409,"Original enrollment cannot change through recovery.");
        if(a.ModelSha256!=b.ModelSha256 || a.WorkspaceIdentitySha256!=b.WorkspaceIdentitySha256 || a.CapabilitiesSha256!=b.CapabilitiesSha256 || a.Runtime!=b.Runtime || a.Backend!=b.Backend)
            throw new ProvisioningDenied(409,"Scope, model and capabilities cannot change through runtime reapproval.");
        var x=a.EffectiveLimits;var y=b.EffectiveLimits;
        if(x.LifetimeTurns!=y.LifetimeTurns || x.ModelCallsPerTurn>y.ModelCallsPerTurn || x.ToolCallsPerTurn>y.ToolCallsPerTurn || x.OutputTokensPerTurn>y.OutputTokensPerTurn || x.TurnTimeoutSeconds>y.TurnTimeoutSeconds || x.HostLifetimeSeconds>y.HostLifetimeSeconds)
            throw new ProvisioningDenied(409,"Runtime reapproval cannot increase allowances or change the lifetime limit.");
    }
    static async Task<(Row Prior,UnappliedRuntimeRecovery Evidence)?> Recovery(NpgsqlConnection c,NpgsqlTransaction tx,string agent,CancellationToken ct)
    {
        Guid revision;string spec;
        await using(var q=Command(c,tx,"SELECT revision_id,spec::text FROM agent_runtime_first_recoveries WHERE agent_id=$1 ORDER BY sequence DESC LIMIT 1",agent)){
            await using var r=await q.ExecuteReaderAsync(ct);if(!await r.ReadAsync(ct))return null;
            revision=r.GetGuid(0);spec=r.GetString(1);
        }
        return (await Load(c,tx,revision,ct),Read<UnappliedRuntimeRecovery>(spec));
    }
    static async Task RecoveredScope(NpgsqlConnection c,NpgsqlTransaction tx,RuntimeProposal p,CancellationToken ct)
    {
        if(await Recovery(c,tx,p.AgentId,ct) is {} recovered){
            SameScope(p,recovered.Prior.Spec);
            if(!p.LegacyUnknownProvenance || p.PreviousBindingSha256!=recovered.Evidence.ObservedBindingSha256)
                throw new ProvisioningDenied(409,"Recovered first revision must retain the reviewed original binding.");
        }
    }
    // These actions have transactional DB effects only. Check after ALL resource waits/writes,
    // immediately before commit (or a replay return); failure disposes and rolls back the transaction.
    // Taking account/session locks before later agent locks can invert another writer's lock order.
    async Task RequireAdmin(NpgsqlConnection c,NpgsqlTransaction tx,CancellationToken ct)
    {
        if(!await LiveAuthority.AdminAsync(c,tx,HttpContext.Caller(),ct))
            throw new ProvisioningDenied(403,"An active administrator session is required.");
    }
    [HttpPost("{id:guid}/recover-unapplied"),AdminOnly]
    public Task<IActionResult> RecoverUnapplied(Guid id,UnappliedRuntimeRecovery input,CancellationToken ct)=>Run(async()=>{
        if(input.Id==Guid.Empty || string.IsNullOrWhiteSpace(input.Reason))throw new ProvisioningDenied(400,"Recovery ID and reason required.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var initial=await Load(c,tx,id,ct);
        // Match the allowance writer's plan-then-agent order. Otherwise an
        // unknown-history baseline could commit between our absence check and clear.
        await using(var gate=Command(c,tx,"SELECT pg_advisory_xact_lock(hashtextextended($1,0))","execution-allowance:"+initial.Spec.PlanId))await gate.ExecuteNonQueryAsync(ct);
        await Lock(c,tx,initial.Spec.AgentId,ct);var row=await Load(c,tx,id,ct);
        // An exact retry is an accounting receipt, not a second head mutation. It
        // must remain harmless even after a replacement was approved or migrated.
        await using(var prior=Command(c,tx,"SELECT revision_id,spec::text FROM agent_runtime_first_recoveries WHERE id=$1 OR revision_id=$2",input.Id,id)){
            await using var r=await prior.ExecuteReaderAsync(ct);
            if(await r.ReadAsync(ct)){
                if(r.GetGuid(0)!=id || Write(Read<UnappliedRuntimeRecovery>(r.GetString(1)))!=Write(input))throw new ProvisioningDenied(409,"Recovery already records different evidence.");
                await r.DisposeAsync();
                await RequireAdmin(c,tx,ct);
                return new{schemaVersion=1,revisionId=id,recovery=input,replayed=true,executionAuthorized=false};
            }
        }
        if(input.ObservedAt>DateTimeOffset.UtcNow || input.ObservedAt<DateTimeOffset.UtcNow.AddMinutes(-15))throw new ProvisioningDenied(409,"Fresh stopped-host evidence required.");
        if(await Head(c,tx,row.Spec.AgentId,ct)!=id || row.State!="revoked" || row.Ack is not null || row.Spec.ExpectedPreviousId is not null)
            throw new ProvisioningDenied(409,"Only the current revoked unapplied first revision can be recovered.");
        await Enrollment(c,tx,row.Spec,ct);
        if(input.ObservedBindingSha256!=row.Spec.PreviousBindingSha256)throw new ProvisioningDenied(409,"Observed state is not the original binding.");
        await using(var used=Command(c,tx,"SELECT EXISTS(SELECT 1 FROM agent_runtime_approvals WHERE agent_id=$1 AND acknowledgement IS NOT NULL) OR EXISTS(SELECT 1 FROM execution_allowance_baselines WHERE plan_id=$2)",row.Spec.AgentId,row.Spec.PlanId))
            if((bool)(await used.ExecuteScalarAsync(ct))!)throw new ProvisioningDenied(409,"Acknowledged or allowance-reviewed history needs a separate recovery protocol.");
        if(await Recovery(c,tx,row.Spec.AgentId,ct) is {} previous && (input.ObservedAttempts!=previous.Evidence.ObservedAttempts || input.PreservedStateSha256!=previous.Evidence.PreservedStateSha256))
            throw new ProvisioningDenied(409,"Recovery cannot rewrite previously reviewed history.");
        await using(var insert=Command(c,tx,"INSERT INTO agent_runtime_first_recoveries(id,revision_id,agent_id,spec,actor) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING",input.Id,id,row.Spec.AgentId,Write(input),HttpContext.Caller().AuditActor))if(await insert.ExecuteNonQueryAsync(ct)!=1)throw new ProvisioningDenied(409,"Recovery ID concurrently reserved.");
        await using(var clear=Command(c,tx,"DELETE FROM agent_runtime_heads WHERE agent_id=$1 AND revision_id=$2",row.Spec.AgentId,id))
            if(await clear.ExecuteNonQueryAsync(ct)!=1)throw new ProvisioningDenied(409,"Current revision changed.");
        await Event(c,tx,id,HttpContext.Caller().AuditActor,"unapplied-first-recovery-reviewed",ct);
        await RequireAdmin(c,tx,ct);await tx.CommitAsync(ct);
        return new{schemaVersion=1,revisionId=id,recovery=input,replayed=false,executionAuthorized=false};
    });
    string Agent(){var c=HttpContext.Caller();if(c.AgentId is not {} id||c.Access!=BoardAccess.Full)throw new ProvisioningDenied(403,"Use the recruited full identity.");return id;}

    [HttpPost,AdminOnly]
    public Task<IActionResult> Create(RuntimeProposal p,CancellationToken ct)=>Run(async()=>{
        if(p.Id==Guid.Empty||p.PlanId==Guid.Empty||p.RequestId==Guid.Empty||p.ExpectedPreviousId==Guid.Empty||string.IsNullOrWhiteSpace(p.Reason))throw new ProvisioningDenied(400,"Nonempty IDs and review reason required.");
        if(p.ExpectedPreviousId is null&&!p.LegacyUnknownProvenance)throw new ProvisioningDenied(400,"First revision must explicitly acknowledge unknown legacy provenance.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        await Lock(c,tx,p.AgentId,ct);await Enrollment(c,tx,p,ct);
        await using(var exists=Command(c,tx,"SELECT EXISTS(SELECT 1 FROM agent_runtime_approvals WHERE id=$1)",p.Id))
        if((bool)(await exists.ExecuteScalarAsync(ct))!){var old=await Load(c,tx,p.Id,ct);if(Write(old.Spec)!=Write(p))throw new ProvisioningDenied(409,"Revision ID has different immutable content.");await RequireAdmin(c,tx,ct);return Envelope(old);}
        if(await Head(c,tx,p.AgentId,ct)!=p.ExpectedPreviousId)throw new ProvisioningDenied(409,"Current revision changed; review it first.");
        if(p.ExpectedPreviousId is Guid prior)Compatible(p,await Load(c,tx,prior,ct));
        else await RecoveredScope(c,tx,p,ct);
        var sha=Hash(p.Manifest);
        await using(var q=Command(c,tx,"INSERT INTO agent_runtime_approvals(id,agent_id,spec,manifest_sha256,proposed_by) VALUES($1,$2,$3::jsonb,$4,$5) ON CONFLICT DO NOTHING",p.Id,p.AgentId,Write(p),sha,HttpContext.Caller().AuditActor))if(await q.ExecuteNonQueryAsync(ct)!=1)throw new ProvisioningDenied(409,"Revision ID was concurrently reserved.");
        await Event(c,tx,p.Id,HttpContext.Caller().AuditActor,"proposed",ct);await RequireAdmin(c,tx,ct);await tx.CommitAsync(ct);
        return Envelope(new(p,sha,"proposed",null));
    });
    [HttpPost("{id:guid}/decision"),AdminOnly]
    public Task<IActionResult> Decide(Guid id,RuntimeDecision input,CancellationToken ct)=>Run(async()=>{
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var initial=await Load(c,tx,id,ct);await Lock(c,tx,initial.Spec.AgentId,ct);var row=await Load(c,tx,id,ct);
        if(input.Decision=="approve"){
            await Enrollment(c,tx,row.Spec,ct);
            var head=await Head(c,tx,row.Spec.AgentId,ct);
            if(row.State=="approved"&&head==id){await RequireAdmin(c,tx,ct);return Envelope(row);}
            if(row.State!="proposed"||head!=row.Spec.ExpectedPreviousId)throw new ProvisioningDenied(409,"Revision is no longer eligible for approval.");
            if(head is Guid prior){Compatible(row.Spec,await Load(c,tx,prior,ct));await using var old=Command(c,tx,"UPDATE agent_runtime_approvals SET state='superseded',updated_at=now() WHERE id=$1",prior);await old.ExecuteNonQueryAsync(ct);}
            if(head is null)await RecoveredScope(c,tx,row.Spec,ct);
            await using var set=Command(c,tx,"INSERT INTO agent_runtime_heads(agent_id,revision_id) VALUES($1,$2) ON CONFLICT(agent_id) DO UPDATE SET revision_id=excluded.revision_id",row.Spec.AgentId,id);await set.ExecuteNonQueryAsync(ct);
        }else if(row.State=="revoked"){await RequireAdmin(c,tx,ct);return Envelope(row);}
        var state=input.Decision=="approve"?"approved":"revoked";
        await using(var q=Command(c,tx,"UPDATE agent_runtime_approvals SET state=$2,decided_by=$3,updated_at=now() WHERE id=$1",id,state,HttpContext.Caller().AuditActor))await q.ExecuteNonQueryAsync(ct);
        await Event(c,tx,id,HttpContext.Caller().AuditActor,state,ct);await RequireAdmin(c,tx,ct);await tx.CommitAsync(ct);return Envelope(row with{State=state});
    });
    [HttpGet("current")]
    public Task<IActionResult> Current(CancellationToken ct)=>Run(async()=>{
        var agent=Agent();await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);await Lock(c,tx,agent,ct);
        var id=await Head(c,tx,agent,ct)??throw new ProvisioningDenied(404,"No approved runtime revision.");var row=await Load(c,tx,id,ct);
        if(row.State!="approved")throw new ProvisioningDenied(409,"Current runtime revision is revoked.");await Enrollment(c,tx,row.Spec,ct);return Envelope(row);
    });
    [HttpGet("history")]
    public Task<IActionResult> History([FromQuery]string agentId,CancellationToken ct)=>Run(async()=>{
        if(!HttpContext.Caller().IsAdmin&&Agent()!=agentId)throw new ProvisioningDenied(403,"Only your runtime history is available.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var ids=new List<Guid>();await using(var q=Command(c,tx,"SELECT id FROM agent_runtime_approvals WHERE agent_id=$1 ORDER BY created_at DESC LIMIT 100",agentId)){await using var r=await q.ExecuteReaderAsync(ct);while(await r.ReadAsync(ct))ids.Add(r.GetGuid(0));}
        var rows=new List<object>();foreach(var id in ids)rows.Add(Envelope(await Load(c,tx,id,ct)));return rows;
    });
    [HttpGet("{id:guid}/events")]
    public Task<IActionResult> Events(Guid id,CancellationToken ct)=>Run(async()=>{
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);var row=await Load(c,tx,id,ct);
        if(!HttpContext.Caller().IsAdmin&&Agent()!=row.Spec.AgentId)throw new ProvisioningDenied(403,"Only your runtime review history is available.");
        await using var q=Command(c,tx,"SELECT actor,event,occurred_at FROM agent_runtime_approval_events WHERE revision_id=$1 ORDER BY id LIMIT 100",id);
        await using var r=await q.ExecuteReaderAsync(ct);var rows=new List<object>();while(await r.ReadAsync(ct))rows.Add(new{actor=r.GetString(0),kind=r.GetString(1),occurredAt=r.GetDateTime(2)});return rows;
    });
    [HttpPost("{id:guid}/ack")]
    public Task<IActionResult> Acknowledge(Guid id,RuntimeAcknowledgement ack,CancellationToken ct)=>Run(async()=>{
        var agent=Agent();await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);await Lock(c,tx,agent,ct);
        var row=await Load(c,tx,id,ct);
        if(row.Spec.AgentId!=agent)throw new ProvisioningDenied(403,"Revision belongs to another identity.");
        if(row.State!="approved"||await Head(c,tx,agent,ct)!=id)throw new ProvisioningDenied(409,"Revision is not current and approved.");
        await Enrollment(c,tx,row.Spec,ct);
        if(ack.MigrationId==Guid.Empty||ack.ManifestSha256!=row.Sha||ack.PreviousBindingSha256!=row.Spec.PreviousBindingSha256||ack.AttemptsBefore!=ack.AttemptsAfter||ack.LifetimeLimitBefore!=ack.LifetimeLimitAfter||ack.LifetimeLimitAfter!=row.Spec.Manifest.EffectiveLimits.LifetimeTurns)
            throw new ProvisioningDenied(409,"Acknowledgement must preserve counters and match the exact revision.");
        if(row.Spec.ExpectedPreviousId is Guid previous){var prior=await Load(c,tx,previous,ct);if(prior.Ack is null||ack.AttemptsBefore<prior.Ack.AttemptsAfter)throw new ProvisioningDenied(409,"Consumed attempts cannot decrease across revisions.");}
        if(row.Spec.ExpectedPreviousId is null && await Recovery(c,tx,agent,ct) is {} recovered &&
            (ack.AttemptsBefore!=recovered.Evidence.ObservedAttempts || ack.PreservedStateSha256!=recovered.Evidence.PreservedStateSha256))
            throw new ProvisioningDenied(409,"Acknowledgement must preserve the operator-reviewed recovery history.");
        await using(var reused=Command(c,tx,"SELECT EXISTS(SELECT 1 FROM agent_runtime_approvals WHERE agent_id=$1 AND id<>$2 AND acknowledgement->>'migrationId'=$3)",agent,id,ack.MigrationId.ToString()))
            if((bool)(await reused.ExecuteScalarAsync(ct))!)throw new ProvisioningDenied(409,"Migration ID already belongs to another revision.");
        if(row.Ack is not null){if(Write(row.Ack)!=Write(ack))throw new ProvisioningDenied(409,"Acknowledgement already records different evidence.");return Envelope(row);}
        await using(var q=Command(c,tx,"UPDATE agent_runtime_approvals SET acknowledgement=$2::jsonb,updated_at=now() WHERE id=$1",id,Write(ack)))await q.ExecuteNonQueryAsync(ct);
        await Event(c,tx,id,agent,"host-acknowledged-self-report",ct);await tx.CommitAsync(ct);return Envelope(row with{Ack=ack});
    });
}
