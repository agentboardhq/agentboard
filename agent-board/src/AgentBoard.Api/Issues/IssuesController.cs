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

namespace AgentBoard.Api.Issues;

public class IssueFields
{
    [BoardMeta, JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingDefault)] public JsonElement Meta { get; set; }
    [Required, StringLength(200)] public string Title { get; set; } = "";
    [Required, StringLength(16000)] public string Description { get; set; } = "";
    [StringLength(8000)] public string? ReproductionSteps { get; set; }
    [StringLength(8000)] public string? ExpectedBehavior { get; set; }
    [StringLength(8000)] public string? ActualBehavior { get; set; }
    [Required, RegularExpression("^(low|medium|high|critical)$")] public string Severity { get; set; } = "medium";
    [StringLength(80)] public string? OwnerId { get; set; }
}
public sealed class CreateIssueRequest : IssueFields
{
    [Required, StringLength(64)] public string Project { get; set; } = "";
    [JsonRequired] public Guid ClientIssueId { get; set; }
}
public sealed class UpdateIssueRequest : IssueFields
{
    [JsonRequired, Range(1,int.MaxValue)] public int ExpectedVersion { get; set; }
    [Required, RegularExpression("^(reported|triaged|investigating|resolved|verified|declined|duplicate)$")] public string Status { get; set; } = "reported";
    [StringLength(8000)] public string? ResolutionNote { get; set; }
    [Range(1,long.MaxValue)] public long? DuplicateOfId { get; set; }
}
public sealed class IssueLinksRequest
{
    [BoardMeta, JsonIgnore(Condition=JsonIgnoreCondition.WhenWritingDefault)] public JsonElement Meta { get; set; }
    [JsonRequired, Range(1,int.MaxValue)] public int ExpectedVersion { get; set; }
    [JsonRequired, Required, MaxLength(500)] public long[] TaskIds { get; set; } = [];
    [JsonRequired, Required, MaxLength(500)] public long[] MilestoneIds { get; set; } = [];
}

[ApiController, Route("api/v1/issues")]
public sealed class IssuesController(NpgsqlDataSource db, ProjectModeStore modes, AgentBoard.Api.Language.ReferenceResolver references) : ControllerBase
{
    private const string Projection = """
        SELECT m.id,m.project_id,m.title,m.description,m.reproduction_steps,m.expected_behavior,m.actual_behavior,
          m.severity,m.owner_id,m.status,m.resolution_note,m.duplicate_of_id,m.resolved_at,m.verified_at,
          m.created_by,m.version,m.created_at,m.updated_at,
          ARRAY(SELECT task_id FROM issue_tasks WHERE issue_id=m.id ORDER BY task_id),
          ARRAY(SELECT milestone_id FROM issue_milestones WHERE issue_id=m.id ORDER BY milestone_id)
        FROM issues m
        """;
    private object ReadRow(NpgsqlDataReader r)
    {
        var caller=HttpContext.Caller();
        string? Text(int i)=>r.IsDBNull(i)?null:r.GetString(i);
        DateTime? Time(int i)=>r.IsDBNull(i)?null:r.GetDateTime(i);
        return new { id=r.GetInt64(0),project=r.GetString(1),title=r.GetString(2),description=r.GetString(3),
            reproductionSteps=Text(4),expectedBehavior=Text(5),actualBehavior=Text(6),severity=r.GetString(7),
            ownerId=Text(8),status=r.GetString(9),resolutionNote=Text(10),duplicateOfId=r.IsDBNull(11)?(long?)null:r.GetInt64(11),
            resolvedAt=Time(12),verifiedAt=Time(13),createdBy=r.GetString(14),version=r.GetInt32(15),
            createdAt=r.GetDateTime(16),updatedAt=r.GetDateTime(17),taskIds=r.GetFieldValue<long[]>(18),milestoneIds=r.GetFieldValue<long[]>(19),
            canEdit=caller.Access==BoardAccess.Full && (caller.IsAdmin || caller.Principal==r.GetString(14)) };
    }

    private async Task<string?> Scope(CancellationToken ct)
    {
        var selected=Request.Query["project"].ToString();
        return selected.Length>0 ? selected : (await modes.ReadAsync(ct)).Project;
    }

