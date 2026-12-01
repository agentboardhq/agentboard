namespace AgentBoard.Api.Teams;

/// <summary>
/// Working groups and the human principals behind agents. Both stores hold no per-request state, so
/// both are singletons, matching the other feature modules. Controllers are discovered by
/// AddControllers(), so only injected services belong here.
///
/// <see cref="TeamStore"/> is also injected by <c>Security.IdentityController</c> (whoami reports
/// the caller's teams) and by <c>Coordination.TasksController</c> (wording a refused team claim).
/// It is registered once, here, rather than a second time in those modules: two registrations of a
/// singleton would silently give one of them a different instance.
/// </summary>
public static class TeamModule
{
    public static IServiceCollection AddTeams(this IServiceCollection services) => services
        .AddSingleton<TeamStore>()
        .AddSingleton<UserStore>();
}
