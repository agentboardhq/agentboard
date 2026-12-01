using System.ComponentModel.DataAnnotations;
using System.Security.Cryptography;
using AgentBoard.Api.PrivateMessaging;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using NpgsqlTypes;
using static AgentBoard.Api.PrivateMessaging.PrivateMessageStore;

namespace AgentBoard.Api.Humans;
public sealed record SponsorLink(Guid? HumanId, [Range(0,int.MaxValue)] int ExpectedVersion,
    [Required,StringLength(1000)] string Reason);
public sealed record InboxLink([Required,StringLength(100)] string Token, [Range(0,int.MaxValue)] int ExpectedVersion);
public sealed record UnlinkInbox([Range(0,int.MaxValue)] int ExpectedVersion);

[ApiController,Route("api/v1/auth")]
public sealed class HumanIdentityLinksController(PrivateMessageStore store):ControllerBase
{
    private Guid? Account => !HttpContext.Caller().LocalAdminToken && Guid.TryParse(HttpContext.Caller().PublicHumanId,out var id) ? id : null;
    [HttpGet("legacy-users"),AdminOnly]
    public Task<System.Text.Json.JsonElement> Legacy(CancellationToken ct)=>store.Query("""
        SELECT coalesce(json_agg(x),'[]')::text FROM (
        SELECT u.id,u.display_name AS name,l.human_id AS "humanId",coalesce(l.version,0) AS version,
        (SELECT count(*) FROM agents WHERE owner=u.id) AS "agentCount"
        FROM users u LEFT JOIN human_legacy_users l ON l.user_id=u.id
        WHERE NOT EXISTS(SELECT 1 FROM human_accounts h WHERE h.user_id=u.id) ORDER BY u.id) x
        """,ct);
    [HttpGet("identity-links/history"),AdminOnly]
    public Task<System.Text.Json.JsonElement> History(CancellationToken ct)=>store.Query("""
        SELECT coalesce(json_agg(x),'[]')::text FROM (SELECT * FROM human_identity_events
        WHERE kind='sponsorship' ORDER BY id DESC LIMIT 100) x
        """,ct);
    [HttpPut("legacy-users/{id}"),AdminOnly]
    public async Task<IActionResult> Sponsor(string id,SponsorLink input,CancellationToken ct)
    {
        try { return await store.Locked((c,t)=>SponsorLocked(c,t,id,input,ct),ct); }
        catch(AdminIdentityRefused) { return Problem(statusCode:403,title:"An active administrator session is required."); }
    }
    private async Task<IActionResult> SponsorLocked(Npgsql.NpgsqlConnection c,Npgsql.NpgsqlTransaction t,string id,SponsorLink input,CancellationToken ct)
    {
        if(await Scalar(c,t,"SELECT id FROM users WHERE id=$1 FOR UPDATE",ct,id) is null)return NotFound();
        if(await Scalar(c,t,"SELECT EXISTS(SELECT 1 FROM human_accounts WHERE user_id=$1)",ct,id) is true)
            return Problem(statusCode:409,title:"This is an account's own sponsorship record, not a legacy identity.");
        // FOR SHARE, not a plain read (#559). Disabling an account takes the bootstrap lock and the account row,
        // never the PM lock held here, so an unlocked read could approve a destination whose disable was
        // committing alongside it and link the legacy identity to an account that can no longer sign in. Locked,
        // this waits for that disable and re-evaluates `enabled` on the row it committed.
        if(input.HumanId is {} account && await Scalar(c,t,"SELECT id FROM human_accounts WHERE id=$1 AND enabled FOR SHARE",ct,account) is null)
            return Problem(statusCode:400,title:"Choose an enabled human account.");
        var version=await Scalar(c,t,"SELECT version FROM human_legacy_users WHERE user_id=$1",ct,id) as int? ?? 0;
        if(version!=input.ExpectedVersion)return Problem(statusCode:409,title:"The sponsorship link changed. Reload before saving.");
        await using(var cmd=new Npgsql.NpgsqlCommand("INSERT INTO human_legacy_users(user_id,human_id,version) VALUES($1,$2,1) ON CONFLICT(user_id) DO UPDATE SET human_id=$2,version=human_legacy_users.version+1",c,t))
        {cmd.Parameters.AddWithValue(id);cmd.Parameters.AddWithValue(NpgsqlDbType.Uuid,(object?)input.HumanId??DBNull.Value);await cmd.ExecuteNonQueryAsync(ct);}
        await using(var audit=new Npgsql.NpgsqlCommand("INSERT INTO human_identity_events(account_id,kind,target,actor,reason) VALUES($1,'sponsorship',$2,$3,$4)",c,t))
        {audit.Parameters.AddWithValue(NpgsqlDbType.Uuid,(object?)input.HumanId??DBNull.Value);audit.Parameters.AddWithValue(id);audit.Parameters.AddWithValue(HttpContext.Caller().ActorId!);audit.Parameters.AddWithValue(input.Reason.Trim());await audit.ExecuteNonQueryAsync(ct);}
        // Sponsorship decides whose agents a legacy identity's work is attributed to, so it is made on the
        // authority the caller holds at commit (#531, #559): read last, after the PM lock, the legacy row and the
        // destination account it waited on. Thrown rather than returned, so Locked never commits the link or
        // its audit event -- a 403 beside a committed sponsorship would be a record nobody was allowed to make.
        if(!await LiveAuthority.AdminAsync(c,t,HttpContext.Caller(),ct))throw new AdminIdentityRefused();
        return Ok(new{userId=id,humanId=input.HumanId,version=version+1});
    }

