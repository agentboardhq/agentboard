using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using AgentBoard.Api.Coordination;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Security;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Participation;

internal static class InitialTaskParticipation
{
    private static readonly string Empty = Serialize(new());
    private static string Serialize(TaskParticipantSelection input) => JsonSerializer.Serialize(new {
        actorIds=input.ActorIds.Order(StringComparer.Ordinal).ToArray(),
        teamIds=input.TeamIds.Order(StringComparer.Ordinal).ToArray(),leadActorId=input.LeadActorId });

    internal static string Snapshot(TaskParticipantSelection? input)
    {
        if(input is null)return Empty;
        var errors=new List<ValidationResult>();
        if(!Validator.TryValidateObject(input,new(input),errors,true))
            throw new CoordinationRequestException(string.Join(" ",errors.Select(e=>e.ErrorMessage)));
        return Serialize(input);
    }

    internal static async Task VerifyRetryAsync(NpgsqlConnection c,NpgsqlTransaction tx,long id,string snapshot,CancellationToken ct)
    {
        // A missing origin means an originally empty selection, including tasks predating this feature.
        // Later edits never overwrite the origin, so accepted retries survive membership and profile changes.
        await using var cmd=new NpgsqlCommand("""
            SELECT coalesce((SELECT creation_selection FROM task_participation WHERE task_id=$1),$2::jsonb)=$3::jsonb
            """,c,tx);
        cmd.Parameters.AddWithValue(id);cmd.Parameters.AddWithValue(Empty);cmd.Parameters.AddWithValue(snapshot);
        if(await cmd.ExecuteScalarAsync(ct) is not true)
            throw new CoordinationConflictException("This clientTaskId was already used with different participant selections.");
    }

    internal static async Task<bool> CreateAsync(NpgsqlConnection c,NpgsqlTransaction tx,long id,
        TaskParticipantSelection? input,string snapshot,JsonElement? meta,BoardCaller? caller,CancellationToken ct)
    {
        if(snapshot==Empty)return false;
        if(caller is null || caller.Access!=BoardAccess.Full)throw new TaskParticipationAuthorityException();
        foreach(var actor in input!.ActorIds.Order(StringComparer.Ordinal))
            if(!await ParticipationTargets.LockActorAsync(c,tx,actor,ct))
                throw new CoordinationRequestException("Choose an enabled human or approved active agent for initial participation.");
        foreach(var team in input.TeamIds.Order(StringComparer.Ordinal))
        {
            await using var target=new NpgsqlCommand("SELECT id FROM teams WHERE id=$1 AND archived_at IS NULL FOR SHARE",c,tx);
            target.Parameters.AddWithValue(team);
            if(await target.ExecuteScalarAsync(ct) is null)throw new CoordinationRequestException("Choose an active team for initial participation.");
        }
        // Creation already locks the new task. Recheck credentials after target waits, before relying
        // on the creator right. Selecting participants never borrows the selected actors' authority.
        if(caller.IsHumanSession)
        {
            if(await LiveAuthority.HumanAsync(c,tx,caller,ct) is null)throw new TaskParticipationAuthorityException();
        }
        else if(!caller.LocalAdminToken)
        {
            if(caller.AgentId is null || caller.CredentialHash is null)throw new TaskParticipationAuthorityException();
            await using var live=new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE",c,tx);
            live.Parameters.AddWithValue(caller.AgentId);live.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
            if(await live.ExecuteScalarAsync(ct) is null)throw new TaskParticipationAuthorityException();
        }
        await using(var create=new NpgsqlCommand("INSERT INTO task_participation(task_id,version,lead_actor_id,creation_selection) VALUES($1,2,$2,$3)",c,tx))
        {
            create.Parameters.AddWithValue(id);create.Parameters.AddWithValue(NpgsqlDbType.Varchar,(object?)input.LeadActorId??DBNull.Value);
            create.Parameters.AddWithValue(NpgsqlDbType.Jsonb,snapshot);await create.ExecuteNonQueryAsync(ct);
        }
        foreach(var (table,column,values) in new[]{("task_participant_actors","actor_id",input.ActorIds),("task_participant_teams","team_id",input.TeamIds)})
        {
            await using var add=new NpgsqlCommand($"INSERT INTO {table}(task_id,{column}) SELECT $1,unnest($2::varchar[])",c,tx);
            add.Parameters.AddWithValue(id);add.Parameters.AddWithValue(values);await add.ExecuteNonQueryAsync(ct);
        }
        await using var audit=new NpgsqlCommand("""
            INSERT INTO task_participation_events(task_id,version,principal,previous,current,reason,meta)
            VALUES($1,2,$2,$3,$4,'Initial task participants',$5)
            """,c,tx);
        audit.Parameters.AddWithValue(id);audit.Parameters.AddWithValue(caller.Principal!);
        audit.Parameters.AddWithValue(NpgsqlDbType.Jsonb,Empty);audit.Parameters.AddWithValue(NpgsqlDbType.Jsonb,snapshot);
        audit.Parameters.Add(Meta.Parameter(meta));await audit.ExecuteNonQueryAsync(ct);
        return true;
    }
}

public sealed class TaskParticipationAuthorityException : Exception;
