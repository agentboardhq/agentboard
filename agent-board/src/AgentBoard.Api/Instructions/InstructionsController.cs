using System.ComponentModel.DataAnnotations;
using System.Data;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Instructions;

public sealed record InstructionDocument(string Scope,long Version,string Markdown,long? ReviewedSharedVersion,string ReviewNote,string? UpdatedBy,DateTime? UpdatedAt);
public sealed record Adoption(string Context,long SharedVersion,long AgentVersion,DateTime ReportedAt,bool Stale);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class InstructionChange
{
    [Range(0,long.MaxValue)] public long ExpectedVersion { get; set; }
    [Range(0,long.MaxValue)] public long ExpectedSharedVersion { get; set; }
    [StringLength(16000)] public string? Markdown { get; set; }
    [Range(1,long.MaxValue)] public long? RestoreVersion { get; set; }
    public bool Reviewed { get; set; }
    [StringLength(2000)] public string ReviewNote { get; set; } = "";
}
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class LoadedInstructions
{
    [Required,RegularExpression("^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$")] public string Context { get; set; } = "";
    [Range(0,long.MaxValue)] public long SharedVersion { get; set; }
    [Range(0,long.MaxValue)] public long AgentVersion { get; set; }
}

[ApiController,Route("api/v1/instructions")]
public sealed class InstructionsController(NpgsqlDataSource db,CovenantStore covenant) : ControllerBase
{
    const string Columns="scope,version,markdown,reviewed_shared_version,review_note,updated_by,updated_at";
    const string Notice="These documents describe behavior, not permission. Agent additions supplement shared rules; they cannot remove them or override the covenant, actual access controls, host policy or higher-priority human/harness instructions. Review contradictory instructions with the human. Saving never loads model context or wakes a session. Adoption is self-reported, not verified execution.";
    static InstructionDocument Row(NpgsqlDataReader r)=>new(r.GetString(0),r.GetInt64(1),r.GetString(2),r.IsDBNull(3)?null:r.GetInt64(3),r.GetString(4),r.IsDBNull(5)?null:r.GetString(5),r.IsDBNull(6)?null:r.GetDateTime(6));
    static async Task<InstructionDocument> Read(NpgsqlConnection c,NpgsqlTransaction tx,string scope,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("SELECT "+Columns+" FROM instruction_documents WHERE scope=$1",c,tx);cmd.Parameters.AddWithValue(scope);
        await using var rows=await cmd.ExecuteReaderAsync(ct);
        return await rows.ReadAsync(ct)?Row(rows):new(scope,0,"",null,"",null,null);
    }
    static async Task<bool> Exists(NpgsqlConnection c,NpgsqlTransaction tx,string agent,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1)",c,tx);cmd.Parameters.AddWithValue(agent);return await cmd.ExecuteScalarAsync(ct) is true;
    }
    // One rare-edit lock orders shared changes, agent reviews and adoption reports. A report cannot
    // label an old bundle current while an instruction save is committing alongside it.
    static async Task Lock(NpgsqlConnection c,NpgsqlTransaction tx,bool write,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("SELECT scope FROM instruction_documents WHERE scope='board' FOR "+(write?"UPDATE":"SHARE"),c,tx);await cmd.ExecuteScalarAsync(ct);
    }
    [HttpGet("effective")]
    public async Task<IActionResult> Effective(CancellationToken ct,[FromQuery]string? agentId=null)
    {
        agentId ??= HttpContext.Caller().AgentId;
        await using var c=await db.OpenConnectionAsync(ct);
        await using var tx=await c.BeginTransactionAsync(IsolationLevel.RepeatableRead,ct);
        if(agentId is not null && !await Exists(c,tx,agentId,ct)) return NotFound();
        var shared=await Read(c,tx,"board",ct);
        var specific=agentId is null?null:await Read(c,tx,"agent:"+agentId,ct);
        var needsReview=specific is { Markdown.Length: > 0 } && specific.ReviewedSharedVersion!=shared.Version;
        var loaded=new List<Adoption>();
        if(agentId is not null)
        {
            await using var cmd=new NpgsqlCommand("SELECT context,shared_version,agent_version,reported_at FROM instruction_adoptions WHERE agent_id=$1 ORDER BY reported_at DESC LIMIT 20",c,tx);cmd.Parameters.AddWithValue(agentId);
            await using var rows=await cmd.ExecuteReaderAsync(ct);
            while(await rows.ReadAsync(ct)) loaded.Add(new(rows.GetString(0),rows.GetInt64(1),rows.GetInt64(2),rows.GetDateTime(3),rows.GetInt64(1)!=shared.Version || rows.GetInt64(2)!=specific!.Version));
        }
        var rule=await covenant.GetAsync(ct);
        string Source(InstructionDocument d)=>$"## {d.Scope} · version {d.Version}\nAuthor: {d.UpdatedBy ?? "not configured"} · Updated: {d.UpdatedAt?.ToString("O") ?? "never"}\n\n{d.Markdown}\n";
        var markdown=$"# AgentBoard instructions\n\n{Notice}\n\n## Immutable board covenant\n{rule.Text}\n\n"+Source(shared)+(specific is null?"":"\n"+Source(specific));
        if(needsReview) markdown+="\nREVIEW REQUIRED: agent additions have not been reviewed against this shared version.\n";
        await tx.CommitAsync(ct);
        return Ok(new {agentId,shared,agent=specific,needsReview,reviewNotice="Version review is explicit; semantic conflicts are not automatically detected. Flag them in the review note and consult the human.",notice=Notice,markdown,adoptions=loaded});
    }
    [HttpGet("history")]
    public async Task<IActionResult> History(CancellationToken ct,[FromQuery]string? agentId=null,[FromQuery]long beforeVersion=long.MaxValue)
    {
        if(beforeVersion<1)return BadRequest();
        var scope=agentId is null?"board":"agent:"+agentId;
        await using var c=await db.OpenConnectionAsync(ct);
        await using var cmd=new NpgsqlCommand("SELECT "+Columns+" FROM instruction_revisions WHERE scope=$1 AND version<$2 ORDER BY version DESC LIMIT 21",c);
        cmd.Parameters.AddWithValue(scope);cmd.Parameters.AddWithValue(beforeVersion);
        var items=new List<InstructionDocument>();await using var rows=await cmd.ExecuteReaderAsync(ct);
        while(await rows.ReadAsync(ct))items.Add(Row(rows));
        var more=items.Count>20;if(more)items.RemoveAt(20);
        return Ok(new{items,hasMore=more,nextBeforeVersion=items.LastOrDefault()?.Version});
    }
    [HttpPut,AdminOnly]
    public async Task<IActionResult> Save(InstructionChange input,CancellationToken ct,[FromQuery]string? agentId=null)
    {
        if((input.Markdown is null)==(input.RestoreVersion is null))return Problem(statusCode:400,title:"Provide markdown or restoreVersion, not both.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        await Lock(c,tx,true,ct);
        if(agentId is not null && !await Exists(c,tx,agentId,ct))return NotFound();
        var shared=await Read(c,tx,"board",ct);var scope=agentId is null?"board":"agent:"+agentId;var current=await Read(c,tx,scope,ct);
        if(current.Version!=input.ExpectedVersion || shared.Version!=input.ExpectedSharedVersion)return Problem(statusCode:409,title:"Instructions changed. Read and review the current versions before saving.");
        var markdown=input.Markdown;
        if(input.RestoreVersion is {} restore)
        {
            await using var old=new NpgsqlCommand("SELECT markdown FROM instruction_revisions WHERE scope=$1 AND version=$2",c,tx);old.Parameters.AddWithValue(scope);old.Parameters.AddWithValue(restore);
            markdown=await old.ExecuteScalarAsync(ct) as string;if(markdown is null)return NotFound();
        }
        if(!await LiveAuthority.AdminAsync(c,tx,HttpContext.Caller(),ct))return Problem(statusCode:403,title:"Administrator authority is no longer active.");
        await using var save=new NpgsqlCommand("""
            INSERT INTO instruction_documents(scope,version,markdown,reviewed_shared_version,review_note,updated_by,updated_at)
            VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()) ON CONFLICT(scope) DO UPDATE SET
            version=excluded.version,markdown=excluded.markdown,reviewed_shared_version=excluded.reviewed_shared_version,
            review_note=excluded.review_note,updated_by=excluded.updated_by,updated_at=excluded.updated_at
            """,c,tx);
        save.Parameters.AddWithValue(scope);save.Parameters.AddWithValue(current.Version+1);save.Parameters.AddWithValue(markdown!);
        save.Parameters.Add(new NpgsqlParameter { NpgsqlDbType=NpgsqlTypes.NpgsqlDbType.Bigint,Value=agentId is not null && input.Reviewed?(object)shared.Version:DBNull.Value });
        save.Parameters.AddWithValue(input.ReviewNote+(input.RestoreVersion is {} v?$"\nRestored content from version {v}.":""));save.Parameters.AddWithValue(HttpContext.Caller().Principal!);
        await save.ExecuteNonQueryAsync(ct);
        await using(var revision=new NpgsqlCommand("INSERT INTO instruction_revisions SELECT * FROM instruction_documents WHERE scope=$1",c,tx))
        {revision.Parameters.AddWithValue(scope);await revision.ExecuteNonQueryAsync(ct);}
        var result=await Read(c,tx,scope,ct);
        // Account/session locks exclude revocation, but cannot stop time passing during a document
        // or history write. Recheck after those waits so an expired editor publishes neither revision.
        if(!await LiveAuthority.AdminAsync(c,tx,HttpContext.Caller(),ct))
            return Problem(statusCode:403,title:"Administrator authority is no longer active.");
        await tx.CommitAsync(ct);return Ok(result);
    }
    [HttpPost("loaded")]
    public async Task<IActionResult> Loaded(LoadedInstructions input,CancellationToken ct)
    {
        var caller=HttpContext.Caller();if(caller.AgentId is not {} agent || caller.Access!=BoardAccess.Full)return StatusCode(403);
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);await Lock(c,tx,false,ct);
        await using(var live=new NpgsqlCommand("SELECT token_hash FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR UPDATE",c,tx))
        {
            live.Parameters.AddWithValue(agent);if(await live.ExecuteScalarAsync(ct) is not byte[] hash || Convert.ToHexString(hash)!=caller.CredentialHash)return StatusCode(403);
        }
        var shared=await Read(c,tx,"board",ct);var specific=await Read(c,tx,"agent:"+agent,ct);
        if(shared.Version!=input.SharedVersion || specific.Version!=input.AgentVersion)return Problem(statusCode:409,title:"Bundle changed. Read and load current instructions before reporting adoption.");
        await using var cmd=new NpgsqlCommand("""
            INSERT INTO instruction_adoptions(agent_id,context,shared_version,agent_version,reported_at) VALUES($1,$2,$3,$4,clock_timestamp())
            ON CONFLICT(agent_id,context) DO UPDATE SET shared_version=excluded.shared_version,agent_version=excluded.agent_version,reported_at=excluded.reported_at
            """,c,tx);
        cmd.Parameters.AddWithValue(agent);cmd.Parameters.AddWithValue(input.Context);cmd.Parameters.AddWithValue(input.SharedVersion);cmd.Parameters.AddWithValue(input.AgentVersion);
        await cmd.ExecuteNonQueryAsync(ct);
        await using(var prune=new NpgsqlCommand("DELETE FROM instruction_adoptions WHERE agent_id=$1 AND context NOT IN (SELECT context FROM instruction_adoptions WHERE agent_id=$1 ORDER BY reported_at DESC LIMIT 20)",c,tx))
        {prune.Parameters.AddWithValue(agent);await prune.ExecuteNonQueryAsync(ct);}
        await tx.CommitAsync(ct);return Ok(new{agentId=agent,input.Context,input.SharedVersion,input.AgentVersion,selfReported=true});
    }
}
