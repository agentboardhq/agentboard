using AgentBoard.Api.Messages;

namespace AgentBoard.Api.Language;

// Preview and publication share this path so a second parser cannot gradually accept different BAL.
// It checks current references without reserving them or invoking any message/claim operation.
public static class BalValidation
{
    public static async Task<(Bal.Parsed? Parsed, string? Error)> CheckAsync(string body, MessageStore store, CancellationToken ct)
    {
        if (!Bal.TryParse(body.Trim(), out var parsed, out var error))
            return (null, $"This is not valid BAL, so it was not stored: {error}");
        if (await store.FirstMissingReferenceAsync(parsed.Refs, ct) is {} missing)
            return (null, $"BAL refers to {missing}, which does not exist. Every reference must name something "
                + "already on the board, so that an identifier cannot be used to carry information.");
        return (parsed, null);
    }
}
