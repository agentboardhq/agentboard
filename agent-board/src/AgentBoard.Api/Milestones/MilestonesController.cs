using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Coordination;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Projects;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Milestones;

public class MilestoneFields
{
    [BoardMeta, JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingDefault)] public JsonElement Meta { get; set; }
    [Required, StringLength(200)] public string Title { get; set; } = "";
    [Required, StringLength(8000)] public string AcceptanceCriteria { get; set; } = "";
    [StringLength(80)] public string? OwnerId { get; set; }
    public DateOnly? TargetDate { get; set; }
}
public sealed class CreateMilestoneRequest : MilestoneFields
{
    [Required, StringLength(64)] public string Project { get; set; } = "";
    [JsonRequired] public Guid ClientMilestoneId { get; set; }
}
public sealed class UpdateMilestoneRequest : MilestoneFields
{
    [JsonRequired, Range(1,int.MaxValue)] public int ExpectedVersion { get; set; }
    [Required, RegularExpression("^(open|achieved|cancelled)$")] public string Status { get; set; } = "open";
    [StringLength(4000)] public string? AcceptanceNote { get; set; }
}
public sealed class MilestoneTasksRequest
{
    [BoardMeta, JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingDefault)] public JsonElement Meta { get; set; }
    [JsonRequired, Range(1,int.MaxValue)] public int ExpectedVersion { get; set; }
    [JsonRequired, Required, MaxLength(500)] public long[] TaskIds { get; set; } = [];
}

[ApiController, Route("api/v1/milestones")]
public sealed class MilestonesController(NpgsqlDataSource db, ProjectModeStore modes, AgentBoard.Api.Language.ReferenceResolver references) : ControllerBase
{
    // Reuse the task projection: expired leases and blocked/orphaned work must have the same meaning
    // on a milestone as on the task board. Finishing every linked task never accepts the milestone.
    private static readonly string Projection = $$"""
        SELECT m.id,m.project_id,m.title,m.acceptance_criteria,m.owner_id,m.target_date,m.status,
          m.acceptance_note,m.achieved_at,m.created_by,m.version,m.created_at,m.updated_at,
          ARRAY(SELECT task_id FROM milestone_tasks WHERE milestone_id=m.id ORDER BY task_id),
          (SELECT coalesce(jsonb_object_agg(s.state,s.n),'{}'::jsonb)::text FROM
             (SELECT {{TaskStore.Effective}} state,count(*) n FROM milestone_tasks mt JOIN tasks t ON t.id=mt.task_id
              WHERE mt.milestone_id=m.id GROUP BY 1) s)
        FROM milestones m
        """;

    private object ReadRow(NpgsqlDataReader r)
    {
        var counts = new Dictionary<string,long> { ["open"]=0,["claimed"]=0,["blocked"]=0,["orphaned"]=0,["done"]=0,["cancelled"]=0 };
        foreach (var pair in JsonSerializer.Deserialize<Dictionary<string,long>>(r.GetString(14))!) counts[pair.Key]=pair.Value;
        counts["total"]=counts.Values.Sum();
        var caller=HttpContext.Caller();
        return new { id=r.GetInt64(0),project=r.GetString(1),title=r.GetString(2),acceptanceCriteria=r.GetString(3),
            ownerId=r.IsDBNull(4)?null:r.GetString(4),targetDate=r.IsDBNull(5)?(DateOnly?)null:r.GetFieldValue<DateOnly>(5),
            status=r.GetString(6),acceptanceNote=r.IsDBNull(7)?null:r.GetString(7),achievedAt=r.IsDBNull(8)?(DateTime?)null:r.GetDateTime(8),
            createdBy=r.GetString(9),version=r.GetInt32(10),createdAt=r.GetDateTime(11),updatedAt=r.GetDateTime(12),
            taskIds=r.GetFieldValue<long[]>(13),taskCounts=counts,
            canEdit=caller.Access==BoardAccess.Full && (caller.IsAdmin || caller.Principal==r.GetString(9)) };
    }

