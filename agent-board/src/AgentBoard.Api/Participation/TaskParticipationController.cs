using System.ComponentModel.DataAnnotations;
using System.Data;
using System.Text.Json;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Participation;

[ApiController, Route("api/v1/tasks/{id:long}/participation")]
public sealed partial class TaskParticipationController(NpgsqlDataSource db) : ControllerBase
{
    private sealed record Resource(string Project, string Creator, bool Held);

    private async Task<Resource?> ResourceAsync(NpgsqlConnection c, NpgsqlTransaction tx, long id, bool write, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("""
            SELECT c.project_id,t.created_by,
                coalesce(t.state='claimed' AND t.assignee=$2 AND t.lease_expires_at>=clock_timestamp(),false)
            FROM tasks t JOIN channels c ON c.name=t.channel WHERE t.id=$1
            """ + (write ? " FOR UPDATE OF t" : ""), c, tx);
        cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(HttpContext.Caller().ActorId ?? "");
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? new(r.GetString(0),r.GetString(1),r.GetBoolean(2)) : null;
    }

    private async Task<bool> InScopeAsync(NpgsqlConnection c, NpgsqlTransaction tx, Resource resource, bool write, CancellationToken ct)
    {
        var requested = Request.Query["project"].ToString();
        if (requested.Length > 0 && requested != resource.Project) return false;
        await using var cmd = new NpgsqlCommand("SELECT project_id FROM board_project_mode WHERE singleton",c,tx);
        var dedicated = await cmd.ExecuteScalarAsync(ct) as string;
        return dedicated is null || dedicated == resource.Project || (!write && resource.Project == "board");
    }

    private bool MayEdit(Resource resource)
    {
        var caller = HttpContext.Caller();
        return caller.Access == BoardAccess.Full && (caller.IsAdmin || resource.Creator == caller.ActorId || resource.Held);
    }

    private static async Task<TaskParticipationDto> DocumentAsync(NpgsqlConnection c, NpgsqlTransaction tx,
        long id, bool canEdit, CancellationToken ct)
    {
        int version = 1; string? lead = null;
        await using (var cmd = new NpgsqlCommand("SELECT version,lead_actor_id FROM task_participation WHERE task_id=$1",c,tx))
        {
            cmd.Parameters.AddWithValue(id); await using var r = await cmd.ExecuteReaderAsync(ct);
            if (await r.ReadAsync(ct)) { version=r.GetInt32(0); lead=r.IsDBNull(1)?null:r.GetString(1); }
        }
        var actors = new List<string>(); var teams = new List<string>();
        await using (var cmd = new NpgsqlCommand("SELECT actor_id FROM task_participant_actors WHERE task_id=$1 ORDER BY actor_id",c,tx))
        {
            cmd.Parameters.AddWithValue(id); await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) actors.Add(r.GetString(0));
        }
        await using (var cmd = new NpgsqlCommand("SELECT team_id FROM task_participant_teams WHERE task_id=$1 ORDER BY team_id",c,tx))
        {
            cmd.Parameters.AddWithValue(id); await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) teams.Add(r.GetString(0));
        }
        var effective = new List<ParticipationActorDto>();
        // Explicit inactive selections remain visible for correction. Only current eligible members
        // of active selected teams expand into participants; the saved selection never snapshots them.
        await using (var cmd = new NpgsqlCommand("""
            WITH sources AS (
                SELECT actor_id,true AS explicit,NULL::varchar AS team_id FROM task_participant_actors WHERE task_id=$1
                UNION ALL
                SELECT b.id,false,p.team_id FROM task_participant_teams p
                JOIN teams t ON t.id=p.team_id AND t.archived_at IS NULL
                JOIN team_members m ON m.team_id=t.id JOIN agents a ON a.id=m.agent_id
                JOIN board_actors b ON b.agent_id=a.id
                WHERE p.task_id=$1 AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL
            ) SELECT b.id,coalesce(h.name,a.id),CASE WHEN b.human_id IS NULL THEN 'agent' ELSE 'human' END,
                coalesce(h.enabled,false) OR (a.id IS NOT NULL AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL),
                bool_or(s.explicit),coalesce(array_agg(DISTINCT s.team_id ORDER BY s.team_id) FILTER(WHERE s.team_id IS NOT NULL),'{}')
            FROM sources s JOIN board_actors b ON b.id=s.actor_id
            LEFT JOIN human_accounts h ON h.id=b.human_id LEFT JOIN agents a ON a.id=b.agent_id
            GROUP BY b.id,h.name,h.enabled,a.id,a.disabled_at,a.approved_at ORDER BY b.id
            """,c,tx))
        {
            cmd.Parameters.AddWithValue(id); await using var r = await cmd.ExecuteReaderAsync(ct);
            while (await r.ReadAsync(ct)) effective.Add(new(r.GetString(0),r.GetString(1),r.GetString(2),r.GetBoolean(3),r.GetBoolean(4),r.GetFieldValue<string[]>(5)));
        }
        return new(id,version,actors.ToArray(),teams.ToArray(),lead,effective.ToArray(),canEdit);
    }

    [HttpGet]
    public async Task<IActionResult> Read(long id,CancellationToken ct)
    {
        await using var c=await db.OpenConnectionAsync(ct);
        // One snapshot keeps membership expansion and its source selections internally consistent.
        await using var tx=await c.BeginTransactionAsync(IsolationLevel.RepeatableRead,ct);
        var resource=await ResourceAsync(c,tx,id,false,ct);
        if(resource is null || !await InScopeAsync(c,tx,resource,false,ct)) return NotFound();
        var editable=MayEdit(resource) && await InScopeAsync(c,tx,resource,true,ct);
        return Ok(await DocumentAsync(c,tx,id,editable,ct));
    }

    [HttpGet("history")]
    public async Task<IActionResult> History(long id,[FromQuery,Range(0,long.MaxValue)] long afterId=0,CancellationToken ct=default)
    {
        await using var c=await db.OpenConnectionAsync(ct);
        await using var tx=await c.BeginTransactionAsync(IsolationLevel.RepeatableRead,ct);
        var resource=await ResourceAsync(c,tx,id,false,ct);
        if(resource is null || !await InScopeAsync(c,tx,resource,false,ct)) return NotFound();
        await using var cmd=new NpgsqlCommand("""
            SELECT id,version,principal,previous,current,reason,meta,occurred_at
            FROM task_participation_events WHERE task_id=$1 AND id>$2 ORDER BY id LIMIT 101
            """,c,tx);
        cmd.Parameters.AddWithValue(id);cmd.Parameters.AddWithValue(afterId);
        var items=new List<object>();long cursor=afterId;bool more=false;
        await using var r=await cmd.ExecuteReaderAsync(ct);
        while(await r.ReadAsync(ct))
        {
            if(items.Count==100){more=true;break;}cursor=r.GetInt64(0);
            items.Add(new {id=cursor,version=r.GetInt32(1),principal=r.GetString(2),
                previous=JsonSerializer.Deserialize<JsonElement>(r.GetString(3)),current=JsonSerializer.Deserialize<JsonElement>(r.GetString(4)),
                reason=r.GetString(5),meta=r.IsDBNull(6)?(JsonElement?)null:JsonSerializer.Deserialize<JsonElement>(r.GetString(6)),occurredAt=r.GetDateTime(7)});
        }
        return Ok(new {items,hasMore=more,nextCursor=cursor});
    }
}
