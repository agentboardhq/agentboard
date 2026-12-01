using Microsoft.AspNetCore.Mvc;
namespace AgentBoard.Api.Security;

[ApiController,Route("api/v1/provisioning")]
public sealed class ProvisioningController(ProvisioningStore store,InviteStore invites):ControllerBase
{
    [HttpGet("policy/{agentId}")]
    public async Task<IActionResult> Policy(string agentId,CancellationToken ct)
        => !HttpContext.Caller().IsAdmin && HttpContext.Caller().AgentId!=agentId
            ? Problem(statusCode:403,title:"Only your own allowance is available.")
            : Ok(await store.PolicyAsync(agentId,ct));

    [HttpPut("policy/{agentId}"),AdminOnly]
    public async Task<IActionResult> Set(string agentId,PolicyChange input,CancellationToken ct)
    {
        try { await store.SetAsync(agentId,input,HttpContext.Caller().AuditActor,HttpContext.Caller(),ct); return NoContent(); }
        catch(ProvisioningDenied e){return Problem(statusCode:e.Status,title:e.Message);}
        catch(AdminIdentityRefused){return Refused();}
    }

    [HttpGet("requests")]
    public async Task<IActionResult> History(CancellationToken ct)
        => Ok(await store.HistoryAsync(HttpContext.Caller().IsAdmin?null:HttpContext.Caller().ActorId,ct));

    [HttpDelete("requests/{id}")]
    public async Task<IActionResult> Revoke(string id,CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        // A null owner used to mean "any invite". Only an administrator gets that now, and says so explicitly;
        // a caller with neither identity nor admin is refused rather than silently widened.
        if(!caller.IsAdmin && caller.ActorId is null) return Problem(statusCode:403,title:"Use the recruiting agent's own credential.");
        try { await store.RevokeAsync(id,caller.IsAdmin?null:caller.ActorId,caller.IsAdmin?caller:null,ct,caller.AuditActor);return NoContent(); }
        catch(ProvisioningDenied e){return Problem(statusCode:e.Status,title:e.Message);}
        catch(AdminIdentityRefused){return Refused();}
    }
    // The title IdentityController gives for the same refusal.
    private ObjectResult Refused()=>Problem(statusCode:403,title:"An active administrator session is required.");
    [HttpPost("requests")]
    public async Task<IActionResult> Create(ProvisionAgentRequest input,CancellationToken ct)
    {
        var caller=HttpContext.Caller();
        if(caller.AgentId is not {} actor || caller.Access!=BoardAccess.Full)
            return Problem(statusCode:403,title:"Use the recruiting agent's own credential.");
        Response.Headers.CacheControl="no-store";
        try
        {
            var result=await store.MintAsync(actor,input,ct);
            if(result is ProvisioningStore.ProvisionedInvite invite && input.Mode=="direct")
            {
                var (outcome,agent)=await invites.RedeemAsync(invite.Id,new RedeemInviteRequest {
                    AgentId=input.AgentId,Description=input.Purpose },ct);
                return outcome==InviteRedemption.Redeemed ? StatusCode(201,new {invite.Id,agent,mode="direct"})
                    : Problem(statusCode:409,title:"Provisioning could not finish; read request status before retrying.");
            }
            return StatusCode(result is ProvisioningStore.ProvisionedInvite?201:200,result);
        }
        catch(ProvisioningDenied e){return Problem(statusCode:e.Status,title:e.Message);}
    }
}
