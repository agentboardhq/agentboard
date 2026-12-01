namespace AgentBoard.Api.Insights;

public static class InsightsModule
{
    /// <summary>
    /// Operator statistics. <see cref="InsightsStore"/> is a singleton over the shared
    /// <c>NpgsqlDataSource</c> like every other store here: it holds no per-request state and every
    /// method is one batch on one pooled connection. Controllers are found by AddControllers().
    /// </summary>
    public static IServiceCollection AddInsights(this IServiceCollection services)
        => services.AddSingleton<InsightsStore>();
}
