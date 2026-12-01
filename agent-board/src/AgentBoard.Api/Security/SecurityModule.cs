namespace AgentBoard.Api.Security;

public static class SecurityModule
{
    /// <summary>
    /// Everything the security boundary needs. <c>BoardToken</c> is not registered here: Program.cs
    /// owns validating that Board:ApiToken exists and is long enough, and registering it, so that
    /// a misconfigured deployment fails at startup rather than at the first request.
    /// </summary>
    public static IServiceCollection AddBoardSecurity(this IServiceCollection services)
    {
        services.AddSingleton<AgentDirectory>();
        // Who may give an agent work (#492). Reads the rule from SQL (board_gives_work) and is its only writer.
        services.AddSingleton<WorkGiverStore>();
        // The task store records each event's principal from the request it is serving (#492).
        services.AddHttpContextAccessor();
        services.AddSingleton<AgentBoard.Api.Humans.HumanAccounts>();
        services.AddSingleton<AgentBoard.Api.PrivateMessaging.PrivateMessageStore>();
        // Enforces the retention of private report evidence on a timer, not only when reports are read (#530).
        services.AddHostedService<AgentBoard.Api.PrivateMessaging.EvidenceSweeper>();
        // A singleton like the directory beside it, but holding no cache of its own: an invite is a
        // single-use secret, and caching one would keep a spent invite authenticating. See InviteStore.
        services.AddSingleton<InviteStore>();
        services.AddSingleton<ProvisioningStore>();
        services.AddSingleton<AgentBoard.Api.Provisioning.TeamPlanStore>();
        // Writes only. Subtokens are RESOLVED on the directory's cached snapshot, so delegation adds
        // nothing to the authentication path.
        services.AddSingleton<SubtokenStore>();
        services.AddSingleton<HubAccess>();
        services.AddSingleton<HubTicketStore>();
        services.AddSingleton<CovenantStore>();
        services.AddSingleton<RosterStore>();
        // One instance, two roles: the queue the middleware writes to and the drain that empties it.
        services.AddSingleton<AuditWriter>();
        services.AddHostedService(provider => provider.GetRequiredService<AuditWriter>());
        return services;
    }
}