    private async Task<string?> Scope(CancellationToken ct)
    {
        var selected=Request.Query["project"].ToString();
        return selected.Length>0 ? selected : (await modes.ReadAsync(ct)).Project;
    }

    [HttpGet]
    public async Task<IActionResult> List([FromQuery,Range(1,100)] int limit=50, [FromQuery,Range(0,long.MaxValue)] long afterId=0, CancellationToken ct=default)
    {
        var project=await Scope(ct);
        await using var cmd=db.CreateCommand(Projection+" WHERE m.id>$1 AND ($2::text IS NULL OR m.project_id=$2) ORDER BY m.id LIMIT $3");
        cmd.Parameters.AddWithValue(afterId);cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)project??DBNull.Value);cmd.Parameters.AddWithValue(limit+1);
        var items=new List<object>();long cursor=afterId;
        await using (var r=await cmd.ExecuteReaderAsync(ct))
            while(await r.ReadAsync(ct)) { if(items.Count<limit) cursor=r.GetInt64(0);items.Add(ReadRow(r)); }
        var more=items.Count>limit;if(more)items.RemoveAt(items.Count-1);
        return Ok(new { items,hasMore=more,nextCursor=cursor,project });
    }

    [HttpGet("{id:long}")]
    public async Task<IActionResult> Read(long id, CancellationToken ct)
    {
        await using var c=await db.OpenConnectionAsync(ct);
        await using var tx=await c.BeginTransactionAsync(System.Data.IsolationLevel.RepeatableRead,ct);
        var project=await Scope(ct);
        await using var cmd=new NpgsqlCommand(Projection+" WHERE m.id=$1 AND ($2::text IS NULL OR m.project_id=$2)",c,tx);
        cmd.Parameters.AddWithValue(id);cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)project??DBNull.Value);
        object item;
        string?[] referenceTexts;
        await using(var r=await cmd.ExecuteReaderAsync(ct)) { if(!await r.ReadAsync(ct))return NotFound();item=ReadRow(r); referenceTexts = [r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(7) ? null : r.GetString(7)]; }
        var events=new List<object>();
        await using var history=new NpgsqlCommand("SELECT version,actor,kind,detail::text,occurred_at FROM milestone_events WHERE milestone_id=$1 ORDER BY version DESC LIMIT 100",c,tx);
        history.Parameters.AddWithValue(id);
        await using(var r=await history.ExecuteReaderAsync(ct))
            while(await r.ReadAsync(ct))events.Add(new { version=r.GetInt32(0),actor=r.GetString(1),kind=r.GetString(2),detail=JsonSerializer.Deserialize<JsonElement>(r.GetString(3)),occurredAt=r.GetDateTime(4) });
        await tx.CommitAsync(ct);
        // Resolve evidence on read so deleted targets stay visibly broken, just as on tasks.
        var resolution = await references.ResolveAsync(referenceTexts, ct);
        Response.Headers[AgentBoard.Api.Language.ReferenceResolver.LookupsHeader] = resolution.Lookups.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return Ok(new { milestone=item,events,historyLimit=100,references=resolution.PerText.SelectMany(x => x).Distinct().ToArray() });
    }

    [HttpPost]
    public async Task<IActionResult> Create(CreateMilestoneRequest input, CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        if(caller.Access!=BoardAccess.Full || caller.Principal is null)return Forbid();
        if(input.ClientMilestoneId==Guid.Empty)return Problem(statusCode:400,title:"A nonempty clientMilestoneId is required.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var (allowed,scope)=await WriteScope(c,tx,ct);
        if(!allowed || scope is not null && scope!=input.Project)return Problem(statusCode:409,title:"The milestone project differs from the selected or dedicated project.");
        // The per-request key serializes retries before checking existing rows, so lost responses cannot
        // produce duplicate milestones. A conflicting replay is refused rather than silently accepted.
        await using(var gate=new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",c,tx))
        { gate.Parameters.AddWithValue("milestone:"+caller.Principal+":"+input.ClientMilestoneId);await gate.ExecuteNonQueryAsync(ct); }
        long? existing=null;
        await using(var prior=new NpgsqlCommand("SELECT m.id,e.detail::text FROM milestones m JOIN milestone_events e ON e.milestone_id=m.id AND e.version=1 WHERE m.created_by=$1 AND m.client_milestone_id=$2",c,tx))
        {
            prior.Parameters.AddWithValue(caller.Principal);prior.Parameters.AddWithValue(input.ClientMilestoneId);
            await using var r=await prior.ExecuteReaderAsync(ct);
            if(await r.ReadAsync(ct))
            {
                var original=JsonSerializer.Deserialize<CreateMilestoneRequest>(r.GetString(1),new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
                if(original.Project!=input.Project || original.Title.Trim()!=input.Title.Trim() || original.AcceptanceCriteria.Trim()!=input.AcceptanceCriteria.Trim()
                    || original.OwnerId!=input.OwnerId || original.TargetDate!=input.TargetDate)
                    return Problem(statusCode:409,title:"This clientMilestoneId already identifies a different milestone request.");
                existing=r.GetInt64(0);
            }
        }
        if(existing is {} found) { await tx.CommitAsync(ct);return await Current(found,200,ct); }
        await using(var p=new NpgsqlCommand("SELECT id FROM projects WHERE id=$1 FOR SHARE",c,tx))
        {p.Parameters.AddWithValue(input.Project);if(await p.ExecuteScalarAsync(ct) is null)return Problem(statusCode:400,title:"Choose an existing project.");}
        if(!await ValidOwner(c,tx,input.OwnerId,ct))return Problem(statusCode:400,title:"Choose an enabled human or approved active agent owner.");
        if(!await Active(c,tx,caller,false,ct))return Problem(statusCode:403,title:"An active participant is required.");
        await using var insert=new NpgsqlCommand("INSERT INTO milestones(project_id,title,acceptance_criteria,owner_id,target_date,created_by,client_milestone_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",c,tx);
        insert.Parameters.AddWithValue(input.Project);Fields(insert,input);insert.Parameters.AddWithValue(caller.Principal);insert.Parameters.AddWithValue(input.ClientMilestoneId);
        var id=(long)(await insert.ExecuteScalarAsync(ct))!;
        await Audit(c,tx,id,1,"created",input,ct);await tx.CommitAsync(ct);return await Current(id,201,ct);
    }

    [HttpPut("{id:long}")]
    public Task<IActionResult> Update(long id, UpdateMilestoneRequest input, CancellationToken ct) => Change(id,input,null,ct);
    [HttpPut("{id:long}/tasks")]
    public Task<IActionResult> Tasks(long id, MilestoneTasksRequest input, CancellationToken ct) => Change(id,null,input,ct);

    private async Task<IActionResult> Change(long id,UpdateMilestoneRequest? input,MilestoneTasksRequest? links,CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var (allowed,scope)=await WriteScope(c,tx,ct);
        if(!allowed)return Problem(statusCode:409,title:"The selected project conflicts with single-project mode.");
        string project,creator,status;int version;
        await using(var gate=new NpgsqlCommand("SELECT project_id,created_by,version,status FROM milestones WHERE id=$1 FOR UPDATE",c,tx))
        {
            gate.Parameters.AddWithValue(id);await using var r=await gate.ExecuteReaderAsync(ct);if(!await r.ReadAsync(ct))return NotFound();
            project=r.GetString(0);creator=r.GetString(1);version=r.GetInt32(2);status=r.GetString(3);
        }
        if(scope is not null && scope!=project)return NotFound();
        if(caller.Access!=BoardAccess.Full || !(caller.IsAdmin || creator==caller.Principal))return Problem(statusCode:403,title:"Only the milestone creator or an administrator may edit it.");
        if(version!=(input?.ExpectedVersion??links!.ExpectedVersion))return Problem(statusCode:409,title:"The milestone changed. Refresh before editing.");
        if(input is not null)
        {
            if(input.Status=="achieved" && string.IsNullOrWhiteSpace(input.AcceptanceNote))return Problem(statusCode:400,title:"Accepting a milestone requires an explicit acceptance note.");
            if(!await ValidOwner(c,tx,input.OwnerId,ct))return Problem(statusCode:400,title:"Choose an enabled human or approved active agent owner.");
            await using var update=new NpgsqlCommand("UPDATE milestones SET title=$2,acceptance_criteria=$3,owner_id=$4,target_date=$5,status=$6,acceptance_note=$7,achieved_at=CASE WHEN $6='achieved' THEN coalesce(achieved_at,clock_timestamp()) ELSE NULL END,version=version+1,updated_at=clock_timestamp() WHERE id=$1",c,tx);
            update.Parameters.AddWithValue(id);Fields(update,input);update.Parameters.AddWithValue(input.Status);update.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)input.AcceptanceNote?.Trim()??DBNull.Value);
            await update.ExecuteNonQueryAsync(ct);
        }
        else
        {
            if(status!="open")return Problem(statusCode:409,title:"Reopen the milestone before changing its task membership.");
            var ids=links!.TaskIds.Distinct().Order().ToArray();
            if(ids.Any(n=>n<=0))return BadRequest();
            await using(var tasks=new NpgsqlCommand("SELECT t.id,c.project_id FROM tasks t JOIN channels c ON c.name=t.channel WHERE t.id=ANY($1) ORDER BY t.id FOR SHARE OF t,c",c,tx))
            {
                tasks.Parameters.AddWithValue(ids);var count=0;await using var r=await tasks.ExecuteReaderAsync(ct);
                while(await r.ReadAsync(ct)) {count++;if(r.GetString(1)!=project)return Problem(statusCode:400,title:"All linked tasks must belong to the milestone project.");}
                if(count!=ids.Length)return Problem(statusCode:400,title:"A linked task does not exist.");
            }
            // Positional parameters belong to one PostgreSQL statement. Keep the replacement atomic
            // through this transaction rather than relying on multi-statement command rewriting.
            await using(var remove=new NpgsqlCommand("DELETE FROM milestone_tasks WHERE milestone_id=$1",c,tx))
            {remove.Parameters.AddWithValue(id);await remove.ExecuteNonQueryAsync(ct);}
            await using(var add=new NpgsqlCommand("INSERT INTO milestone_tasks(milestone_id,task_id) SELECT $1,unnest($2::bigint[])",c,tx))
            {add.Parameters.AddWithValue(id);add.Parameters.AddWithValue(ids);await add.ExecuteNonQueryAsync(ct);}
            await using(var bump=new NpgsqlCommand("UPDATE milestones SET version=version+1,updated_at=clock_timestamp() WHERE id=$1",c,tx))
            {bump.Parameters.AddWithValue(id);await bump.ExecuteNonQueryAsync(ct);}
        }
        // Check after every resource wait. Rolling back includes both the data and its audit event.
        if(!await Active(c,tx,caller,creator!=caller.Principal,ct))return Problem(statusCode:403,title:"The participant or administrator authority is no longer active.");
        await Audit(c,tx,id,version+1,input is null?"tasks_changed":"updated",(object?)input??links!,ct);
        await tx.CommitAsync(ct);return await Current(id,200,ct);
    }

    private async Task<IActionResult> Current(long id,int status,CancellationToken ct)
    {
        await using var cmd=db.CreateCommand(Projection+" WHERE m.id=$1");cmd.Parameters.AddWithValue(id);
        await using var r=await cmd.ExecuteReaderAsync(ct);await r.ReadAsync(ct);return StatusCode(status,ReadRow(r));
    }
    private async Task<(bool Allowed,string? Scope)> WriteScope(NpgsqlConnection c,NpgsqlTransaction tx,CancellationToken ct)
    {
        // The mode writer locks this table before inventory tables. Taking the same order before
        // milestone, channel or actor waits prevents both stale-mode writes and lock-order cycles.
        await using(var gate=new NpgsqlCommand("LOCK TABLE board_project_mode IN SHARE MODE",c,tx))await gate.ExecuteNonQueryAsync(ct);
        await using var read=new NpgsqlCommand("SELECT project_id FROM board_project_mode WHERE singleton",c,tx);
        var mode=await read.ExecuteScalarAsync(ct) as string;
        var selected=Request.Query["project"].ToString();
        return (mode is null || selected.Length==0 || selected==mode,selected.Length>0?selected:mode);
    }
    private static void Fields(NpgsqlCommand cmd,MilestoneFields input)
    {
        cmd.Parameters.AddWithValue(input.Title.Trim());cmd.Parameters.AddWithValue(input.AcceptanceCriteria.Trim());
        cmd.Parameters.AddWithValue(NpgsqlDbType.Varchar,(object?)input.OwnerId??DBNull.Value);cmd.Parameters.AddWithValue(NpgsqlDbType.Date,(object?)input.TargetDate??DBNull.Value);
    }
    private async Task Audit(NpgsqlConnection c,NpgsqlTransaction tx,long id,int version,string kind,object detail,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("INSERT INTO milestone_events(milestone_id,version,actor,kind,detail) VALUES($1,$2,$3,$4,$5)",c,tx);
        cmd.Parameters.AddWithValue(id);cmd.Parameters.AddWithValue(version);cmd.Parameters.AddWithValue(HttpContext.Caller().Principal!);cmd.Parameters.AddWithValue(kind);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Jsonb,JsonSerializer.Serialize(detail,new JsonSerializerOptions(JsonSerializerDefaults.Web)));await cmd.ExecuteNonQueryAsync(ct);
    }
    private static async Task<bool> Active(NpgsqlConnection c,NpgsqlTransaction tx,BoardCaller caller,bool admin,CancellationToken ct)
    {
        if(caller.Access!=BoardAccess.Full)return false;
        if(admin)return await LiveAuthority.AdminAsync(c,tx,caller,ct);
        if(caller.LocalAdminToken)return true;
        if(caller.IsHumanSession)return await LiveAuthority.HumanAsync(c,tx,caller,ct) is not null;
        if(caller.AgentId is null || caller.CredentialHash is null)return false;
        await using var cmd=new NpgsqlCommand("SELECT 1 FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE",c,tx);
        cmd.Parameters.AddWithValue(caller.AgentId);cmd.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));return await cmd.ExecuteScalarAsync(ct) is not null;
    }
    private static async Task<bool> ValidOwner(NpgsqlConnection c,NpgsqlTransaction tx,string? owner,CancellationToken ct)
    {
        if(owner is null)return true;
        string? agent=null;Guid? human=null;
        await using(var cmd=new NpgsqlCommand("SELECT agent_id,human_id FROM board_actors WHERE id=$1 FOR SHARE",c,tx))
        {cmd.Parameters.AddWithValue(owner);await using var r=await cmd.ExecuteReaderAsync(ct);if(!await r.ReadAsync(ct))return false;agent=r.IsDBNull(0)?null:r.GetString(0);human=r.IsDBNull(1)?null:r.GetGuid(1);}
        await using var live=new NpgsqlCommand(agent is not null?"SELECT 1 FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE":"SELECT 1 FROM human_accounts WHERE id=$1 AND enabled FOR SHARE",c,tx);
        if(agent is not null)live.Parameters.AddWithValue(agent);else if(human is {} h)live.Parameters.AddWithValue(h);else return false;
        return await live.ExecuteScalarAsync(ct) is not null;
    }
}

