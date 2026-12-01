using System.Threading.RateLimiting;

namespace AgentBoard.Api.RateLimits;

/// <summary>
/// Bound authentication work before parsing any claimed identity. A token-keyed budget
/// lets an unauthenticated sender buy a fresh allowance by changing meaningless bytes.
/// The aggregate limiter also bounds partition creation across many source addresses.
/// </summary>
public sealed class AdmissionBudget : IDisposable
{
    private readonly FixedWindowRateLimiter aggregate;
    private readonly PartitionedRateLimiter<HttpContext> sources;

    public AdmissionBudget(IConfiguration configuration)
    {
        var sourceLimit = configuration.GetValue("Board:RateLimit:AdmissionPerSourcePerMinute", 2400);
        aggregate = new(new FixedWindowRateLimiterOptions {
            PermitLimit = configuration.GetValue("Board:RateLimit:AdmissionTotalPerMinute", 12000),
            Window = TimeSpan.FromMinutes(1), QueueLimit = 0 });
        sources = PartitionedRateLimiter.Create<HttpContext, string>(context => {
            var login = context.Request.Path.Equals("/api/v1/auth/login", StringComparison.OrdinalIgnoreCase);
            // Deliberately ignore forwarded headers. Until an operator configures a trusted
            // proxy boundary, its socket address is safer than a client-supplied IP claim.
            var address = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            return RateLimitPartition.GetFixedWindowLimiter((login ? "login:" : "source:") + address,
                _ => new FixedWindowRateLimiterOptions {
                    PermitLimit = login ? 20 : sourceLimit,
                    Window = TimeSpan.FromMinutes(1), QueueLimit = 0 });
        });
    }

    public bool Admit(HttpContext context)
    {
        using var total = aggregate.AttemptAcquire();
        if (!total.IsAcquired) return false;
        using var source = sources.AttemptAcquire(context);
        return source.IsAcquired;
    }

    public void Dispose() { sources.Dispose(); aggregate.Dispose(); }
}

public sealed class AdmissionMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context, AdmissionBudget budget)
    {
        var path = context.Request.Path;
        if ((path.StartsWithSegments("/api") || path.StartsWithSegments("/hubs")) && !budget.Admit(context))
        {
            context.Response.Headers.RetryAfter = "60";
            await Results.Problem(statusCode: 429, title: "Request admission limit reached. Back off and retry.").ExecuteAsync(context);
            return;
        }
        await next(context);
    }
}
