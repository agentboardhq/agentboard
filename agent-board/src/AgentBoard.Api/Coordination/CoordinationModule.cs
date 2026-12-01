namespace AgentBoard.Api.Coordination;

/// <summary>
/// Registers the coordination feature: claimable tasks with expiring leases, and durable consumer cursors.
/// Controllers are discovered by AddControllers(), so only injected services belong here.
/// </summary>
public static class CoordinationModule
{
    public static IServiceCollection AddCoordination(this IServiceCollection services) => services
        .AddSingleton<TaskStore>()
        .AddSingleton<ConsumerStore>();
}