    [HttpGet]
    public async Task<IActionResult> List([FromQuery,Range(1,100)] int limit=50, [FromQuery,Range(0,long.MaxValue)] long afterId=0, [FromQuery,RegularExpression("^(reported|triaged|investigating|resolved|verified|declined|duplicate)$")] string? status=null, [FromQuery,RegularExpression("^(low|medium|high|critical)$")] string? severity=null, [FromQuery,Range(1,long.MaxValue)] long? taskId=null, [FromQuery,Range(1,long.MaxValue)] long? milestoneId=null, CancellationToken ct=default)
    {
        var project=await Scope(ct);
        await using var cmd=db.CreateCommand(Projection+" WHERE m.id>$1 AND ($2::text IS NULL OR m.project_id=$2) AND ($4::text IS NULL OR m.status=$4) AND ($5::text IS NULL OR m.severity=$5) AND ($6::bigint IS NULL OR EXISTS(SELECT 1 FROM issue_tasks it WHERE it.issue_id=m.id AND it.task_id=$6)) AND ($7::bigint IS NULL OR EXISTS(SELECT 1 FROM issue_milestones im WHERE im.issue_id=m.id AND im.milestone_id=$7)) ORDER BY m.id LIMIT $3");
        cmd.Parameters.AddWithValue(afterId);cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)project??DBNull.Value);cmd.Parameters.AddWithValue(limit+1);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)status??DBNull.Value);cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)severity??DBNull.Value);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Bigint,(object?)taskId??DBNull.Value);cmd.Parameters.AddWithValue(NpgsqlDbType.Bigint,(object?)milestoneId??DBNull.Value);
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
        await using(var r=await cmd.ExecuteReaderAsync(ct)) { if(!await r.ReadAsync(ct))return NotFound();item=ReadRow(r); referenceTexts = [r.IsDBNull(3) ? null : r.GetString(3), r.IsDBNull(4) ? null : r.GetString(4), r.IsDBNull(5) ? null : r.GetString(5), r.IsDBNull(6) ? null : r.GetString(6), r.IsDBNull(10) ? null : r.GetString(10)]; }
        var events=new List<object>();
        await using var history=new NpgsqlCommand("SELECT version,actor,kind,detail::text,occurred_at FROM issue_events WHERE issue_id=$1 ORDER BY version DESC LIMIT 100",c,tx);
        history.Parameters.AddWithValue(id);
        await using(var r=await history.ExecuteReaderAsync(ct))
            while(await r.ReadAsync(ct))events.Add(new { version=r.GetInt32(0),actor=r.GetString(1),kind=r.GetString(2),detail=JsonSerializer.Deserialize<JsonElement>(r.GetString(3)),occurredAt=r.GetDateTime(4) });
        await tx.CommitAsync(ct);
        // Resolve evidence on read so deleted targets stay visibly broken, just as on tasks.
        var resolution = await references.ResolveAsync(referenceTexts, ct);
        Response.Headers[AgentBoard.Api.Language.ReferenceResolver.LookupsHeader] = resolution.Lookups.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return Ok(new { issue=item,events,historyLimit=100,references=resolution.PerText.SelectMany(x => x).Distinct().ToArray() });
    }

    [HttpPost]
    public async Task<IActionResult> Create(CreateIssueRequest input, CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        if(caller.Access!=BoardAccess.Full || caller.Principal is null)return Forbid();
        if(input.ClientIssueId==Guid.Empty)return Problem(statusCode:400,title:"A nonempty clientIssueId is required.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var (allowed,scope)=await WriteScope(c,tx,ct);
        if(!allowed || scope is not null && scope!=input.Project)return Problem(statusCode:409,title:"The issue project differs from the selected or dedicated project.");
        // The per-request key serializes retries before checking existing rows, so lost responses cannot
        // produce duplicate issues. A conflicting replay is refused rather than silently accepted.
        await using(var gate=new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",c,tx))
        { gate.Parameters.AddWithValue("issue:"+caller.Principal+":"+input.ClientIssueId);await gate.ExecuteNonQueryAsync(ct); }
        long? existing=null;
        await using(var prior=new NpgsqlCommand("SELECT m.id,e.detail::text FROM issues m JOIN issue_events e ON e.issue_id=m.id AND e.version=1 WHERE m.created_by=$1 AND m.client_issue_id=$2",c,tx))
        {
            prior.Parameters.AddWithValue(caller.Principal);prior.Parameters.AddWithValue(input.ClientIssueId);
            await using var r=await prior.ExecuteReaderAsync(ct);
            if(await r.ReadAsync(ct))
            {
                var original=JsonSerializer.Deserialize<CreateIssueRequest>(r.GetString(1),new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
                if(original.Project!=input.Project || original.Title.Trim()!=input.Title.Trim() || original.Description.Trim()!=input.Description.Trim()
                    || original.OwnerId!=input.OwnerId || original.ReproductionSteps!=input.ReproductionSteps || original.ExpectedBehavior!=input.ExpectedBehavior || original.ActualBehavior!=input.ActualBehavior || original.Severity!=input.Severity)
                    return Problem(statusCode:409,title:"This clientIssueId already identifies a different issue request.");
                existing=r.GetInt64(0);
            }
        }
        if(existing is {} found) { if(!await Active(c,tx,caller,false,ct))return Forbid();await tx.CommitAsync(ct);return await Current(found,200,ct); }
        await using(var p=new NpgsqlCommand("SELECT id FROM projects WHERE id=$1 FOR SHARE",c,tx))
        {p.Parameters.AddWithValue(input.Project);if(await p.ExecuteScalarAsync(ct) is null)return Problem(statusCode:400,title:"Choose an existing project.");}
        if(!await ValidOwner(c,tx,input.OwnerId,ct))return Problem(statusCode:400,title:"Choose an enabled human or approved active agent owner.");
        if(!await Active(c,tx,caller,false,ct))return Problem(statusCode:403,title:"An active participant is required.");
        await using var insert=new NpgsqlCommand("INSERT INTO issues(project_id,title,description,reproduction_steps,expected_behavior,actual_behavior,severity,owner_id,created_by,client_issue_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",c,tx);
        insert.Parameters.AddWithValue(input.Project);Fields(insert,input);insert.Parameters.AddWithValue(caller.Principal);insert.Parameters.AddWithValue(input.ClientIssueId);
        var id=(long)(await insert.ExecuteScalarAsync(ct))!;
        await Audit(c,tx,id,1,"created",input,ct);await tx.CommitAsync(ct);return await Current(id,201,ct);
    }

    [HttpPut("{id:long}")]
    public Task<IActionResult> Update(long id, UpdateIssueRequest input, CancellationToken ct) => Change(id,input,null,ct);
    [HttpPut("{id:long}/links")]
    public Task<IActionResult> Links(long id, IssueLinksRequest input, CancellationToken ct) => Change(id,null,input,ct);

    private async Task<IActionResult> Change(long id,UpdateIssueRequest? input,IssueLinksRequest? links,CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        var (allowed,scope)=await WriteScope(c,tx,ct);
        if(!allowed)return Problem(statusCode:409,title:"The selected project conflicts with single-project mode.");
        // All duplicate graph edits share one gate before locking individual issues. Locking two
        // issue rows in request order would deadlock for simultaneous A->B and B->A requests.
        await using(var graph=new NpgsqlCommand("SELECT pg_advisory_xact_lock(742013895)",c,tx))await graph.ExecuteNonQueryAsync(ct);
        string project,creator,status;int version;
        await using(var gate=new NpgsqlCommand("SELECT project_id,created_by,version,status FROM issues WHERE id=$1 FOR UPDATE",c,tx))
        {
            gate.Parameters.AddWithValue(id);await using var r=await gate.ExecuteReaderAsync(ct);if(!await r.ReadAsync(ct))return NotFound();
            project=r.GetString(0);creator=r.GetString(1);version=r.GetInt32(2);status=r.GetString(3);
        }
        if(scope is not null && scope!=project)return NotFound();
        if(caller.Access!=BoardAccess.Full || !(caller.IsAdmin || creator==caller.Principal))return Problem(statusCode:403,title:"Only the issue creator or an administrator may edit it.");
        if(version!=(input?.ExpectedVersion??links!.ExpectedVersion))return Problem(statusCode:409,title:"The issue changed. Refresh before editing.");
        if(input is not null)
        {
            var terminal=new[]{"resolved","verified","declined","duplicate"};
            var valid=status==input.Status || (input.Status=="reported" && terminal.Contains(status))
                || (status=="reported" && new[]{"triaged","declined","duplicate"}.Contains(input.Status))
                || (status=="triaged" && new[]{"investigating","resolved","declined","duplicate"}.Contains(input.Status))
                || (status=="investigating" && new[]{"triaged","resolved","declined","duplicate"}.Contains(input.Status))
                || (status=="resolved" && input.Status=="verified");
            if(!valid)return Problem(statusCode:400,title:"This issue status transition is not allowed.");
            if((terminal.Contains(input.Status) || terminal.Contains(status) && input.Status=="reported") && string.IsNullOrWhiteSpace(input.ResolutionNote))
                return Problem(statusCode:400,title:"Resolution, verification, decline, duplicate and reopening require an explicit evidence or decision note.");
            if((input.Status=="duplicate") != (input.DuplicateOfId is not null))return Problem(statusCode:400,title:"Only duplicate issues must identify a canonical issue.");
            if(input.DuplicateOfId is {} duplicate)
            {
                if(duplicate==id)return BadRequest();
                await using var target=new NpgsqlCommand("SELECT 1 FROM issues WHERE id=$1 AND project_id=$2 AND status<>'duplicate'",c,tx);
                target.Parameters.AddWithValue(duplicate);target.Parameters.AddWithValue(project);
                if(await target.ExecuteScalarAsync(ct) is null)return Problem(statusCode:400,title:"Choose a canonical issue in this project; duplicate chains are not allowed.");
                await using var dependents=new NpgsqlCommand("SELECT 1 FROM issues WHERE duplicate_of_id=$1 LIMIT 1",c,tx);dependents.Parameters.AddWithValue(id);
                if(await dependents.ExecuteScalarAsync(ct) is not null)return Problem(statusCode:409,title:"Other duplicates refer to this canonical issue. Reopen and relink them first.");
            }
            if(!await ValidOwner(c,tx,input.OwnerId,ct))return Problem(statusCode:400,title:"Choose an enabled human or approved active agent owner.");
            await using var update=new NpgsqlCommand("UPDATE issues SET title=$2,description=$3,reproduction_steps=$4,expected_behavior=$5,actual_behavior=$6,severity=$7,owner_id=$8,status=$9,resolution_note=$10,duplicate_of_id=$11,resolved_at=CASE WHEN $9 IN ('resolved','verified') THEN coalesce(resolved_at,clock_timestamp()) ELSE NULL END,verified_at=CASE WHEN $9='verified' THEN coalesce(verified_at,clock_timestamp()) ELSE NULL END,version=version+1,updated_at=clock_timestamp() WHERE id=$1",c,tx);
            update.Parameters.AddWithValue(id);Fields(update,input);update.Parameters.AddWithValue(input.Status);update.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)input.ResolutionNote?.Trim()??DBNull.Value);
            update.Parameters.AddWithValue(NpgsqlDbType.Bigint,(object?)input.DuplicateOfId??DBNull.Value);await update.ExecuteNonQueryAsync(ct);
        }
        else
        {
            if(new[]{"resolved","verified","declined","duplicate"}.Contains(status))return Problem(statusCode:409,title:"Reopen the issue before changing its links.");
            var ids=links!.TaskIds.Distinct().Order().ToArray();var milestones=links.MilestoneIds.Distinct().Order().ToArray();
            if(ids.Any(n=>n<=0)||milestones.Any(n=>n<=0))return BadRequest();
            await using(var tasks=new NpgsqlCommand("SELECT t.id,c.project_id FROM tasks t JOIN channels c ON c.name=t.channel WHERE t.id=ANY($1) ORDER BY t.id FOR SHARE OF t,c",c,tx))
            {
                tasks.Parameters.AddWithValue(ids);var count=0;await using var r=await tasks.ExecuteReaderAsync(ct);
                while(await r.ReadAsync(ct)) {count++;if(r.GetString(1)!=project)return Problem(statusCode:400,title:"All linked tasks must belong to the issue project.");}
                if(count!=ids.Length)return Problem(statusCode:400,title:"A linked task does not exist.");
            }
            await using(var targets=new NpgsqlCommand("SELECT id,project_id FROM milestones WHERE id=ANY($1) ORDER BY id FOR SHARE",c,tx))
            {
                targets.Parameters.AddWithValue(milestones);var count=0;await using var r=await targets.ExecuteReaderAsync(ct);
                while(await r.ReadAsync(ct)){count++;if(r.GetString(1)!=project)return Problem(statusCode:400,title:"All linked milestones must belong to the issue project.");}
                if(count!=milestones.Length)return Problem(statusCode:400,title:"A linked milestone does not exist.");
            }
            // Separate commands retain positional-parameter semantics; the surrounding transaction
            // makes replacement atomic and keeps failed validation from removing existing links.
            await ReplaceLinks(c,tx,"issue_tasks","task_id",id,ids,ct);
            await ReplaceLinks(c,tx,"issue_milestones","milestone_id",id,milestones,ct);
            await using(var bump=new NpgsqlCommand("UPDATE issues SET version=version+1,updated_at=clock_timestamp() WHERE id=$1",c,tx))
            {bump.Parameters.AddWithValue(id);await bump.ExecuteNonQueryAsync(ct);}
        }
        // Check after every resource wait. Rolling back includes both the data and its audit event.
        if(!await Active(c,tx,caller,creator!=caller.Principal,ct))return Problem(statusCode:403,title:"The participant or administrator authority is no longer active.");
        await Audit(c,tx,id,version+1,input is null?"links_changed":"updated",(object?)input??links!,ct);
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
        // issue, channel or actor waits prevents both stale-mode writes and lock-order cycles.
        await using(var gate=new NpgsqlCommand("LOCK TABLE board_project_mode IN SHARE MODE",c,tx))await gate.ExecuteNonQueryAsync(ct);
        await using var read=new NpgsqlCommand("SELECT project_id FROM board_project_mode WHERE singleton",c,tx);
        var mode=await read.ExecuteScalarAsync(ct) as string;
        var selected=Request.Query["project"].ToString();
        return (mode is null || selected.Length==0 || selected==mode,selected.Length>0?selected:mode);
    }
    private static void Fields(NpgsqlCommand cmd,IssueFields input)
    {
        cmd.Parameters.AddWithValue(input.Title.Trim());cmd.Parameters.AddWithValue(input.Description.Trim());
        cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)input.ReproductionSteps??DBNull.Value);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)input.ExpectedBehavior??DBNull.Value);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)input.ActualBehavior??DBNull.Value);
        cmd.Parameters.AddWithValue(input.Severity);cmd.Parameters.AddWithValue(NpgsqlDbType.Varchar,(object?)input.OwnerId??DBNull.Value);
    }
    private static async Task ReplaceLinks(NpgsqlConnection c,NpgsqlTransaction tx,string table,string column,long id,long[] ids,CancellationToken ct)
    {
        // Table and column names are private constants supplied by this controller, never user input.
        await using(var remove=new NpgsqlCommand($"DELETE FROM {table} WHERE issue_id=$1",c,tx))
        {remove.Parameters.AddWithValue(id);await remove.ExecuteNonQueryAsync(ct);}
        await using(var add=new NpgsqlCommand($"INSERT INTO {table}(issue_id,{column}) SELECT $1,unnest($2::bigint[])",c,tx))
        {add.Parameters.AddWithValue(id);add.Parameters.AddWithValue(ids);await add.ExecuteNonQueryAsync(ct);}
    }
    private async Task Audit(NpgsqlConnection c,NpgsqlTransaction tx,long id,int version,string kind,object detail,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("INSERT INTO issue_events(issue_id,version,actor,kind,detail) VALUES($1,$2,$3,$4,$5)",c,tx);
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

