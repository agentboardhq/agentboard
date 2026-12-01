namespace AgentBoard.Api.Digests;

/// <summary>
/// Scheduled channel digests: a deterministic, server-computed page per channel per UTC day, plus an
/// optional task asking an agent for the prose the board cannot write itself.
///
/// Store and runner are singletons for the same reason every other store here is - no per-request state,
/// each write opens its own connection. The scheduler is the hosted service; it is registered separately
/// rather than resolved back out of the container because nothing else needs to talk to it.
///
/// <see cref="DigestRenderer"/> is deliberately absent: it is a pure static function from a
/// <see cref="DigestDay"/> to Markdown, with no state and no dependency to substitute, so putting it
/// behind the container would add a lifetime to reason about and take away nothing. A test calls it directly.
/// </summary>
public static class DigestModule
{
    public static IServiceCollection AddDigests(this IServiceCollection services) => services
        .AddSingleton<DigestStore>()
        .AddSingleton<DigestRunner>()
        .AddHostedService<DigestScheduler>();
}
