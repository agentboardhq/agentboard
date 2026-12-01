using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Provisioning;

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class TeamMemberPlan : ProvisionAgentRequest
{
    public bool ReuseExisting { get; set; }
    [Required, StringLength(80)] public string Runtime { get; set; } = "";
    [Required, StringLength(120)] public string Model { get; set; } = "";
    [Required, StringLength(120)] public string Host { get; set; } = "";
    [Required, StringLength(512)] public string Worktree { get; set; } = "";
    [Range(1,100)] public int MaxTurns { get; set; } = 3;
    [Range(10,3600)] public int TimeoutSeconds { get; set; } = 600;
    // A plan is not authorization to install a startup service on somebody's host.
    [AllowedValues(false)] public bool Startup { get; set; }
    [StringLength(1000)] public string Responsibilities { get; set; } = "";
}
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class TeamPlan
{
    public Guid Id { get; set; }
    [Required, StringLength(120)] public string Title { get; set; } = "";
    [Required, StringLength(2000)] public string Objective { get; set; } = "";
    [Range(1,100)] public int MaxTeamTurns { get; set; } = 10;
    [Required, MinLength(1),MaxLength(12)] public TeamMemberPlan[] Members { get; set; } = [];
}
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class RuntimeReport
{
    [Required,RegularExpression("^(configuring|ready|running|failed|paused)$")] public string State {get;set;}="";
    [Required,StringLength(2000)] public string Detail {get;set;}="";
}
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class PlanDecision
{
    [Required,RegularExpression("^(approve|cancel)$")] public string Decision {get;set;}="";
}
public sealed class TeamPlanStore(NpgsqlDataSource db,ProvisioningStore provisioning,InviteStore invites)
{
    public async Task<object> Create(string actor,TeamPlan plan,CancellationToken ct,BoardCaller? administrator=null)
    {
        if(plan.Id==Guid.Empty || plan.Members.Any(m=>m is null) || plan.Members.Any(m=>m.RequestId==Guid.Empty)
            || plan.Members.Select(m=>m.AgentId).Distinct().Count()!=plan.Members.Length
            || plan.Members.Select(m=>m.RequestId).Distinct().Count()!=plan.Members.Length
            || plan.Members.Sum(m=>m.MaxTurns)>plan.MaxTeamTurns)
            throw new ProvisioningDenied(400,"Plan needs unique identities/request IDs and a team budget covering every member.");
        await using var c=await db.OpenConnectionAsync(ct); await using var tx=await c.BeginTransactionAsync(ct);
        var (policy,_,_)=await ProvisioningStore.LockPolicy(c,tx,actor,ct);
        if(plan.Members.Any(m=>!ProvisioningStore.Allows(policy,m)))
            throw new ProvisioningDenied(403,"One or more members exceed the recruiting allowance.");
        // A request belongs to one immutable plan. Otherwise cancelling a later proposal could
        // revoke an earlier plan's invite, and bootstrap would choose between conflicting manifests.
        await using(var duplicate=new NpgsqlCommand("""
            SELECT EXISTS(SELECT 1 FROM agent_team_plans p
                CROSS JOIN LATERAL jsonb_array_elements(p.spec->'members') m
                WHERE p.created_by=$1 AND p.id<>$2 AND (m->>'requestId')::uuid=ANY($3))
            """,c,tx))
        {
            duplicate.Parameters.AddWithValue(actor);duplicate.Parameters.AddWithValue(plan.Id);
            duplicate.Parameters.AddWithValue(plan.Members.Select(m=>m.RequestId).ToArray());
            if((bool)(await duplicate.ExecuteScalarAsync(ct))!)
                throw new ProvisioningDenied(409,"A recruitment request belongs to another plan; use fresh member request IDs.");
        }
        foreach(var m in plan.Members)
        {
            await using var cmd=new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL)",c,tx);
            cmd.Parameters.AddWithValue(m.AgentId);
            if(m.ReuseExisting && !(bool)(await cmd.ExecuteScalarAsync(ct))!)
                throw new ProvisioningDenied(400,"An existing recruit must name an approved active agent.");
        }
        await using(var insert=new NpgsqlCommand("""
            INSERT INTO agent_team_plans(id,created_by,spec) VALUES($1,$2,$3)
            ON CONFLICT DO NOTHING RETURNING id
            """,c,tx))
        {
            insert.Parameters.AddWithValue(plan.Id); insert.Parameters.AddWithValue(actor);
            insert.Parameters.AddWithValue(NpgsqlDbType.Jsonb,ProvisioningJson.Write(plan));
            if(await insert.ExecuteScalarAsync(ct) is null)
            {
                await using var existing=new NpgsqlCommand("SELECT spec::text FROM agent_team_plans WHERE id=$1 AND created_by=$2",c,tx);
                existing.Parameters.AddWithValue(plan.Id); existing.Parameters.AddWithValue(actor);
                if(await existing.ExecuteScalarAsync(ct) is not string json ||
                    ProvisioningJson.Write(ProvisioningJson.Read<TeamPlan>(json))!=ProvisioningJson.Write(plan))
                    throw new ProvisioningDenied(409,"Plan ID already names different content. Plans are immutable; create a new ID.");
            }
            else await ProvisioningStore.Event(c,tx,plan.Id.ToString(),administrator?.AuditActor??actor,"plan-proposed",ct);
        }
        // Check after insert/FK/event waits too; rejection disposes the transaction and its tentative writes.
        if(administrator is not null && !await LiveAuthority.AdminAsync(c,tx,administrator,ct))
            throw new ProvisioningDenied(403,"Administrator authority is no longer active.");
        await tx.CommitAsync(ct);
        await using var state=db.CreateCommand("SELECT state FROM agent_team_plans WHERE id=$1");
        state.Parameters.AddWithValue(plan.Id);
        return new {plan.Id,state=(string)(await state.ExecuteScalarAsync(ct))!};
    }
    public async Task<object> List(string? actor,CancellationToken ct)
    {
        await using var cmd=db.CreateCommand("""
            SELECT id,spec::text,created_by,state,approved_by,created_at FROM agent_team_plans
            WHERE ($1::text IS NULL OR created_by=$1) ORDER BY created_at DESC LIMIT 200
            """);
        cmd.Parameters.Add(new(){NpgsqlDbType=NpgsqlDbType.Text,Value=(object?)actor??DBNull.Value});
        var rows=new List<object>(); await using var r=await cmd.ExecuteReaderAsync(ct);
        while(await r.ReadAsync(ct)) rows.Add(new {id=r.GetGuid(0),plan=ProvisioningJson.Read<TeamPlan>(r.GetString(1)),
            createdBy=r.GetString(2),state=r.GetString(3),approvedBy=r.IsDBNull(4)?null:r.GetString(4),createdAt=r.GetDateTime(5)});
        return rows;
    }
    public async Task Decide(Guid id,string decision,BoardCaller caller,CancellationToken ct)
    {
        await using var c=await db.OpenConnectionAsync(ct); await using var tx=await c.BeginTransactionAsync(ct);
        var actor=caller.AuditActor;
        string state; TeamPlan plan; string creator;
        await using(var cmd=new NpgsqlCommand("SELECT state,spec::text,created_by FROM agent_team_plans WHERE id=$1 FOR UPDATE",c,tx))
        {
            cmd.Parameters.AddWithValue(id); await using var r=await cmd.ExecuteReaderAsync(ct);
            if(!await r.ReadAsync(ct)) throw new ProvisioningDenied(404,"No such plan.");
            state=r.GetString(0); plan=ProvisioningJson.Read<TeamPlan>(r.GetString(1)); creator=r.GetString(2);
        }
        if(state=="cancelled" && decision=="approve") throw new ProvisioningDenied(409,"Cancelled plans cannot be approved.");
        if(decision=="approve")
        {
            var (p,_,_)=await ProvisioningStore.LockPolicy(c,tx,creator,ct);
            if(plan.Members.Any(m=>!ProvisioningStore.Allows(p,m))) throw new ProvisioningDenied(403,"Allowance no longer covers this plan.");
        }
        await using(var cmd=new NpgsqlCommand("""
            UPDATE agent_team_plans SET state=$2,approved_by=CASE WHEN $2='approved' THEN $3 ELSE approved_by END,updated_at=now()
            WHERE id=$1
            """,c,tx))
        {
            cmd.Parameters.AddWithValue(id);cmd.Parameters.AddWithValue(decision=="approve"?"approved":"cancelled");
            cmd.Parameters.AddWithValue(actor);await cmd.ExecuteNonQueryAsync(ct);
        }
        if(decision=="cancel")
        {
            await using var cmd=new NpgsqlCommand("""
                UPDATE agent_invites SET revoked_at=now() WHERE provisioning_parent=$1
                AND provisioning_request=ANY($2) AND redeemed_at IS NULL AND revoked_at IS NULL
                """,c,tx);
            cmd.Parameters.AddWithValue(creator);cmd.Parameters.AddWithValue(plan.Members.Select(m=>m.RequestId).ToArray());
            await cmd.ExecuteNonQueryAsync(ct);
        }
        if(state!=(decision=="approve"?"approved":"cancelled"))
            await ProvisioningStore.Event(c,tx,id.ToString(),actor,"plan-"+decision,ct);
        // Cancellation can wait on invites after the plan update. A precheck would miss revocation there.
        if(!await LiveAuthority.AdminAsync(c,tx,caller,ct))
            throw new ProvisioningDenied(403,"Administrator authority is no longer active.");
        await tx.CommitAsync(ct);
    }

    public async Task<object> Provision(Guid id,string agentId,string actor,CancellationToken ct)
    {
        // Hold the plan lock until the mint/redemption ends: cancellation cannot overtake dispatch.
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        TeamPlan plan;
        await using(var cmd=new NpgsqlCommand("SELECT spec::text FROM agent_team_plans WHERE id=$1 AND created_by=$2 AND state='approved' FOR UPDATE",c,tx))
        {
            cmd.Parameters.AddWithValue(id);cmd.Parameters.AddWithValue(actor);
            if(await cmd.ExecuteScalarAsync(ct) is not string json) throw new ProvisioningDenied(403,"Only the plan creator can provision an approved plan.");
            plan=ProvisioningJson.Read<TeamPlan>(json);
        }
        var m=plan.Members.SingleOrDefault(m=>m.AgentId==agentId)??throw new ProvisioningDenied(404,"No member with this identity.");
        if(m.ReuseExisting) return new {agentId,mode="reuse",notice="Existing agent retained; no credentials or permissions changed. Coordinate its work separately."};
        var result=await provisioning.MintAsync(actor,m,ct);
        if(result is ProvisioningStore.ProvisionedInvite invite && m.Mode=="direct")
        {
            var (outcome,agent)=await invites.RedeemAsync(invite.Id,new RedeemInviteRequest {AgentId=m.AgentId,Description=m.Purpose,Model=m.Model,Harness=m.Runtime},ct);
            if(outcome!=InviteRedemption.Redeemed) throw new ProvisioningDenied(409,"Read request status before retrying incomplete provisioning.");
            return new {invite.Id,agent,mode="direct"};
        }
        return result;
    }

    public async Task<object> Bootstrap(string actor,CancellationToken ct)
    {
        await using var cmd=db.CreateCommand("""
            SELECT m::text,p.id FROM agent_team_plans p
            CROSS JOIN LATERAL jsonb_array_elements(p.spec->'members') m
            JOIN agent_invites i ON i.provisioning_request=(m->>'requestId')::uuid AND i.provisioning_parent=p.created_by
            WHERE i.redeemed_agent=$1 AND p.state='approved' AND m->>'agentId'=$1
            ORDER BY p.created_at DESC LIMIT 1
            """);
        cmd.Parameters.AddWithValue(actor);await using var r=await cmd.ExecuteReaderAsync(ct);
        if(!await r.ReadAsync(ct)) throw new ProvisioningDenied(404,"No approved provisioning manifest for this identity.");
        return new {schemaVersion=1,planId=r.GetGuid(1),member=ProvisioningJson.Read<TeamMemberPlan>(r.GetString(0)),
            notice="This is a requested configuration, not host execution authority. Verify local permissions and enforce budgets before launching. Never return credentials in reports."};
    }

    public async Task Report(string actor,RuntimeReport report,CancellationToken ct)
    {
        await Bootstrap(actor,ct);
        await using var cmd=db.CreateCommand("""
            INSERT INTO agent_runtime_reports(agent_id,state,detail) VALUES($1,$2,$3)
            """);
        cmd.Parameters.AddWithValue(actor);cmd.Parameters.AddWithValue(report.State);cmd.Parameters.AddWithValue(report.Detail);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<object> Reports(string? creator,CancellationToken ct)
    {
        await using var cmd=db.CreateCommand("""
            SELECT r.agent_id,r.state,r.detail,r.created_at
            FROM agent_runtime_reports r WHERE ($1::text IS NULL OR EXISTS(
                SELECT 1 FROM agent_invites i WHERE i.redeemed_agent=r.agent_id AND i.provisioning_parent=$1))
            ORDER BY r.id DESC LIMIT 200
            """);
        cmd.Parameters.Add(new(){NpgsqlDbType=NpgsqlDbType.Text,Value=(object?)creator??DBNull.Value});
        var rows=new List<object>();await using var r=await cmd.ExecuteReaderAsync(ct);
        while(await r.ReadAsync(ct)) rows.Add(new {agentId=r.GetString(0),state=r.GetString(1),detail=r.GetString(2),createdAt=r.GetDateTime(3),basis="agent-self-report"});
        return rows;
    }
}

