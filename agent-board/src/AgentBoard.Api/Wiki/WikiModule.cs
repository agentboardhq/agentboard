namespace AgentBoard.Api.Wiki;

public static class WikiModule
{
    /// <summary>
    /// Wiki wiring. <see cref="WikiStore"/> is a singleton over the shared <c>NpgsqlDataSource</c>,
    /// exactly like <c>MessageStore</c>: it holds no per-request state and opens its own connection
    /// and transaction per write.
    /// </summary>
    public static IServiceCollection AddWikiModule(this IServiceCollection services)
        => services.AddSingleton<WikiStore>().AddSingleton<WikiBundler>();
}
