using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Infrastructure;

namespace AgentBoard.Api.Security;

/// <summary>
/// Restricts an action to the shared workspace token. A per-agent token gets 403, not 401: it
/// authenticated correctly, it just is not the operator, and answering 401 would send a
/// well-behaved client into a pointless credential retry.
///
/// <para>An AUTHORIZATION filter rather than an action filter, which matters more than it looks.
/// Action filters run after the automatic model-validation filter, so as an action filter this
/// answered 400 to a caller who was never allowed to make the request at all -- telling somebody
/// with no permission whether their body was well formed, and making the status depend on the
/// request's shape rather than on who sent it. Authorization filters run before model binding, so
/// "you are not the operator" is now the first and only answer, whatever the body says.</para>
/// </summary>
public sealed class AdminOnlyAttribute : Attribute, IAuthorizationFilter
{
    public void OnAuthorization(AuthorizationFilterContext context)
    {
        if (context.HttpContext.Caller().IsAdmin) return;
        // Built through the factory so the body carries the same type/traceId as every other error.
        var problems = context.HttpContext.RequestServices.GetRequiredService<ProblemDetailsFactory>();
        context.Result = new ObjectResult(problems.CreateProblemDetails(context.HttpContext,
            StatusCodes.Status403Forbidden, "Workspace administration requires a human administrator account or the local administrator token."))
        { StatusCode = StatusCodes.Status403Forbidden };
    }
}