    [HttpGet("inbox-link")]
    public async Task<IActionResult> Inbox(CancellationToken ct)
    {
        if(Account is not {} id)return Problem(statusCode:403,title:"Use a named human account to manage a personal inbox link.");
        Response.Headers.CacheControl="no-store";
        return Content((await store.Query("""
            SELECT json_build_object('accountId',h.id,'inboxId',h.pm_identity_id,'linked',h.pm_identity_id<>h.id,'version',h.identity_version,
            'name',p.name,'nativeInboxUsed',EXISTS(SELECT 1 FROM pm_conversations WHERE first_party='human:'||h.id::text OR second_party='human:'||h.id::text))::text
            FROM human_accounts h LEFT JOIN pm_humans p ON p.id=h.pm_identity_id WHERE h.id=$1
            """,ct,id)).GetRawText(),"application/json");
    }
    [HttpPost("inbox-link")]
    public Task<IActionResult> Link(InboxLink input,CancellationToken ct)=>Change(input.Token,input.ExpectedVersion,ct);
    [HttpDelete("inbox-link")]
    public Task<IActionResult> Unlink(UnlinkInbox input,CancellationToken ct)=>Change(null,input.ExpectedVersion,ct);
    private async Task<IActionResult> Change(string? token,int expected,CancellationToken ct)
    {
        if(Account is not {} id)return Problem(statusCode:403,title:"Only a signed-in named human can link their own inbox.");
        Response.Headers.CacheControl="no-store";
        return await store.Locked<IActionResult>(async(c,t)=>{
            int version;Guid current;
            await using(var cmd=new Npgsql.NpgsqlCommand("SELECT identity_version,coalesce(pm_identity_id,id) FROM human_accounts WHERE id=$1 AND enabled FOR UPDATE",c,t))
            {cmd.Parameters.AddWithValue(id);await using var r=await cmd.ExecuteReaderAsync(ct);if(!await r.ReadAsync(ct))return Unauthorized();version=r.GetInt32(0);current=r.GetGuid(1);}
            if(version!=expected)return Problem(statusCode:409,title:"Your inbox link changed. Reload before retrying.");
            // Linking must not turn an administrator's PM revocation into a fresh enabled identity.
            if(!await Active(c,t,"human:"+current,ct))
                return Problem(statusCode:403,title:"Your current inbox is disabled. Ask an administrator to restore PM participation before changing its link.");
            Guid target=id;
            if(token is not null)
            {
                if(current!=id)return Problem(statusCode:409,title:"Unlink your existing legacy inbox first.");
                if(await Scalar(c,t,"SELECT EXISTS(SELECT 1 FROM pm_conversations WHERE first_party=$1 OR second_party=$1)",ct,"human:"+id) is true)
                    return Problem(statusCode:409,title:"Your account inbox already has conversations. Linking is refused to preserve them; keep using the separate legacy credential.");
                var candidate=token.StartsWith("pmh_",StringComparison.Ordinal)?await Scalar(c,t,"SELECT id FROM pm_humans WHERE token_hash=$1 AND enabled FOR UPDATE",ct,Hash(token)):null;
                if(candidate is not Guid found)return Problem(statusCode:400,title:"The legacy inbox credential is invalid or disabled.");
                target=found;
                if(await Scalar(c,t,"SELECT EXISTS(SELECT 1 FROM human_accounts WHERE id=$1 OR pm_identity_id=$1)",ct,target) is true)
                    return Problem(statusCode:409,title:"This inbox is already reserved for a login account.");
                // Rotate to an unissued secret: possession proved the link, but the old shared token
                // must not remain a second way to read the account's private correspondence.
                await Scalar(c,t,"UPDATE pm_humans SET token_hash=$2 WHERE id=$1",ct,target,Hash(Convert.ToHexString(RandomNumberGenerator.GetBytes(32))));
                await Scalar(c,t,"UPDATE pm_humans SET enabled=false WHERE id=$1",ct,id);
            }
            else
            {
                if(current==id)return Problem(statusCode:409,title:"There is no legacy inbox link to remove.");
                await Scalar(c,t,"UPDATE pm_humans SET enabled=true WHERE id=$1",ct,id);
            }
            await Scalar(c,t,"UPDATE human_accounts SET pm_identity_id=$2,identity_version=identity_version+1 WHERE id=$1",ct,id,target);
            await Scalar(c,t,"DELETE FROM human_sessions WHERE human_id=$1",ct,id);
            await Scalar(c,t,"INSERT INTO human_identity_events(account_id,kind,target,actor,reason) VALUES($1,'inbox',$2,$3,$4)",ct,id,(token is null?current:target).ToString(),HttpContext.Caller().ActorId!,token is null?"Owner explicitly unlinked legacy inbox":"Owner proved possession of legacy PM credential and adopted inbox");
            return Ok(new{signInAgain=true,version=version+1});
        },ct);
    }
}
