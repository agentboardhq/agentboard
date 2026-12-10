using System.Text.Json;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Participation;

public sealed partial class TaskParticipationController
{
    private async Task<bool> LiveEditorAsync(NpgsqlConnection c,NpgsqlTransaction tx,long id,CancellationToken ct)
    {
        var caller=HttpContext.Caller();if(caller.Access!=BoardAccess.Full)return false;
        bool admin=caller.LocalAdminToken;
        if(caller.IsHumanSession)
        {
            var live=await LiveAuthority.HumanAsync(c,tx,caller,ct);if(live is null)return false;
            admin=live.Value.Admin;
        }
        else if(!admin)
        {
            if(caller.AgentId is null || caller.CredentialHash is null)return false;
            await using var live=new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE",c,tx);
            live.Parameters.AddWithValue(caller.AgentId);live.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
            if(await live.ExecuteScalarAsync(ct) is null)return false;
        }
        // Evaluate expiry after every resource, target and credential wait. The locking SELECT's
        // predicate may have been evaluated before its wait, so its earlier Held value is advisory.
        var resource=await ResourceAsync(c,tx,id,false,ct);
        return resource is not null && (admin || resource.Creator==caller.ActorId || resource.Held);
    }

    private static object Selection(TaskParticipationDto value) => new {actorIds=value.ActorIds,teamIds=value.TeamIds,leadActorId=value.LeadActorId};

    [HttpPut]
    public async Task<IActionResult> Replace(long id,ReplaceTaskParticipationRequest input,CancellationToken ct)
    {
        if(string.IsNullOrWhiteSpace(input.Reason))return Problem(statusCode:400,title:"Explain the participation change.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        // Match project-mode writers' gate before locking a resource; a scope switch cannot commit
        // between this check and the write, nor invert its mode-to-resource lock order.
        await using(var gate=new NpgsqlCommand("LOCK TABLE board_project_mode IN SHARE MODE",c,tx))await gate.ExecuteNonQueryAsync(ct);
        var resource=await ResourceAsync(c,tx,id,true,ct);
        if(resource is null || !await InScopeAsync(c,tx,resource,true,ct))return NotFound();
        if(!MayEdit(resource))return Problem(statusCode:403,title:"Only the creator, current executor or administrator may edit participation.");
        var previous=await DocumentAsync(c,tx,id,true,ct);
        if(previous.Version!=input.ExpectedVersion)return Problem(statusCode:409,title:"Participation changed. Reload before replacing it.");
        var actors=input.ActorIds.Order(StringComparer.Ordinal).ToArray();var teams=input.TeamIds.Order(StringComparer.Ordinal).ToArray();
        foreach(var actor in actors.Except(previous.ActorIds,StringComparer.Ordinal))
            if(!await ParticipationTargets.LockActorAsync(c,tx,actor,ct))return Problem(statusCode:400,title:"Choose an enabled human or approved active agent.");
        foreach(var team in teams.Except(previous.TeamIds,StringComparer.Ordinal))
        {
            await using var target=new NpgsqlCommand("SELECT id FROM teams WHERE id=$1 AND archived_at IS NULL FOR SHARE",c,tx);
            target.Parameters.AddWithValue(team);
            if(await target.ExecuteScalarAsync(ct) is null)return Problem(statusCode:400,title:"Choose an active team.");
        }
        if(!await LiveEditorAsync(c,tx,id,ct))return Problem(statusCode:403,title:"Editing authority expired or was revoked. Nothing was changed.");
        if(actors.SequenceEqual(previous.ActorIds) && teams.SequenceEqual(previous.TeamIds) && input.LeadActorId==previous.LeadActorId)
            return Ok(previous);
        await using(var save=new NpgsqlCommand("""
            INSERT INTO task_participation(task_id,version,lead_actor_id) VALUES($1,2,$2)
            ON CONFLICT(task_id) DO UPDATE SET version=task_participation.version+1,lead_actor_id=EXCLUDED.lead_actor_id
            """,c,tx))
        {
            save.Parameters.AddWithValue(id);save.Parameters.AddWithValue(NpgsqlDbType.Varchar,(object?)input.LeadActorId??DBNull.Value);
            await save.ExecuteNonQueryAsync(ct);
        }
        foreach(var (table,column,values) in new[] {
            ("task_participant_actors","actor_id",actors), ("task_participant_teams","team_id",teams) })
        {
            await using var remove=new NpgsqlCommand($"DELETE FROM {table} WHERE task_id=$1",c,tx);
            remove.Parameters.AddWithValue(id);await remove.ExecuteNonQueryAsync(ct);
            await using var add=new NpgsqlCommand($"INSERT INTO {table}(task_id,{column}) SELECT $1,unnest($2::varchar[])",c,tx);
            add.Parameters.AddWithValue(id);add.Parameters.AddWithValue(values);await add.ExecuteNonQueryAsync(ct);
        }
        var current=await DocumentAsync(c,tx,id,true,ct);
        await using(var audit=new NpgsqlCommand("""
            INSERT INTO task_participation_events(task_id,version,principal,previous,current,reason,meta)
            VALUES($1,$2,$3,$4,$5,$6,$7)
            """,c,tx))
        {
            audit.Parameters.AddWithValue(id);audit.Parameters.AddWithValue(current.Version);audit.Parameters.AddWithValue(HttpContext.Caller().Principal!);
            audit.Parameters.AddWithValue(NpgsqlDbType.Jsonb,JsonSerializer.Serialize(Selection(previous)));
            audit.Parameters.AddWithValue(NpgsqlDbType.Jsonb,JsonSerializer.Serialize(Selection(current)));
            audit.Parameters.AddWithValue(input.Reason.Trim());audit.Parameters.Add(Meta.Parameter(input.SuppliedMeta));await audit.ExecuteNonQueryAsync(ct);
        }
        await tx.CommitAsync(ct);return Ok(current);
    }
}
