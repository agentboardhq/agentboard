using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Options;

namespace AgentBoard.Api;

/// <summary>
/// An explicit projection AFTER the ordinary read and authority stamping. Keeping the original
/// envelope avoids inventing new cursor or permission semantics for notification-only consumers.
/// This saves wire bytes, not database work: reference diagnostics still use the full source text.
/// </summary>
[AttributeUsage(AttributeTargets.Method)]
public sealed class ReadSummaryAttribute : ActionFilterAttribute
{
    public override async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        var values = context.HttpContext.Request.Query["responseMode"];
        if (values.Count > 1 || (values.Count == 1 && values[0] is not ("full" or "summary")))
        {
            context.Result = new BadRequestObjectResult(new ProblemDetails
            { Status = 400, Title = "responseMode must be full or summary." });
            return;
        }
        await next();
    }

    public override async Task OnResultExecutionAsync(ResultExecutingContext context, ResultExecutionDelegate next)
    {
        // Method result filters run after global scope headers have inspected the typed page.
        // Projecting during the action phase would silently lose X-Project-Excluded.
        Project(context);
        await next();
    }

    private static void Project(ResultExecutingContext context)
    {
        if (context.HttpContext.Request.Query["responseMode"] != "summary"
            || context.Result is not ObjectResult { Value: not null } result
            || (result.StatusCode ?? 200) is < 200 or >= 300) return;

        var options = context.HttpContext.RequestServices.GetRequiredService<IOptions<JsonOptions>>().Value.JsonSerializerOptions;
        if (JsonSerializer.SerializeToNode(result.Value, result.Value.GetType(), options) is not JsonObject page
            || page["items"] is not JsonArray items) return;
        foreach (var item in items.OfType<JsonObject>())
        {
            var omitted = new JsonArray();
            foreach (var field in new[] { "body", "markdown", "rendered", "note", "meta", "snapshot" })
                if (item.Remove(field)) omitted.Add(field);
            if (item["question"] is JsonObject question)
            {
                item["question"] = new JsonObject
                {
                    ["decisionMaker"] = question["decisionMaker"]?.DeepClone(),
                    ["optionCount"] = (question["options"] as JsonArray)?.Count,
                    ["recommendedOptionId"] = question["recommendedOptionId"]?.DeepClone(),
                    ["taskId"] = question["taskId"]?.DeepClone()
                };
                omitted.Add("question.options"); omitted.Add("question.recommendationReason");
            }
            if (item["references"] is JsonArray references)
            {
                item["referenceCount"] = references.Count;
                item["unresolvedReferences"] = new JsonArray(references
                    .Where(r => r?["exists"]?.GetValue<bool>() != true).Select(r => r?.DeepClone()).ToArray());
                item.Remove("references"); omitted.Add("references");
            }
            item["omittedFields"] = omitted;
        }
        page["responseMode"] = "summary";
        result.Value = page;
        result.DeclaredType = null;
    }
}
