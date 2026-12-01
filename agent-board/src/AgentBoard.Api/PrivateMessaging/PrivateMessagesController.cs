using System.ComponentModel.DataAnnotations;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using static AgentBoard.Api.PrivateMessaging.PrivateMessageStore;
namespace AgentBoard.Api.PrivateMessaging;
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record HumanRequest([Required,StringLength(120,MinimumLength=1)] string Name);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ToggleRequest(bool Enabled);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ConversationRequest([Required,StringLength(100)] string Recipient);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record PrivatePost(Guid RequestId,[Required,StringLength(12000,MinimumLength=1)] string Body);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record PreferenceRequest(bool Blocked,bool Muted,long ReadThrough);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ReportRequest([Required,StringLength(2000,MinimumLength=1)] string Reason,long[]? MessageIds=null);

[ApiController,Route("api/v1/pm")]
public sealed class PrivateMessagesController(PrivateMessageStore store):ControllerBase
{
    private string? Me => Principal(HttpContext.Caller());
    /// <summary>How long chosen report evidence is kept (#530). Bounded on purpose: a report is a request for an
    /// operator to look, not an archive, and private text copied out of a conversation should not outlive the
    /// reason it was copied.</summary>
    public const int EvidenceRetentionDays=90;
    public const int MaxEvidenceMessages=50;