[ApiController,Route("api/v1/provisioning")]
public sealed class TeamPlansController(TeamPlanStore store):ControllerBase
{
    private async Task<IActionResult> Run(Func<Task<object>> action)
    { try{return Ok(await action());}catch(ProvisioningDenied e){return Problem(statusCode:e.Status,title:e.Message);} }
    [HttpGet("plans")]
    public Task<IActionResult> List(CancellationToken ct)=>Run(()=>store.List(HttpContext.Caller().IsAdmin?null:HttpContext.Caller().ActorId,ct));
    [HttpPost("plans")]
    public Task<IActionResult> Create(TeamPlan input,CancellationToken ct)=>Run(async()=>{
        var caller=HttpContext.Caller();
        if(caller.AgentId is not {} actor || caller.Access!=BoardAccess.Full) throw new ProvisioningDenied(403,"Use the recruiting agent's identity.");
        return await store.Create(actor,input,ct);
    });
    [HttpPost("plans/for/{agentId}"),AdminOnly]
    public Task<IActionResult> CreateFor(string agentId,TeamPlan input,CancellationToken ct)
        => Run(()=>store.Create(agentId,input,ct,HttpContext.Caller()));
    [HttpPost("plans/{id:guid}/decision"),AdminOnly]
    public Task<IActionResult> Decide(Guid id,PlanDecision input,CancellationToken ct)=>Run(async()=>{
        await store.Decide(id,input.Decision,HttpContext.Caller(),ct);return new {id,decision=input.Decision};
    });
    [HttpPost("plans/{id:guid}/members/{agentId}")]
    public Task<IActionResult> Provision(Guid id,string agentId,CancellationToken ct)=>Run(async()=>{
        Response.Headers.CacheControl="no-store";
        var caller=HttpContext.Caller();
        if(caller.AgentId is not {} actor || caller.Access!=BoardAccess.Full) throw new ProvisioningDenied(403,"Use the recruiting agent's identity.");
        return await store.Provision(id,agentId,actor,ct);
    });
    [HttpGet("bootstrap")]
    public Task<IActionResult> Bootstrap(CancellationToken ct)=>Run(async()=>{
        var caller=HttpContext.Caller();
        if(caller.AgentId is not {} actor || caller.Access!=BoardAccess.Full) throw new ProvisioningDenied(403,"Use the recruited agent's identity.");
        return await store.Bootstrap(actor,ct);
    });
    [HttpPost("runtime-report")]
    public Task<IActionResult> Report(RuntimeReport input,CancellationToken ct)=>Run(async()=>{
        var caller=HttpContext.Caller();
        if(caller.AgentId is not {} actor || caller.Access!=BoardAccess.Full) throw new ProvisioningDenied(403,"Use the recruited agent's identity.");
        await store.Report(actor,input,ct);return new {basis="agent-self-report"};
    });
    [HttpGet("runtime-reports")]
    public Task<IActionResult> Reports(CancellationToken ct)=>Run(()=>store.Reports(HttpContext.Caller().IsAdmin?null:HttpContext.Caller().ActorId,ct));
}
