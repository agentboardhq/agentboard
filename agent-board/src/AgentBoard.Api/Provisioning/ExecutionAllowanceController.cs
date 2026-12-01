using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Provisioning;

[JsonNumberHandling(JsonNumberHandling.Strict), JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class AllowanceMember
{
    [JsonRequired, Required, StringLength(80)] public string AgentId { get; set; } = "";
    [JsonRequired] public Guid RequestId { get; set; }
    [JsonRequired] public Guid? RuntimeRevisionId { get; set; }
    [JsonRequired, Range(0,1000000)] public int ConsumedFloor { get; set; }
    [JsonRequired] public bool UnknownHistory { get; set; }
    [JsonRequired, Required, RegularExpression("^[a-f0-9]{64}$")] public string StateSha256 { get; set; } = "";
    [JsonRequired, Range(0,long.MaxValue)] public long SourceCutoverId { get; set; }
}
[JsonNumberHandling(JsonNumberHandling.Strict), JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class AllowanceBaseline
{
    [JsonRequired] public Guid Id { get; set; }
    [JsonRequired] public Guid PlanId { get; set; }
    [JsonRequired, Required, StringLength(1000,MinimumLength=1)] public string Reason { get; set; } = "";
    [JsonRequired, Required, MinLength(1), MaxLength(12)] public AllowanceMember[] Members { get; set; } = [];
}
[JsonNumberHandling(JsonNumberHandling.Strict), JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class AllowanceGrant
{
    [JsonRequired] public Guid Id { get; set; }
    [JsonRequired] public Guid PlanId { get; set; }
    [JsonRequired, Required, StringLength(80)] public string AgentId { get; set; } = "";
    [JsonRequired] public Guid RequestId { get; set; }
    [JsonRequired] public Guid RuntimeRevisionId { get; set; }
    [JsonRequired, Range(1,long.MaxValue)] public long ExpectedVersion { get; set; }
    [JsonRequired, Range(1,100)] public int AdditionalTurns { get; set; }
    [JsonRequired, Range(0,100)] public int AdditionalTeamTurns { get; set; }
    [JsonRequired, JsonConverter(typeof(AllowanceUtcConverter))] public DateTimeOffset ExpiresAt { get; set; }
    [JsonRequired, Required, MinLength(1), MaxLength(100)] public long[] AllowedTaskIds { get; set; } = [];
    [JsonRequired, Required, StringLength(1000,MinimumLength=1)] public string Reason { get; set; } = "";
}
[JsonNumberHandling(JsonNumberHandling.Strict), JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class AllowanceReservation
{
    [JsonRequired] public Guid Id { get; set; }
    [JsonRequired] public Guid GrantId { get; set; }
    [JsonRequired] public Guid RuntimeRevisionId { get; set; }
    [JsonRequired, Range(1,long.MaxValue)] public long SourceRequestId { get; set; }
    [JsonRequired, Range(1,long.MaxValue)] public long TaskId { get; set; }
    [JsonRequired] public Guid AttemptId { get; set; }
}

public sealed class AllowanceUtcConverter : JsonConverter<DateTimeOffset>
{
    public override DateTimeOffset Read(ref Utf8JsonReader reader,Type type,JsonSerializerOptions options)
    {
        if(reader.TokenType!=JsonTokenType.String) throw new JsonException("UTC timestamp required.");
        var text=reader.GetString();
        if(text is null || !System.Text.RegularExpressions.Regex.IsMatch(text,@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?Z$")
            || !DateTimeOffset.TryParse(text,System.Globalization.CultureInfo.InvariantCulture,System.Globalization.DateTimeStyles.AssumeUniversal,out var value))
            throw new JsonException("Timestamp must be ISO8601 UTC with Z.");
        return value;
    }
    public override void Write(Utf8JsonWriter writer,DateTimeOffset value,JsonSerializerOptions options)
        => writer.WriteStringValue(value.UtcDateTime.ToString("O",System.Globalization.CultureInfo.InvariantCulture));
}

/// <summary>
/// Extra turns are an independent authority. The original runtime manifest and the
/// listener's historical attempts are evidence, never mutable budget configuration.
/// </summary>
[RuntimeJson, ApiController, Route("api/v1/provisioning/execution-allowances")]
public sealed class ExecutionAllowanceController(NpgsqlDataSource db, WorkGiverStore workGivers) : ControllerBase
{
    static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    static string Write<T>(T value) => JsonSerializer.Serialize(value,Json);
    static T Read<T>(string value) => JsonSerializer.Deserialize<T>(value,Json)!;
    sealed record Baseline(AllowanceBaseline Spec,long Version,int OriginalTeamTurns,long OriginalCommittedTurns);
    sealed record Grant(AllowanceGrant Spec,string State,int AllocatedSlack,bool EverApproved);
    static NpgsqlCommand Q(NpgsqlConnection c,NpgsqlTransaction tx,string sql,params object[] values)
    {
        var q = new NpgsqlCommand(sql,c,tx);
        foreach(var value in values) q.Parameters.AddWithValue(value);
        return q;
    }
    async Task<IActionResult> Run(Func<Task<object>> action)
    {
        try { return Ok(await action()); }
        catch(ProvisioningDenied e) { return Problem(statusCode:e.Status,title:e.Message); }
        catch(PostgresException e) when(e.SqlState=="23505") { return Problem(statusCode:409,title:"An immutable identity or request is already recorded."); }
    }
    static void Require(bool condition,string message,int status=409) { if(!condition) throw new ProvisioningDenied(status,message); }
    string Agent()
    {
        var caller=HttpContext.Caller();
        if(caller.AgentId is not {} id || caller.Access!=BoardAccess.Full) throw new ProvisioningDenied(403,"Use the recruited full agent identity.");
        return id;
    }
    // A plan-scoped advisory lock also serializes creation before a ledger row exists.
    // The enrollment row uses SHARE, compatible with runtime-v1's agent-then-plan reads.
    static async Task<TeamPlan> LockPlan(NpgsqlConnection c,NpgsqlTransaction tx,Guid id,CancellationToken ct,bool active=true)
    {
        await using(var l=Q(c,tx,"SELECT pg_advisory_xact_lock(hashtextextended($1,0))","execution-allowance:"+id)) await l.ExecuteNonQueryAsync(ct);
        await using var q=Q(c,tx,"SELECT spec::text,state FROM agent_team_plans WHERE id=$1 FOR SHARE",id);
        await using var r=await q.ExecuteReaderAsync(ct);
        Require(await r.ReadAsync(ct),"Original enrollment plan not found.",404);
        Require(!active || r.GetString(1)=="approved","Enrollment plan is not approved.");
        return Read<TeamPlan>(r.GetString(0));
    }
    static async Task<Baseline> LoadBaseline(NpgsqlConnection c,NpgsqlTransaction tx,Guid plan,CancellationToken ct)
    {
        await using var q=Q(c,tx,"SELECT spec::text,ledger_version,original_team_turns,original_committed_turns FROM execution_allowance_baselines WHERE plan_id=$1",plan);
        await using var r=await q.ExecuteReaderAsync(ct);
        Require(await r.ReadAsync(ct),"No reviewed allowance baseline.",404);
        return new(Read<AllowanceBaseline>(r.GetString(0)),r.GetInt64(1),r.GetInt32(2),r.GetInt64(3));
    }
    static async Task<Grant> LoadGrant(NpgsqlConnection c,NpgsqlTransaction tx,Guid id,CancellationToken ct)
    {
        await using var q=Q(c,tx,"SELECT spec::text,state,allocated_slack,ever_approved FROM execution_allowance_grants WHERE id=$1",id);
        await using var r=await q.ExecuteReaderAsync(ct);
        Require(await r.ReadAsync(ct),"No allowance grant.",404);
        return new(Read<AllowanceGrant>(r.GetString(0)),r.GetString(1),r.GetInt32(2),r.GetBoolean(3));
    }
    static async Task<EventResult> Event(NpgsqlConnection c,NpgsqlTransaction tx,Guid plan,Guid subject,string actor,string kind,CancellationToken ct)
    {
        await using(var q=Q(c,tx,"INSERT INTO execution_allowance_events(plan_id,subject_id,actor,kind) VALUES($1,$2,$3,$4)",plan,subject,actor,kind)) await q.ExecuteNonQueryAsync(ct);
        await using var bump=Q(c,tx,"UPDATE execution_allowance_baselines SET ledger_version=ledger_version+1 WHERE plan_id=$1 RETURNING ledger_version",plan);
        return new((long)(await bump.ExecuteScalarAsync(ct))!);
    }
    sealed record EventResult(long LedgerVersion);
    static async Task<RuntimeAcknowledgement> Runtime(NpgsqlConnection c,NpgsqlTransaction tx,string agent,Guid plan,Guid request,Guid revision,CancellationToken ct)
    {
        await using(var lockAgent=Q(c,tx,"SELECT id FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR UPDATE",agent))
            Require(await lockAgent.ExecuteScalarAsync(ct) is not null,"Active approved agent required.",403);
        await using(var enrolled=Q(c,tx,"SELECT EXISTS(SELECT 1 FROM agent_invites i JOIN agent_team_plans p ON p.created_by=i.provisioning_parent WHERE p.id=$1 AND i.provisioning_request=$2 AND i.redeemed_agent=$3)",plan,request,agent))
            Require((bool)(await enrolled.ExecuteScalarAsync(ct))!,"Original redeemed enrollment does not match.");
        await using var q=Q(c,tx,"SELECT r.spec::text,r.acknowledgement::text FROM agent_runtime_heads h JOIN agent_runtime_approvals r ON r.id=h.revision_id WHERE h.agent_id=$1 AND h.revision_id=$2 AND r.state='approved'",agent,revision);
        await using var reader=await q.ExecuteReaderAsync(ct);
        Require(await reader.ReadAsync(ct) && !reader.IsDBNull(1),"Current acknowledged runtime revision required.");
        var spec=Read<RuntimeProposal>(reader.GetString(0));
        Require(spec.AgentId==agent && spec.PlanId==plan && spec.RequestId==request,"Runtime enrollment mismatch.");
        return Read<RuntimeAcknowledgement>(reader.GetString(1));
    }
    static object Envelope(Grant g) => new {schemaVersion=1,grant=g.Spec,state=g.State,allocatedSlack=g.AllocatedSlack,everApproved=g.EverApproved};
    static AllowanceMember Member(Baseline b,string agent,Guid request)
    {
        var m=b.Spec.Members.SingleOrDefault(m=>m.AgentId==agent && m.RequestId==request);
        Require(m is not null,"Identity is not in the reviewed original roster.");
        return m!;
    }
    static async Task ValidateGrant(NpgsqlConnection c,NpgsqlTransaction tx,Baseline b,AllowanceGrant p,CancellationToken ct)
    {
        Require(b.OriginalCommittedTurns<=b.OriginalTeamTurns,"Historical team commitments exceed its ceiling; a separate reviewed adjustment is required.");
        var m=Member(b,p.AgentId,p.RequestId);
        Require(!m.UnknownHistory,"Unknown history needs a separate recovery protocol.");
        var ack=await Runtime(c,tx,p.AgentId,p.PlanId,p.RequestId,p.RuntimeRevisionId,ct);
        Require(ack.AttemptsAfter>=m.ConsumedFloor,"Runtime acknowledgement is below the reviewed historical floor.");
        Require(p.ExpiresAt.Offset==TimeSpan.Zero && p.ExpiresAt> DateTimeOffset.UtcNow && p.ExpiresAt<=DateTimeOffset.UtcNow.AddDays(30),"Grant expiry must be in the next 30 days.");
        await using var planQuery=Q(c,tx,"SELECT spec::text FROM agent_team_plans WHERE id=$1",p.PlanId);
        var original=Read<TeamPlan>((string)(await planQuery.ExecuteScalarAsync(ct))!).Members.Single(x=>x.AgentId==p.AgentId && x.RequestId==p.RequestId && !x.ReuseExisting);
        await using var tasks=Q(c,tx,"SELECT count(*) FROM tasks t JOIN channels ch ON ch.name=t.channel WHERE t.id=ANY($1) AND ch.project_id=$2",p.AllowedTaskIds,original.Project);
        Require((long)(await tasks.ExecuteScalarAsync(ct))! == p.AllowedTaskIds.Length,"A named task does not exist.");
    }
    static async Task<long> Charged(NpgsqlConnection c,NpgsqlTransaction tx,Guid grant,CancellationToken ct)
    {
        await using var q=Q(c,tx,"SELECT count(*) FROM execution_allowance_reservations WHERE grant_id=$1",grant);
        return (long)(await q.ExecuteScalarAsync(ct))!;
    }
    // These actions have transactional DB effects only. Check after ALL resource waits/writes,
    // immediately before commit (or a replay return); failure disposes and rolls back the transaction.
    // Taking account/session locks before later agent locks can invert another writer's lock order.
    async Task RequireAdmin(NpgsqlConnection c,NpgsqlTransaction tx,CancellationToken ct)
    {
        if(!await LiveAuthority.AdminAsync(c,tx,HttpContext.Caller(),ct))
            throw new ProvisioningDenied(403,"An active administrator session is required.");
    }
    [HttpPost("baselines"),AdminOnly]
    public Task<IActionResult> BaselineCreate(AllowanceBaseline input,CancellationToken ct)=>Run(async()=>{
        Require(input.Id!=Guid.Empty && input.PlanId!=Guid.Empty && !string.IsNullOrWhiteSpace(input.Reason),"Nonempty IDs and reason required.",400);
        Require(input.Members.All(m=>m is not null && m.RequestId!=Guid.Empty && m.RuntimeRevisionId!=Guid.Empty) && input.Members.Select(m=>m.AgentId).Distinct().Count()==input.Members.Length,"Distinct valid members required.",400);
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var plan=await LockPlan(c,tx,input.PlanId,ct);
        await using(var exists=Q(c,tx,"SELECT EXISTS(SELECT 1 FROM execution_allowance_baselines WHERE plan_id=$1)",input.PlanId))
        if((bool)(await exists.ExecuteScalarAsync(ct))!){var previous=await LoadBaseline(c,tx,input.PlanId,ct);Require(Write(previous.Spec)==Write(input),"Immutable baseline already exists.");await RequireAdmin(c,tx,ct);return new{schemaVersion=1,baseline=previous.Spec,ledgerVersion=previous.Version};}
        var roster=plan.Members.Where(m=>!m.ReuseExisting).ToArray();
        Require(roster.Length==input.Members.Length,"Baseline must cover every original non-reuse plan member.");
        long committed=0;
        foreach(var m in input.Members.OrderBy(m=>m.AgentId,StringComparer.Ordinal)){
            var enrolled=roster.SingleOrDefault(x=>x.AgentId==m.AgentId && x.RequestId==m.RequestId);
            Require(enrolled is not null,"Baseline roster is not the original enrollment.");
            if(m.UnknownHistory) Require(m.ConsumedFloor>=enrolled!.MaxTurns && m.RuntimeRevisionId is null,"Unknown history conservatively charges original allowance and has no trusted revision.");
            else {
                Require(m.RuntimeRevisionId is not null,"Known state needs an acknowledged revision.");
                var ack=await Runtime(c,tx,m.AgentId,input.PlanId,m.RequestId,m.RuntimeRevisionId!.Value,ct);
                Require(m.ConsumedFloor==ack.AttemptsAfter && m.StateSha256==ack.PreservedStateSha256,"Baseline must match acknowledged consumption and state evidence.");
            }
            committed+=Math.Max(enrolled!.MaxTurns,m.ConsumedFloor);
        }
        await using(var q=Q(c,tx,"INSERT INTO execution_allowance_baselines(plan_id,id,spec,original_team_turns,original_committed_turns,actor) VALUES($1,$2,$3::jsonb,$4,$5,$6)",input.PlanId,input.Id,Write(input),plan.MaxTeamTurns,committed,HttpContext.Caller().AuditActor)) await q.ExecuteNonQueryAsync(ct);
        await using(var e=Q(c,tx,"INSERT INTO execution_allowance_events(plan_id,subject_id,actor,kind) VALUES($1,$2,$3,'baseline-reviewed')",input.PlanId,input.Id,HttpContext.Caller().AuditActor)) await e.ExecuteNonQueryAsync(ct);
        await RequireAdmin(c,tx,ct);await tx.CommitAsync(ct);return new{schemaVersion=1,baseline=input,ledgerVersion=1};
    });
    [HttpPost("grants"),AdminOnly]
    public Task<IActionResult> GrantCreate(AllowanceGrant p,CancellationToken ct)=>Run(async()=>{
        Require(p.Id!=Guid.Empty && p.PlanId!=Guid.Empty && p.RequestId!=Guid.Empty && p.RuntimeRevisionId!=Guid.Empty && !string.IsNullOrWhiteSpace(p.Reason),"Nonempty IDs and reason required.",400);
        Require(p.AdditionalTeamTurns<=p.AdditionalTurns && p.AllowedTaskIds.All(x=>x>0) && p.AllowedTaskIds.Distinct().Count()==p.AllowedTaskIds.Length,"Invalid team addition or duplicate task IDs.",400);
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        await LockPlan(c,tx,p.PlanId,ct);var b=await LoadBaseline(c,tx,p.PlanId,ct);
        await using(var exists=Q(c,tx,"SELECT EXISTS(SELECT 1 FROM execution_allowance_grants WHERE id=$1)",p.Id))
        if((bool)(await exists.ExecuteScalarAsync(ct))!){var old=await LoadGrant(c,tx,p.Id,ct);Require(Write(old.Spec)==Write(p),"Grant ID has different content.");await RequireAdmin(c,tx,ct);return Envelope(old);}
        Require(b.Version==p.ExpectedVersion,"Ledger version changed; review current counters.");
        await ValidateGrant(c,tx,b,p,ct);
        await using(var q=Q(c,tx,"INSERT INTO execution_allowance_grants(id,plan_id,agent_id,spec) VALUES($1,$2,$3,$4::jsonb)",p.Id,p.PlanId,p.AgentId,Write(p)))await q.ExecuteNonQueryAsync(ct);
        // Proposal audit does not consume a version: concurrent proposals may coexist,
        // but only the first exact-version approval can allocate capacity.
        await using(var e=Q(c,tx,"INSERT INTO execution_allowance_events(plan_id,subject_id,actor,kind) VALUES($1,$2,$3,'grant-proposed')",p.PlanId,p.Id,HttpContext.Caller().AuditActor))await e.ExecuteNonQueryAsync(ct);
        await RequireAdmin(c,tx,ct);await tx.CommitAsync(ct);return Envelope(new(p,"proposed",0,false));
    });
    [HttpPost("grants/{id:guid}/decision"),AdminOnly]
    public Task<IActionResult> Decision(Guid id,RuntimeDecision input,CancellationToken ct)=>Run(async()=>{
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var initial=await LoadGrant(c,tx,id,ct);await LockPlan(c,tx,initial.Spec.PlanId,ct,input.Decision=="approve");
        var g=await LoadGrant(c,tx,id,ct);var p=g.Spec;var b=await LoadBaseline(c,tx,p.PlanId,ct);
        if(input.Decision=="revoke" && g.State=="revoked"){await RequireAdmin(c,tx,ct);return Envelope(g);}
        if(input.Decision=="approve"){
            if(g.State=="approved"){await RequireAdmin(c,tx,ct);return Envelope(g);}
            Require(g.State=="proposed" && b.Version==p.ExpectedVersion,"Grant or ledger changed; a new reviewed proposal is required.");
            await ValidateGrant(c,tx,b,p,ct);
            await using var used=Q(c,tx,"SELECT COALESCE(sum(allocated_slack),0)::bigint FROM execution_allowance_grants WHERE plan_id=$1 AND ever_approved",p.PlanId);
            var slack=Math.Max(0,b.OriginalTeamTurns-b.OriginalCommittedTurns-(long)(await used.ExecuteScalarAsync(ct))!);
            var needed=p.AdditionalTurns-p.AdditionalTeamTurns;
            Require(needed<=slack,"Insufficient unassigned team capacity; explicitly review a team addition.");
            g=g with{State="approved",AllocatedSlack=needed,EverApproved=true};
        } else g=g with{State="revoked"};
        await using(var q=Q(c,tx,"UPDATE execution_allowance_grants SET state=$2,allocated_slack=$3,ever_approved=$4 WHERE id=$1",id,g.State,g.AllocatedSlack,g.EverApproved))await q.ExecuteNonQueryAsync(ct);
        await Event(c,tx,p.PlanId,id,HttpContext.Caller().AuditActor,"grant-"+g.State,ct);
        await RequireAdmin(c,tx,ct);await tx.CommitAsync(ct);return Envelope(g);
    });
    [HttpGet("grants/{id:guid}/availability")]
    public Task<IActionResult> Availability(Guid id,CancellationToken ct)=>Run(async()=>{
        var agent=Agent();await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var first=await LoadGrant(c,tx,id,ct);Require(first.Spec.AgentId==agent,"Grant belongs to another identity.",403);
        await LockPlan(c,tx,first.Spec.PlanId,ct);var g=await LoadGrant(c,tx,id,ct);var b=await LoadBaseline(c,tx,g.Spec.PlanId,ct);
        Require(g.State=="approved","Grant is not approved.");await ValidateGrant(c,tx,b,g.Spec,ct);
        var charged=await Charged(c,tx,id,ct);
        return new{schemaVersion=1,grant=g.Spec,ledgerVersion=b.Version,sourceCutoverId=Member(b,agent,g.Spec.RequestId).SourceCutoverId,chargedTurns=charged,remainingTurns=Math.Max(0,g.Spec.AdditionalTurns-charged),executionAuthorized=false};
    });
    [HttpPost("reservations")]
    public Task<IActionResult> Reserve(AllowanceReservation input,CancellationToken ct)=>Run(async()=>{
        var agent=Agent();
        Require(input.Id!=Guid.Empty && input.GrantId!=Guid.Empty && input.RuntimeRevisionId!=Guid.Empty && input.AttemptId!=Guid.Empty,"Nonempty reservation IDs required.",400);
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var first=await LoadGrant(c,tx,input.GrantId,ct);Require(first.Spec.AgentId==agent,"Grant belongs to another identity.",403);
        // Recovery is permitted after expiry/cancellation, but its envelope can never launch work.
        await LockPlan(c,tx,first.Spec.PlanId,ct,false);
        await using(var old=Q(c,tx,"SELECT jsonb_build_object('spec',spec,'receipt',receipt)::text FROM execution_allowance_reservations WHERE id=$1",input.Id)){
            if(await old.ExecuteScalarAsync(ct) is string saved){
                using var document=JsonDocument.Parse(saved);var stored=document.RootElement;
                Require(Write(stored.GetProperty("spec").Deserialize<AllowanceReservation>(Json))==Write(input),"Reservation ID has different content.");
                return new{schemaVersion=1,charge=input,receipt=stored.GetProperty("receipt").Clone(),agentId=agent,planId=first.Spec.PlanId,replayed=true,executionAuthorized=false};
            }
        }
        await LockPlan(c,tx,first.Spec.PlanId,ct);
        // WHO ASKED, not what the message says about it (#816). The checks below prove the handoff names this
        // task, but a handoff's `sender` is a label the workspace token may set to anyone, and a host that
        // trusts that label would spend a grant on a forged request. So the author the server recorded must
        // give this agent work right now, decided by the same gate an assignment uses. A source written
        // before principals were recorded has none and is refused -- nothing about it can be verified. An
        // exact replay above never reaches this, so it keeps returning its receipt, which launches nothing.
        // Asked BEFORE ValidateGrant, with the gate taking this agent's row FOR UPDATE itself: ValidateGrant
        // locks that row too, and holding it while the gate waits on the author's row deadlocks two agents
        // reserving against each other's handoffs. A source id that names no message is left to the shape
        // check below, which refuses it as before.
        string? principal=null;var authored=false;
        await using(var author=Q(c,tx,"SELECT principal FROM messages WHERE id=$1",input.SourceRequestId)){
            await using var row=await author.ExecuteReaderAsync(ct);
            if(await row.ReadAsync(ct)){authored=true;principal=row.IsDBNull(0)?null:row.GetString(0);}
        }
        if(authored){
            try { await workGivers.GateAsync(c,tx,principal,agent,ct,targetForUpdate:true); }
            catch(WorkGiverRefusedException) { throw new ProvisioningDenied(403,"The source request's author may not give this agent work now; nothing was charged."); }
        }
        var g=await LoadGrant(c,tx,input.GrantId,ct);var p=g.Spec;var b=await LoadBaseline(c,tx,p.PlanId,ct);
        Require(g.State=="approved" && p.RuntimeRevisionId==input.RuntimeRevisionId,"Grant is not approved for this revision.");
        await ValidateGrant(c,tx,b,p,ct);
        var m=Member(b,agent,p.RequestId);
        Require(input.SourceRequestId>m.SourceCutoverId && p.AllowedTaskIds.Contains(input.TaskId),"Source is before cutover or task is outside the grant.");
        await using(var source=Q(c,tx,"SELECT m.body FROM messages m JOIN tasks t ON t.id=$2 AND t.channel=m.channel WHERE m.id=$1 AND m.recipient=$3 AND m.kind='handoff' AND t.state='claimed' AND t.assignee=$3 AND t.lease_expires_at>now() FOR SHARE OF t",input.SourceRequestId,input.TaskId,agent)){
            var body=await source.ExecuteScalarAsync(ct) as string;
            Require(body is not null,"Source must be a direct handoff in the channel of this agent's live claimed task.");
            var tasks=AgentBoard.Api.Language.TextReferences.Scan(body).Where(r=>r.Kind=="task").Select(r=>r.Target).Distinct().ToArray();
            Require(tasks.Length==1 && tasks[0]==input.TaskId.ToString(System.Globalization.CultureInfo.InvariantCulture),"Source must unambiguously reference the claimed task.");
        }
        Require(await Charged(c,tx,p.Id,ct)<p.AdditionalTurns,"Grant capacity is exhausted.");
        await using(var insert=Q(c,tx,"INSERT INTO execution_allowance_reservations(id,grant_id,agent_id,source_request_id,attempt_id,spec,receipt) VALUES($1,$2,$3,$4,$5,$6::jsonb,'{}'::jsonb)",input.Id,input.GrantId,agent,input.SourceRequestId,input.AttemptId,Write(input))) await insert.ExecuteNonQueryAsync(ct);
        var revision=await Event(c,tx,p.PlanId,input.Id,agent,"turn-charged",ct);
        await using var counts=Q(c,tx,"SELECT count(*),count(*) FILTER(WHERE r.agent_id=$2) FROM execution_allowance_reservations r JOIN execution_allowance_grants g ON g.id=r.grant_id WHERE g.plan_id=$1",p.PlanId,agent);
        long teamCharged,memberCharged;
        await using(var reader=await counts.ExecuteReaderAsync(ct)){await reader.ReadAsync(ct);teamCharged=reader.GetInt64(0);memberCharged=reader.GetInt64(1);}
        var receipt=new{ledgerVersion=revision.LedgerVersion,historicalMemberTurns=m.ConsumedFloor,historicalTeamTurns=b.Spec.Members.Sum(x=>(long)x.ConsumedFloor),memberChargedTurns=memberCharged,teamChargedTurns=teamCharged,grantChargedTurns=await Charged(c,tx,p.Id,ct)};
        await using(var save=Q(c,tx,"UPDATE execution_allowance_reservations SET receipt=$2::jsonb WHERE id=$1",input.Id,Write(receipt)))await save.ExecuteNonQueryAsync(ct);
        await tx.CommitAsync(ct);
        return new{schemaVersion=1,charge=input,receipt,agentId=agent,planId=p.PlanId,replayed=false,executionAuthorized=true};
    });
    [HttpGet("plans/{id:guid}")]
    public Task<IActionResult> History(Guid id,CancellationToken ct)=>Run(async()=>{
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var plan=await LockPlan(c,tx,id,ct,false);
        Require(HttpContext.Caller().IsAdmin || plan.Members.Any(m=>m.AgentId==Agent()&&!m.ReuseExisting),"Only original members may read this ledger.",403);
        var b=await LoadBaseline(c,tx,id,ct);
        var grants=new List<object>();var grantIds=new List<Guid>();
        await using(var q=Q(c,tx,"SELECT id FROM execution_allowance_grants WHERE plan_id=$1 ORDER BY created_at,id",id)){await using var r=await q.ExecuteReaderAsync(ct);while(await r.ReadAsync(ct))grantIds.Add(r.GetGuid(0));}
        foreach(var gid in grantIds){var g=await LoadGrant(c,tx,gid,ct);var charged=await Charged(c,tx,gid,ct);grants.Add(new{grant=g.Spec,state=g.State,allocatedSlack=g.AllocatedSlack,everApproved=g.EverApproved,chargedTurns=charged,remainingTurns=g.State=="approved"&&g.Spec.ExpiresAt>DateTimeOffset.UtcNow?Math.Max(0,g.Spec.AdditionalTurns-charged):0});}
        var events=new List<object>();
        await using(var q=Q(c,tx,"SELECT subject_id,actor,kind,created_at FROM execution_allowance_events WHERE plan_id=$1 ORDER BY id DESC LIMIT 200",id)){await using var r=await q.ExecuteReaderAsync(ct);while(await r.ReadAsync(ct))events.Add(new{subjectId=r.GetGuid(0),actor=r.GetString(1),kind=r.GetString(2),createdAt=r.GetDateTime(3)});}
        return new{schemaVersion=1,baseline=b.Spec,ledgerVersion=b.Version,originalTeamTurns=b.OriginalTeamTurns,originalCommittedTurns=b.OriginalCommittedTurns,originalMembers=plan.Members.Where(m=>!m.ReuseExisting).Select(m=>new{agentId=m.AgentId,originalTurns=m.MaxTurns}),grants,events,eventLimit=200};
    });
}
