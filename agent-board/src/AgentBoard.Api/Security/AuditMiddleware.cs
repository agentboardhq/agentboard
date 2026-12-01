namespace AgentBoard.Api.Security;

/// <summary>
/// Records every mutating /api request against the caller <see cref="TokenMiddleware"/> resolved.
///
/// This is middleware rather than calls inside controllers on purpose: a controller-level audit is
/// something a future endpoint can forget, and every such call would have to be added to somebody
/// else's feature folder. Sitting on the pipeline, it cannot be bypassed by adding a route.
///
/// It records what happened, not what was said. Request bodies are deliberately not stored: the
/// content of a message or a wiki save is already in <c>messages</c> and <c>wiki_revisions</c>, so
/// copying it here would add no information an operator does not already have, while doubling the
/// number of places a sensitive paste has to be scrubbed from. The trail answers "who did that, to
/// what, when, and did it succeed" and points at the row that holds the content.
/// </summary>
public sealed class AuditMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context, AuditWriter audit)
    {
        if (!context.Request.Path.StartsWithSegments("/api")
            || context.Request.Method is not ("POST" or "PUT" or "PATCH" or "DELETE"))
        {
            await next(context);
            return;
        }
        try { await next(context); }
        catch
        {
            // The exception handler that turns this into a response sits further out, so the status
            // on the context is still the default. Record the status the client will actually see.
            Record(context, audit, StatusCodes.Status500InternalServerError);
            throw;
        }
        Record(context, audit, context.Response.StatusCode);
    }

    private static void Record(HttpContext context, AuditWriter audit, int status)
    {
        var caller = context.Caller();
        var path = context.Request.Path.Value ?? "";
        audit.Enqueue(new(DateTime.UtcNow, caller.AuditActor, caller.IsAdmin,
            context.Request.Method, path.Length > 400 ? path[..400] : path, status,
            // Behind the reverse proxy that docs/deployment.md recommends for TLS this is the
            // proxy's address, not the client's. Recording it anyway is still useful -- it
            // distinguishes a proxied request from one arriving directly over WireGuard -- but it
            // must not be read as the real client. Trusting a forwarded header instead would mean
            // recording whatever the caller chose to claim, which is worse than recording the hop
            // we can actually see; a real answer needs ForwardedHeaders with a known proxy list.
            context.Connection.RemoteIpAddress?.ToString()));
    }
}

public static class BoardAuditExtensions
{
    /// <summary>
    /// Registers the audit trail. Place it immediately after <see cref="TokenMiddleware"/> so every
    /// recorded row has a resolved actor.
    /// </summary>
    public static IApplicationBuilder UseBoardAudit(this IApplicationBuilder app) => app.UseMiddleware<AuditMiddleware>();
}
