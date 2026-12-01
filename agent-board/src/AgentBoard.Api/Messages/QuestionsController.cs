using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Messages;

[ApiController]
[Route("api/v1")]
public sealed class QuestionsController(QuestionStore questions, MessageStore messages, MessageSignal signal,
    Language.ReferenceResolver references, WorkGiverStore workGivers, HubAccess hub, ILogger<QuestionsController> logger) : ControllerBase
{
    [HttpGet("decision-capabilities")]
    public IActionResult Capabilities() => Ok(new { version=1, maxOptions=5, singleDecisionMaker=true });

    [HttpGet("messages/{id:long}/decision")]
    public async Task<IActionResult> Get(long id, CancellationToken ct, [FromQuery] int beforeRevision = int.MaxValue)
    {
        if (beforeRevision < 1) return Problem(statusCode:400,title:"beforeRevision must be positive.");
        if (await messages.GetAsync(id,ct) is not { Question: not null } message) return NotFound();
        var history = await questions.Answers(id,beforeRevision,ct);
        var items = history.Take(50).ToArray();
        var texts = new List<string?> { message.Body + "\n" + message.Question.ReferenceText() };
        texts.AddRange(items.Select(a => a.Text + "\n" + a.Snapshot.GetProperty("body").GetString() + "\n^" + a.ReplyId + "\n" + a.Snapshot.GetProperty("question").DeserializeQuestionText()));
        var refs = await references.ResolveAsync(texts.ToArray(),ct);
        var caller=HttpContext.Caller();
        bool? givesWork=null;
        if(caller.AgentId is {} reader && message.Principal is {} author)
        {
            var policy=await workGivers.GivesWorkAsync([author],reader,ct);
            givesWork=policy.TryGetValue(author,out var yes) && yes;
        }
        message=message with { References=refs.PerText[0],GivesWork=givesWork };
        return Ok(new { message, answers=items, hasMore=history.Count>50, nextBeforeRevision=items.LastOrDefault()?.Revision,
            references=refs.PerText.SelectMany(x=>x).Distinct().ToArray(),
            canAnswer=caller.Access==BoardAccess.Full && caller.Principal==message.Question.DecisionMaker && message.ResolvedAt is null,
            canReopen=caller.Access==BoardAccess.Full && (caller.Principal==message.Principal || caller.Principal==message.Question.DecisionMaker) && message.ResolvedAt is not null });
    }
    [HttpGet("tasks/{id:long}/questions")]
    public async Task<IActionResult> ForTask(long id,CancellationToken ct)
    {
        var items=await questions.ForTask(id,ct);
        return Ok(new { items=items.Take(100),hasMore=items.Count>100 });
    }
    [HttpPost("messages/{id:long}/answers")]
    public async Task<IActionResult> Answer(long id,AnswerQuestionRequest input,CancellationToken ct)
    {
        try
        {
            var result=await questions.Submit(id,input,HttpContext.Caller(),ct);
            if(result.Created)
            {
                signal.Pulse();
                await Notify(id,result.Answer.ReplyId);
            }
            return Ok(result.Answer);
        }
        catch(QuestionFailure e) { return Problem(statusCode:e.Status,title:e.Message); }
    }
    [HttpPost("messages/{id:long}/reopen-decision")]
    public async Task<IActionResult> Reopen(long id,ReopenQuestionRequest input,CancellationToken ct)
    {
        try
        {
            await questions.Reopen(id,input.ExpectedRevision,HttpContext.Caller(),ct);
            await Notify(id,null);
            return Ok(await messages.GetAsync(id,ct));
        }
        catch(QuestionFailure e) { return Problem(statusCode:e.Status,title:e.Message); }
    }
    private async Task Notify(long id,long? reply)
    {
        try
        {
            if(reply is {} replyId && await messages.GetAsync(replyId,CancellationToken.None) is {} message)
                await hub.SendAsync("messageCreated",message,CancellationToken.None);
            if(await messages.GetAsync(id,CancellationToken.None) is {} q)
                await hub.SendAsync("messageResolved",new { q.Id,q.ResolvedAt,q.ResolvedBy },CancellationToken.None);
        }
        catch(Exception e) { logger.LogWarning(e,"Decision persisted but live hint failed for {QuestionId}",id); }
    }
}
internal static class QuestionReferenceText
{
    internal static string DeserializeQuestionText(this System.Text.Json.JsonElement value)
        => QuestionSpec.Parse(value.GetRawText())?.ReferenceText() ?? "";
}