    private IActionResult Denied()=>Problem(statusCode:403,title:"Private messaging requires a distinct human credential or an enabled full agent identity.");
    [HttpGet("me")]
    public async Task<IActionResult> Identity(CancellationToken ct)
    {
        Response.Headers.CacheControl="no-store";
        if(HttpContext.Caller().IsAdmin && Me is null)return Ok(new{principal=(string?)null,isAdmin=true});
        if(Me is not {} p)return Denied();
        return await store.Locked<IActionResult>(async(c,t)=>await Active(c,t,p,ct)
            ? Ok(new{principal=p,isAdmin=HttpContext.Caller().IsAdmin})
            : HttpContext.Caller().IsAdmin ? Ok(new{principal=(string?)null,isAdmin=true}) : Denied(),ct);
    }
    [HttpGet("people")]
    public async Task<IActionResult> People(CancellationToken ct)
    {
        if(Me is not {} p)return Denied();
        return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct))return Denied();
            var raw=await Scalar(c,t,"""
            SELECT coalesce(json_agg(x),'[]')::text FROM (
              SELECT 'human:'||id::text AS principal,name FROM pm_humans WHERE enabled
              UNION ALL SELECT 'agent:'||a.id,a.id FROM agents a JOIN pm_agent_grants g ON g.agent_id=a.id
              WHERE g.enabled AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL AND $1 LIKE 'human:%'
            ) x WHERE principal<>$1
            """,ct,p);return Content((string)raw!,"application/json");},ct);
    }
    private sealed class AdminRevokedException : Exception { }
    private async Task<IActionResult> AdminLocked(Func<Npgsql.NpgsqlConnection,Npgsql.NpgsqlTransaction,Task<IActionResult>> action,CancellationToken ct,bool accountBeforeAction=true)
    {
        try {
            return await store.Locked<IActionResult>(async(c,t)=>{
                // Account administration locks the account before its linked PM row. Preserve that
                // order here: a final-only check would invert it when revoking one's own inbox.
                if(accountBeforeAction && !await LiveAuthority.AdminAsync(c,t,HttpContext.Caller(),ct))throw new AdminRevokedException();
                var result=await action(c,t);
                // Inserts and updates can wait on target-row/FK locks too. A session which expires there
                // must roll back the whole operation, not return 403 from an action that still commits.
                if(!await LiveAuthority.AdminAsync(c,t,HttpContext.Caller(),ct))throw new AdminRevokedException();
                return result;
            },ct);
        } catch(AdminRevokedException) { return Problem(statusCode:403,title:"An active administrator session is required."); }
    }
    [HttpGet("admin/humans"),AdminOnly]
    public Task<JsonElement> Humans(CancellationToken ct)=>store.Query("SELECT coalesce(json_agg(x),'[]')::text FROM (SELECT id,name,enabled FROM pm_humans ORDER BY name) x",ct);
    [HttpPost("admin/humans"),AdminOnly]
    public async Task<IActionResult> Human(HumanRequest input,CancellationToken ct)
    {
        if(string.IsNullOrWhiteSpace(input.Name))return BadRequest();
        var id=Guid.NewGuid();var token="pmh_"+Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        return await AdminLocked(async(c,t)=>{
            await Scalar(c,t,"INSERT INTO pm_humans(id,name,token_hash) VALUES($1,$2,$3)",ct,id,input.Name.Trim(),Hash(token));
            Response.Headers.CacheControl="no-store";return StatusCode(201,new{id,token});},ct);
    }
    [HttpDelete("admin/humans/{id:guid}"),AdminOnly]
    public Task<IActionResult> Revoke(Guid id,CancellationToken ct)=>AdminLocked(async(c,t)=>{
        await Scalar(c,t,"UPDATE pm_humans SET enabled=false WHERE id=$1",ct,id);return NoContent();},ct);
    [HttpPost("admin/humans/{id:guid}/rotate"),AdminOnly]
    public Task<IActionResult> Rotate(Guid id,CancellationToken ct)=>AdminLocked(async(c,t)=>{
        if(await Scalar(c,t,"SELECT EXISTS(SELECT 1 FROM human_accounts WHERE id=$1 OR pm_identity_id=$1)",ct,id) is true)
            return Problem(statusCode:409,title:"This inbox belongs to a login account. Manage the account instead of minting a separate PM credential.");
        var token="pmh_"+Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var row=await Scalar(c,t,"UPDATE pm_humans SET token_hash=$2,enabled=true WHERE id=$1 RETURNING id",ct,id,Hash(token));
        if(row is null)return NotFound();Response.Headers.CacheControl="no-store";return Ok(new{id,token});},ct);
    [HttpGet("admin/agents"),AdminOnly]
    public Task<JsonElement> Agents(CancellationToken ct)=>store.Query("SELECT coalesce(json_agg(x),'[]')::text FROM (SELECT a.id,coalesce(g.enabled,false) AS enabled FROM agents a LEFT JOIN pm_agent_grants g ON a.id=g.agent_id ORDER BY a.id) x",ct);
    // This path touches an agent FK, not an inbox: acquire it before caller locks, as identity
    // mutations do. The final check still rolls back a grant made after session revocation.
    [HttpPut("admin/agents/{id}"),AdminOnly]
    public Task<IActionResult> Grant(string id,ToggleRequest input,CancellationToken ct)=>AdminLocked(async(c,t)=>{
        var row=await Scalar(c,t,"""
        INSERT INTO pm_agent_grants(agent_id,enabled) SELECT id,$2 FROM agents WHERE id=$1
        ON CONFLICT(agent_id) DO UPDATE SET enabled=excluded.enabled RETURNING agent_id
        """,ct,id,input.Enabled);return row is null?NotFound():NoContent();},ct,accountBeforeAction:false);
    [HttpGet("admin/reports"),AdminOnly]
    public async Task<JsonElement> Reports(CancellationToken ct)
    {
        // Reports can now carry private text the reporter chose to share; nothing between here and the reader keeps it.
        Response.Headers.CacheControl="no-store";
        return await store.Query($"""
        WITH purged AS ({PurgeExpiredEvidence})
        SELECT coalesce(json_agg(x),'[]')::text FROM (SELECT r.*,coalesce((SELECT json_agg(json_build_object(
          'message_id',e.message_id,'sender',e.sender,'body',e.body,'sent_at',e.sent_at) ORDER BY e.message_id)
          FROM pm_report_evidence e WHERE e.report_id=r.id AND r.evidence_expires_at>now()),'[]') AS evidence
        FROM pm_reports r ORDER BY r.created_at DESC LIMIT 200) x
        """,ct);
    }
    [HttpGet("conversations")]
    public async Task<IActionResult> Inbox(CancellationToken ct)
    {
        if(Me is not {} p)return Denied();return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct))return Denied();
            var raw=await Scalar(c,t,"""
            SELECT coalesce(json_agg(x),'[]')::text FROM (
            SELECT c.id,CASE WHEN c.first_party=$1 THEN c.second_party ELSE c.first_party END AS peer,
            c.creator,c.accepted,coalesce(f.blocked,false) AS blocked,coalesce(f.muted,false) AS muted,
            (SELECT count(*) FROM pm_messages m WHERE m.conversation_id=c.id AND m.sender<>$1
              AND m.id>GREATEST(coalesce(f.read_through,0),coalesce(f.cleared_through,0))) AS unread
            FROM pm_conversations c LEFT JOIN pm_preferences f ON f.conversation_id=c.id AND f.principal=$1
            WHERE c.first_party=$1 OR c.second_party=$1 ORDER BY c.created_at DESC LIMIT 200) x
            """,ct,p);return Content((string)raw!,"application/json");},ct);
    }
    [HttpPost("conversations")]
    public async Task<IActionResult> Open(ConversationRequest input,CancellationToken ct)
    {
        // Agents may reply only after a human starts a conversation: that is the human's
        // explicit consent, and avoids using a permissive roster as a spam address book.
        if(Me is not {} p || !p.StartsWith("human:"))return Denied();
        return await store.Locked<IActionResult>(async(c,t)=>{
            if(p==input.Recipient || !await Active(c,t,p,ct) || !await Active(c,t,input.Recipient,ct))return Denied();
            if(await Scalar(c,t,"SELECT count(*) FROM pm_conversations WHERE creator=$1 AND created_at>now()-interval '1 hour'",ct,p) is long n && n>=20)return StatusCode(429);
            var parties=new[]{p,input.Recipient}.Order(StringComparer.Ordinal).ToArray();
            var id=await Scalar(c,t,"""
            INSERT INTO pm_conversations(id,first_party,second_party,creator,accepted) VALUES($1,$2,$3,$4,$5)
            ON CONFLICT(first_party,second_party) DO UPDATE SET creator=pm_conversations.creator RETURNING id
            """,ct,Guid.NewGuid(),parties[0],parties[1],p,input.Recipient.StartsWith("agent:"));return Ok(new{id});},ct);
    }
    [HttpPost("conversations/{id:guid}/accept")]
    public async Task<IActionResult> Accept(Guid id,CancellationToken ct)
    {
        if(Me is not {} p || !p.StartsWith("human:"))return Denied();return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct)||!await Member(c,t,id,p,ct))return NotFound();
            var result=await Scalar(c,t,"UPDATE pm_conversations SET accepted=true WHERE id=$1 AND creator<>$2 RETURNING id",ct,id,p);
            return result is null?Conflict():NoContent();},ct);
    }
    [HttpGet("conversations/{id:guid}/messages")]
    public async Task<IActionResult> Read(Guid id,[FromQuery]long after=0,CancellationToken ct=default)
    {
        if(Me is not {} p)return Denied();if(after<0)return BadRequest();
        return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct)||!await Member(c,t,id,p,ct))return NotFound();
            var raw=await Scalar(c,t,"""
            SELECT coalesce(json_agg(x),'[]')::text FROM (SELECT id,sender,body,created_at AS "createdAt"
            FROM pm_messages WHERE conversation_id=$1 AND id>GREATEST($2,
              coalesce((SELECT cleared_through FROM pm_preferences WHERE conversation_id=$1 AND principal=$3),0))
            ORDER BY id LIMIT 101) x
            """,ct,id,after,p);
            var rows=JsonSerializer.Deserialize<JsonElement>((string)raw!).EnumerateArray().ToArray();
            return Ok(new{items=rows.Take(100),hasMore=rows.Length>100,nextCursor=rows.Length==0?after:rows[Math.Min(99,rows.Length-1)].GetProperty("id").GetInt64()});},ct);
    }
    [HttpPost("conversations/{id:guid}/messages")]
    public async Task<IActionResult> Send(Guid id,PrivatePost input,CancellationToken ct)
    {
        if(Me is not {} p)return Denied();if(input.RequestId==Guid.Empty||string.IsNullOrWhiteSpace(input.Body))return BadRequest();
        return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct)||!await Member(c,t,id,p,ct))return NotFound();
            var peer=await Scalar(c,t,"SELECT CASE WHEN first_party=$2 THEN second_party ELSE first_party END FROM pm_conversations WHERE id=$1 AND accepted",ct,id,p) as string;
            if(peer is null||!await Active(c,t,peer,ct))return Denied();
            if(await Scalar(c,t,"SELECT EXISTS(SELECT 1 FROM pm_preferences WHERE conversation_id=$1 AND blocked)",ct,id) is true)return Denied();
            var previous=await Scalar(c,t,"SELECT body FROM pm_messages WHERE conversation_id=$1 AND sender=$2 AND request_id=$3",ct,id,p,input.RequestId) as string;
            if(previous is not null)return previous==input.Body?Ok(new{replay=true}):Conflict();
            if(await Scalar(c,t,"SELECT count(*) FROM pm_messages WHERE sender=$1 AND created_at>now()-interval '1 minute'",ct,p) is long count && count>=20)return StatusCode(429,new{title="Private message rate limit reached."});
            var mid=await Scalar(c,t,"INSERT INTO pm_messages(conversation_id,sender,request_id,body) VALUES($1,$2,$3,$4) RETURNING id",ct,id,p,input.RequestId,input.Body);
            return StatusCode(201,new{id=mid});},ct);
    }
    [HttpPut("conversations/{id:guid}/preferences")]
    public async Task<IActionResult> Preferences(Guid id,PreferenceRequest input,CancellationToken ct)
    {
        if(Me is not {} p)return Denied();if(input.ReadThrough<0)return BadRequest();
        return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct)||!await Member(c,t,id,p,ct))return NotFound();
            await Scalar(c,t,"""
            INSERT INTO pm_preferences(conversation_id,principal,blocked,muted,read_through)
            VALUES($1,$2,$3,$4,LEAST($5,coalesce((SELECT max(id) FROM pm_messages WHERE conversation_id=$1),0)))
            ON CONFLICT(conversation_id,principal) DO UPDATE SET blocked=excluded.blocked,muted=excluded.muted,
            read_through=GREATEST(pm_preferences.read_through,excluded.read_through)
            """,ct,id,p,input.Blocked,input.Muted,input.ReadThrough);return NoContent();},ct);
    }
    /// <summary>
    /// A report is the reason the participant typed, plus -- only if it picks them -- messages it chooses to show
    /// an administrator (#530). They are copied now, from what this reporter can still read, so the reported
    /// party deleting the conversation afterwards cannot take them back; and they expire, see
    /// <see cref="EvidenceRetentionDays"/>. Nothing is ever attached that the reporter did not name.
    /// </summary>
    [HttpPost("conversations/{id:guid}/report")]
    public async Task<IActionResult> Report(Guid id,ReportRequest input,CancellationToken ct)
    {
        if(Me is not {} p)return Denied();
        var chosen=(input.MessageIds??[]).Distinct().ToArray();
        if(chosen.Length>MaxEvidenceMessages)return Problem(statusCode:400,title:$"At most {MaxEvidenceMessages} messages can be attached to one report.");
        return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct)||!await Member(c,t,id,p,ct))return NotFound();
            await Scalar(c,t,PurgeExpiredEvidence,ct);
            if(chosen.Length>0 && await Scalar(c,t,"""
                SELECT coalesce(array_agg(w.id ORDER BY w.id),'{}') FROM unnest($1::bigint[]) w(id) WHERE NOT EXISTS (
                  SELECT 1 FROM pm_messages m WHERE m.id=w.id AND m.conversation_id=$2 AND m.id>coalesce(
                    (SELECT cleared_through FROM pm_preferences WHERE conversation_id=$2 AND principal=$3),0))
                """,ct,chosen,id,p) is long[] {Length:>0} unseen)
                return Problem(statusCode:400,title:$"Message(s) {string.Join(", ",unseen)} are not in this conversation as you can read it. Only messages you can see here can be attached, and nothing was reported.");
            var report=Guid.NewGuid();
            await Scalar(c,t,"INSERT INTO pm_reports(id,conversation_id,reporter,reason,evidence_expires_at) VALUES($1,$2,$3,$4,CASE WHEN $5 THEN now()+make_interval(days=>$6) END)",
                ct,report,id,p,input.Reason,chosen.Length>0,EvidenceRetentionDays);
            if(chosen.Length>0)await Scalar(c,t,"""
                INSERT INTO pm_report_evidence(report_id,message_id,sender,body,sent_at)
                SELECT $1,m.id,m.sender,m.body,m.created_at FROM pm_messages m WHERE m.conversation_id=$2 AND m.id=ANY($3)
                """,ct,report,id,chosen);
            return NoContent();},ct);
    }
    [HttpDelete("conversations/{id:guid}")]
    public async Task<IActionResult> Delete(Guid id,CancellationToken ct)
    {
        if(Me is not {} p || !p.StartsWith("human:"))return Denied();return await store.Locked<IActionResult>(async(c,t)=>{
            if(!await Active(c,t,p,ct)||!await Member(c,t,id,p,ct))return NotFound();
            // Keep the pair and block to prevent deletion being used to evade consent or blocks. Deleting clears
            // THIS participant's view (#530): between humans the peer keeps its copy until it clears too, so the
            // person being reported cannot erase the reporter's evidence, and the rows go once both have cleared
            // them. With an agent the purge stays shared -- the agent has no delete, and a human keeps the right
            // to erase what it told one.
            await Scalar(c,t,"""
                INSERT INTO pm_preferences(conversation_id,principal,blocked,cleared_through)
                VALUES($1,$2,true,coalesce((SELECT max(id) FROM pm_messages WHERE conversation_id=$1),0))
                ON CONFLICT(conversation_id,principal) DO UPDATE SET blocked=true,
                  cleared_through=GREATEST(pm_preferences.cleared_through,excluded.cleared_through)
                """,ct,id,p);
            await Scalar(c,t,"""
                DELETE FROM pm_messages m USING pm_conversations c
                LEFT JOIN pm_preferences a ON a.conversation_id=c.id AND a.principal=c.first_party
                LEFT JOIN pm_preferences b ON b.conversation_id=c.id AND b.principal=c.second_party
                WHERE c.id=$1 AND m.conversation_id=c.id AND (c.first_party LIKE 'agent:%' OR c.second_party LIKE 'agent:%'
                  OR m.id<=LEAST(coalesce(a.cleared_through,0),coalesce(b.cleared_through,0)))
                """,ct,id);
            return NoContent();},ct);
    }
}
