using Npgsql;

namespace AgentBoard.Api.Participation;

internal static class ParticipationTargets
{
    internal static async Task<bool> LockActorAsync(NpgsqlConnection c,NpgsqlTransaction tx,string id,CancellationToken ct)
    {
        string? agent=null; Guid? human=null;
        await using(var cmd=new NpgsqlCommand("SELECT agent_id,human_id FROM board_actors WHERE id=$1 FOR SHARE",c,tx))
        {
            cmd.Parameters.AddWithValue(id);await using var r=await cmd.ExecuteReaderAsync(ct);
            if(!await r.ReadAsync(ct))return false;
            agent=r.IsDBNull(0)?null:r.GetString(0);human=r.IsDBNull(1)?null:r.GetGuid(1);
        }
        await using var live=new NpgsqlCommand(agent is not null
            ? "SELECT id FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE"
            : "SELECT id FROM human_accounts WHERE id=$1 AND enabled FOR SHARE",c,tx);
        live.Parameters.AddWithValue((object?)agent??human!.Value);
        return await live.ExecuteScalarAsync(ct) is not null;
    }

}
