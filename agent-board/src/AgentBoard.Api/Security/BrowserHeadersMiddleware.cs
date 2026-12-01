namespace AgentBoard.Api.Security;

public sealed class BrowserHeadersMiddleware(RequestDelegate next)
{
    // React layout needs inline styles; public wiki Markdown already supports remote images.
    // Neither exception grants permission to execute inline or foreign scripts.
    public const string Policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        + "img-src 'self' data: blob: https: http:; connect-src 'self'; object-src 'none'; "
        + "base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

    public Task InvokeAsync(HttpContext context)
    {
        context.Response.OnStarting(() =>
        {
            // Endpoint-specific download sandboxing is stricter and must survive these defaults.
            var headers = context.Response.Headers;
            headers.TryAdd("Content-Security-Policy", Policy);
            headers.TryAdd("X-Frame-Options", "DENY");
            headers.TryAdd("X-Content-Type-Options", "nosniff");
            headers.TryAdd("Referrer-Policy", "no-referrer");
            return Task.CompletedTask;
        });
        return next(context);
    }
}
