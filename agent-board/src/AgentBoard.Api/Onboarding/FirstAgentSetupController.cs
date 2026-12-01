using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Onboarding;

public sealed record FirstAgentState(string State, long Version, string? AgentId, string? UpdatedBy, DateTime UpdatedAt);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class FirstAgentChange
{
    [Range(0,long.MaxValue)] public long ExpectedVersion { get; set; }
    [Required, RegularExpression("^(skip|verify|reopen)$")] public string Action { get; set; } = "";
    [StringLength(80)] public string? AgentId { get; set; }
}

[ApiController, Route("api/v1/first-agent-setup"), AdminOnly]
public sealed class FirstAgentSetupController(NpgsqlDataSource db) : ControllerBase
{
    private static async Task<FirstAgentState> Read(NpgsqlConnection c, NpgsqlTransaction? tx, bool locking, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT state,version,agent_id,updated_by,updated_at FROM first_agent_setup WHERE singleton" + (locking ? " FOR UPDATE" : ""),c,tx);
        await using var r = await cmd.ExecuteReaderAsync(ct); await r.ReadAsync(ct);
        return new(r.GetString(0),r.GetInt64(1),r.IsDBNull(2)?null:r.GetString(2),r.IsDBNull(3)?null:r.GetString(3),r.GetDateTime(4));
    }
    [HttpGet]
    public async Task<FirstAgentState> Get(CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        return await Read(c,null,false,ct);
    }
    [HttpPut]
    public async Task<IActionResult> Put(FirstAgentChange input,CancellationToken ct)
    {
        if(input.Action != "verify" && input.AgentId is not null)
            return Problem(statusCode:400,title:"Only verification selects an agent.");
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        var current = await Read(c,tx,true,ct);
        if(current.Version != input.ExpectedVersion) return Problem(statusCode:409,title:"Setup changed. Re-read before continuing.");
        if(input.Action == "verify")
        {
            if(string.IsNullOrWhiteSpace(input.AgentId)) return Problem(statusCode:400,title:"Select the agent you connected.");
            // Hold the selected identity through commit so a concurrent revocation cannot be mistaken
            // for a verified connection. This records past authentication, never host liveness.
            await using var agent = new NpgsqlCommand("SELECT last_seen_at FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE",c,tx);
            agent.Parameters.AddWithValue(input.AgentId);
            if(await agent.ExecuteScalarAsync(ct) is not DateTime)
                return Problem(statusCode:409,title:"That approved agent has no authenticated request, or is no longer available.");
        }
        var caller=HttpContext.Caller();
        if(!await LiveAuthority.AdminAsync(c,tx,caller,ct)) return Problem(statusCode:403,title:"Administrator authority is no longer active.");
        await using var update = new NpgsqlCommand("UPDATE first_agent_setup SET state=$1,version=version+1,agent_id=$2,updated_by=$3,updated_at=clock_timestamp() WHERE singleton",c,tx);
        update.Parameters.AddWithValue(input.Action == "verify" ? "complete" : input.Action == "skip" ? "skipped" : "pending");
        update.Parameters.AddWithValue((object?)input.AgentId ?? DBNull.Value);
        update.Parameters.AddWithValue(caller.Principal!);
        await update.ExecuteNonQueryAsync(ct);
        var result=await Read(c,tx,false,ct);
        await tx.CommitAsync(ct);
        return Ok(result);
    }
}
