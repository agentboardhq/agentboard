using System.ComponentModel.DataAnnotations;
using AgentBoard.Api.Projects;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Ownership;

public sealed class TransferOwnerRequest
{
    [Required, StringLength(80)] public string OwnerId { get; set; } = "";
    [Range(0, int.MaxValue)] public int ExpectedVersion { get; set; }
    [Required, StringLength(1000)] public string Reason { get; set; } = "";
}

[ApiController, Route("api/v1/ownership")]
public sealed class ItemOwnershipController(NpgsqlDataSource db, ProjectModeStore modes) : ControllerBase
{
    [HttpGet("actors")]
    public async Task<object> Actors(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT b.id, COALESCE(h.name,a.id), CASE WHEN h.id IS NULL THEN 'agent' ELSE 'human' END
            FROM board_actors b LEFT JOIN agents a ON a.id=b.agent_id LEFT JOIN human_accounts h ON h.id=b.human_id
            WHERE h.enabled OR (a.disabled_at IS NULL AND a.approved_at IS NOT NULL) ORDER BY 3,2,1
            """);
        var items = new List<object>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) items.Add(new { id=r.GetString(0), name=r.GetString(1), kind=r.GetString(2) });
        return items;
    }

    [HttpGet("{kind}")]
    public Task<IActionResult> Read(string kind, [FromQuery, Required, StringLength(240)] string id, CancellationToken ct)
        => Access(kind,id,null,ct);

    [HttpPut("{kind}")]
    public Task<IActionResult> Transfer(string kind, [FromQuery, Required, StringLength(240)] string id,
        TransferOwnerRequest input, CancellationToken ct) => Access(kind,id,input,ct);

    /// <summary>
    /// Whether the new owner is a live actor, held so until the transfer commits (#614). The read used to be an
    /// unlocked join, and a disable committing after it -- while the owner update waited on the actor row through
    /// its foreign key -- still made a disabled agent the owner. FOR SHARE on the actor row and then on the agent
    /// or account row serialises with a disable (an UPDATE of a non-key column, which the foreign key's KEY SHARE
    /// never waits for) and re-evaluates it on the row the disable committed. Taken after the resource row and
    /// before the caller's own authority, an order no account or agent administration path inverts.
    /// </summary>
    private static async Task<bool> LiveTargetAsync(NpgsqlConnection conn, NpgsqlTransaction tx, string actor, CancellationToken ct)
    {
        string? agent=null; Guid? human=null;
        await using (var row=new NpgsqlCommand("SELECT agent_id,human_id FROM board_actors WHERE id=$1 FOR SHARE",conn,tx))
        {
            row.Parameters.AddWithValue(actor);
            await using var r=await row.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return false;
            agent=r.IsDBNull(0)?null:r.GetString(0); human=r.IsDBNull(1)?null:r.GetGuid(1);
        }
        await using var live=agent is not null
            ? new NpgsqlCommand("SELECT 1 FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE",conn,tx)
            : new NpgsqlCommand("SELECT 1 FROM human_accounts WHERE id=$1 AND enabled FOR SHARE",conn,tx);
        if (agent is not null) live.Parameters.AddWithValue(agent);
        else if (human is { } id) live.Parameters.AddWithValue(id);
        else return false;
        return await live.ExecuteScalarAsync(ct) is not null;
    }

    private async Task<IActionResult> Access(string kind, string id, TransferOwnerRequest? input, CancellationToken ct)
    {
        // Only constants supply SQL identifiers. User-provided IDs remain parameters, including wiki paths.
        var table = kind switch { "task" => "tasks", "wiki" => "wiki_pages", "project" => "projects", _ => null };
        if (table is null) return Problem(statusCode:400,title:"Choose task, wiki or project ownership.");
        object key=id;
        if (kind=="task") { if (!long.TryParse(id,out var n) || n<=0) return BadRequest(); key=n; }
        var column=kind=="wiki" ? "path" : "id";
        var scope=kind switch { "task" => "(SELECT project_id FROM channels WHERE name=r.channel)", "wiki" => "project_id", _ => "id" };
        var live=kind=="wiki" ? " AND deleted_at IS NULL AND moved_to IS NULL" : "";
        var caller=HttpContext.Caller();
        await using var conn=await db.OpenConnectionAsync(ct);
        // A read must not join the transfer lock queue. One snapshot keeps the owner/version and
        // history coherent if a transfer commits between the two SELECTs.
        await using var tx=await conn.BeginTransactionAsync(input is null
            ? System.Data.IsolationLevel.RepeatableRead : System.Data.IsolationLevel.ReadCommitted,ct);
        string? owner; int version; Guid resourceKey; string project;
        // Transfers still lock the resource, including first assignment when no ownership event exists.
        var resourceLock=input is null ? "" : " FOR UPDATE";
        await using (var cmd=new NpgsqlCommand($"SELECT owner_id,ownership_version,ownership_key,{scope} FROM {table} r WHERE {column}=$1{live}{resourceLock}",conn,tx))
        {
            cmd.Parameters.AddWithValue(key);
            await using var r=await cmd.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return NotFound();
            owner=r.IsDBNull(0)?null:r.GetString(0); version=r.GetInt32(1); resourceKey=r.GetGuid(2); project=r.GetString(3);
        }
        var mode=await modes.ReadAsync(ct);
        var requested=Request.Query["project"].ToString();
        if (requested.Length>0 && requested!=project) return NotFound();
        if (mode.Project is {} dedicated && dedicated!=project && (input is not null || project!="board"))
            return Problem(statusCode:409,title:"This item is outside the dedicated project. Restore multi-project mode to transfer it.");
        var mayWrite=caller.Access==BoardAccess.Full && (mode.Project is null || mode.Project==project);
        var canTransfer=mayWrite && caller.ActorId is not null && (caller.IsAdmin || owner==caller.ActorId);
        if (input is not null)
        {
            if (!canTransfer) return Problem(statusCode:403,title:"Only the current owner or an administrator may transfer ownership. An administrator assigns the first owner.");
            if (version!=input.ExpectedVersion) return Problem(statusCode:409,title:"Ownership changed. Reload before transferring.");
            if (string.IsNullOrWhiteSpace(input.Reason)) return Problem(statusCode:400,title:"Explain the ownership change.");
            if (!await LiveTargetAsync(conn,tx,input.OwnerId,ct)) return Problem(statusCode:400,title:"Choose an enabled human or approved active agent.");
            if (owner==input.OwnerId) return Problem(statusCode:409,title:"This actor already owns the item.");
            await using (var update=new NpgsqlCommand($"UPDATE {table} SET owner_id=$2,ownership_version=ownership_version+1 WHERE {column}=$1",conn,tx))
            {
                update.Parameters.AddWithValue(key); update.Parameters.AddWithValue(input.OwnerId);
                await update.ExecuteNonQueryAsync(ct);
            }
            await using (var audit=new NpgsqlCommand("INSERT INTO item_ownership_events(resource_key,version,previous_owner,owner_id,actor,reason) VALUES($1,$2,$3,$4,$5,$6)",conn,tx))
            {
                audit.Parameters.AddWithValue(resourceKey); audit.Parameters.AddWithValue(version+1);
                audit.Parameters.AddWithValue(NpgsqlDbType.Varchar,(object?)owner??DBNull.Value);
                audit.Parameters.AddWithValue(input.OwnerId); audit.Parameters.AddWithValue(caller.ActorId!); audit.Parameters.AddWithValue(input.Reason.Trim());
                await audit.ExecuteNonQueryAsync(ct);
            }
            // Ownership rests on the locked owner row. Anyone else got
            // here through the administrator flag read at authentication, so that authority is read again now,
            // after the resource and target waits, and a refusal returns without committing: the owner change
            // and its audit event roll back together (#531, #614).
            if (owner!=caller.ActorId && !await LiveAuthority.AdminAsync(conn,tx,caller,ct))
                return Problem(statusCode:403,title:"An active administrator session is required.");
            owner=input.OwnerId; version++; canTransfer=mayWrite && (caller.IsAdmin || owner==caller.ActorId);
        }
        var events=new List<object>();
        await using (var history=new NpgsqlCommand("SELECT version,previous_owner,owner_id,actor,reason,occurred_at FROM item_ownership_events WHERE resource_key=$1 ORDER BY version DESC LIMIT 50",conn,tx))
        {
            history.Parameters.AddWithValue(resourceKey);
            await using var r=await history.ExecuteReaderAsync(ct);
            while(await r.ReadAsync(ct)) events.Add(new { version=r.GetInt32(0), previousOwner=r.IsDBNull(1)?null:r.GetString(1), ownerId=r.GetString(2), actor=r.GetString(3), reason=r.GetString(4), occurredAt=r.GetDateTime(5) });
        }
        // Owner authority survives demotion, but never logout/disable/expiry. Run this after all transfer
        // work so an own-item transfer cannot bypass revocation merely by avoiding the admin branch.
        if (input is not null && caller.IsHumanSession && await LiveAuthority.HumanAsync(conn,tx,caller,ct) is null)
            return Problem(statusCode:403,title:"An active session is required. Nothing was written.");
        await tx.CommitAsync(ct);
        return Ok(new { kind,id,project,ownerId=owner,version,canTransfer,events,historyTruncated=version>events.Count,
            notice="Ownership records accountability. It does not change authorship, task claims, sponsorship or access rights." });
    }
}
