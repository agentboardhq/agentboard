namespace AgentBoard.Api.Messages;

/// <summary>
/// Everything the board's messaging feature needs. All three are singletons: MessageStore holds no
/// per-request state, and MessageSignal must be shared or long-poll readers would each wait on a
/// private signal that nothing pulses.
/// </summary>
public static class MessagingModule
{
    public static IServiceCollection AddMessaging(this IServiceCollection services) => services
        .AddSingleton<MessageStore>()
        .AddSingleton<QuestionStore>()
        .AddSingleton<MessageSignal>()
        .AddSingleton<MessageService>();
}
