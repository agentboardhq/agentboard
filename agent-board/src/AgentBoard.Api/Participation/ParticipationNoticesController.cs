using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Projects;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Participation;

public sealed class ParticipationNoticeQuery : IProjectRequest
{
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }
    [Range(1,long.MaxValue)] public long? TaskId { get; set; }
    [Range(0,long.MaxValue)] public long AfterId { get; set; }
    [Range(1,100)] public int Limit { get; set; } = 50;
    public bool UnreadOnly { get; set; } = true;
}
public sealed class AcknowledgeParticipationNotice
{
    [BoardMeta] public JsonElement Meta { get; set; }
}

[ApiController,Route("api/v1/tasks/participation-notices")]
public sealed class ParticipationNoticesController(NpgsqlDataSource db) : ControllerBase
{
    // Both removed and added explicit participants can discover the change. Whole-team recipients
    // follow current membership; departed members retain no team-derived inbox access.
    private const string Audience = """
        e.principal<>$2 AND (
          e.previous->'actorIds' ? $1 OR e.current->'actorIds' ? $1 OR EXISTS (
            SELECT 1 FROM team_members tm JOIN teams g ON g.id=tm.team_id AND g.archived_at IS NULL
            JOIN board_actors b ON b.agent_id=tm.agent_id
            WHERE b.id=$1 AND (e.previous->'teamIds' ? g.id::text OR e.current->'teamIds' ? g.id::text)))
        """;
    private const string Scope = """
        ($3::text IS NULL OR c.project_id=$3)
        AND (SELECT project_id IS NULL OR project_id=c.project_id OR c.project_id='board' FROM board_project_mode WHERE singleton)
        """;
    private bool PersonalCaller => HttpContext.Caller() is { Access:BoardAccess.Full,ActorId:not null,Principal:not null };
    private void IdentityParameters(NpgsqlCommand cmd,string? project)
    {
        var caller=HttpContext.Caller();cmd.Parameters.AddWithValue(caller.ActorId!);cmd.Parameters.AddWithValue(caller.Principal!);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Text,(object?)project??DBNull.Value);
    }

    [HttpGet]
    public async Task<IActionResult> Read([FromQuery] ParticipationNoticeQuery query,CancellationToken ct)
    {
        if(!PersonalCaller)return Problem(statusCode:403,title:"Use your own full board credential to read participation notices.");
        await using var cmd=db.CreateCommand($"""
            SELECT e.id,e.task_id,t.title,e.version,e.principal,e.previous,e.current,e.reason,e.occurred_at,r.acknowledged_at
            FROM task_participation_events e JOIN tasks t ON t.id=e.task_id JOIN channels c ON c.name=t.channel
            LEFT JOIN task_participation_receipts r ON r.event_id=e.id AND r.actor_id=$1
            WHERE {Audience} AND {Scope} AND e.id>$4 AND (NOT $5 OR r.event_id IS NULL)
              AND ($6::bigint IS NULL OR e.task_id=$6)
            ORDER BY e.id LIMIT $7
            """);
        IdentityParameters(cmd,query.Project);cmd.Parameters.AddWithValue(query.AfterId);cmd.Parameters.AddWithValue(query.UnreadOnly);
        cmd.Parameters.AddWithValue(NpgsqlDbType.Bigint,(object?)query.TaskId??DBNull.Value);cmd.Parameters.AddWithValue(query.Limit+1);
        var items=new List<object>();long cursor=query.AfterId;bool more=false;
        await using var r=await cmd.ExecuteReaderAsync(ct);
        while(await r.ReadAsync(ct))
        {
            if(items.Count==query.Limit){more=true;break;}cursor=r.GetInt64(0);
            items.Add(new {id=cursor,taskId=r.GetInt64(1),taskTitle=r.GetString(2),version=r.GetInt32(3),principal=r.GetString(4),
                previous=JsonSerializer.Deserialize<JsonElement>(r.GetString(5)),current=JsonSerializer.Deserialize<JsonElement>(r.GetString(6)),
                reason=r.GetString(7),occurredAt=r.GetDateTime(8),acknowledgedAt=r.IsDBNull(9)?(DateTime?)null:r.GetDateTime(9)});
        }
        return Ok(new {items,hasMore=more,nextCursor=cursor,informational=true});
    }

    [HttpPost("{eventId:long}/acknowledge")]
    public async Task<IActionResult> Acknowledge(long eventId,[FromQuery] ParticipationNoticeQuery query,
        AcknowledgeParticipationNotice input,CancellationToken ct)
    {
        if(!PersonalCaller)return Problem(statusCode:403,title:"Use your own full board credential to acknowledge participation notices.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        await using(var gate=new NpgsqlCommand("LOCK TABLE board_project_mode IN SHARE MODE",c,tx))await gate.ExecuteNonQueryAsync(ct);
        await using(var target=new NpgsqlCommand($"""
            SELECT e.id FROM task_participation_events e JOIN tasks t ON t.id=e.task_id JOIN channels c ON c.name=t.channel
            WHERE e.id=$4 AND {Audience} AND {Scope} FOR SHARE OF e
            """,c,tx))
        {
            IdentityParameters(target,query.Project);target.Parameters.AddWithValue(eventId);
            if(await target.ExecuteScalarAsync(ct) is null)return NotFound();
        }
        // Write the receipt before the final credential check so a conflicting retry cannot make a
        // revoked caller wait after its authority was checked. A refusal rolls back the receipt.
        await using(var save=new NpgsqlCommand("""
            INSERT INTO task_participation_receipts(event_id,actor_id,meta) VALUES($1,$2,$3)
            ON CONFLICT(event_id,actor_id) DO NOTHING
            """,c,tx))
        {
            save.Parameters.AddWithValue(eventId);save.Parameters.AddWithValue(HttpContext.Caller().ActorId!);
            save.Parameters.Add(Meta.Parameter(input.Meta.Supplied()));await save.ExecuteNonQueryAsync(ct);
        }
        var caller=HttpContext.Caller();
        if(caller.IsHumanSession)
        {
            if(await LiveAuthority.HumanAsync(c,tx,caller,ct) is null)return Problem(statusCode:403,title:"Your session expired or was revoked. Nothing was acknowledged.");
        }
        else if(!caller.LocalAdminToken)
        {
            if(caller.AgentId is null || caller.CredentialHash is null)return Problem(statusCode:403,title:"A current personal credential is required.");
            await using var live=new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE",c,tx);
            live.Parameters.AddWithValue(caller.AgentId);live.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
            if(await live.ExecuteScalarAsync(ct) is null)return Problem(statusCode:403,title:"Your credential was revoked. Nothing was acknowledged.");
        }
        await tx.CommitAsync(ct);return Ok(new {id=eventId,acknowledged=true,informational=true});
    }
}
