using Microsoft.AspNetCore.SignalR;

namespace AgentBoard.Api.Messages;

public sealed class BoardHub(AgentBoard.Api.Security.HubAccess access) : Hub
{
    public override async Task OnConnectedAsync()
    {
        var context = Context.GetHttpContext();
        if (context is null || !await access.RegisterAsync(Context, AgentBoard.Api.Security.CallerAccessor.Caller(context)))
        { Context.Abort(); return; }
        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        await access.RemoveAsync(Context.ConnectionId);
        await base.OnDisconnectedAsync(exception);
    }
}

public sealed class MessageSignal
{
    private TaskCompletionSource signal = NewSignal();
    private static TaskCompletionSource NewSignal() => new(TaskCreationOptions.RunContinuationsAsynchronously);
    public Task Current => Volatile.Read(ref signal).Task;
    public void Pulse() => Interlocked.Exchange(ref signal, NewSignal()).TrySetResult();
}

public sealed class MessageService(MessageStore store, MessageSignal signal, AgentBoard.Api.Security.HubAccess hub, ILogger<MessageService> logger)
{
    public async Task<MessagePage> ReadAsync(MessageQuery query, CancellationToken ct)
    {
        var deadline = DateTime.UtcNow.AddSeconds(query.EffectiveWaitSeconds);
        while (true)
        {
            var notification = signal.Current; // Subscribe before reading to avoid a lost wake-up.
            var page = await store.ListAsync(query, ct);
            var remaining = deadline - DateTime.UtcNow;
            if (page.Items.Count > 0 || remaining <= TimeSpan.Zero) return page;
            // Recheck to recover missed notifications and external commits.
            await Task.WhenAny(notification, Task.Delay(remaining < TimeSpan.FromSeconds(2) ? remaining : TimeSpan.FromSeconds(2), ct));
            ct.ThrowIfCancellationRequested();
        }
    }
    public async Task<(MessageDto Message, bool Created)> PostAsync(PostMessageRequest input, CancellationToken ct)
    {
        input.Sender = input.Sender.Trim();
        input.Recipient = string.IsNullOrWhiteSpace(input.Recipient) ? null : input.Recipient.Trim();
        input.Body = input.Body.Trim();
        if (input.Question?.Rejection(input.Kind, input.Format, input.Recipient) is {} invalid) throw new BoardRequestException(invalid);
        // A BAL body is validated, canonicalised and reference-checked BEFORE anything is stored, so
        // the invariant the format rests on -- every stored row renders -- holds by construction rather
        // than by hope. Canonicalising here also means spacing and casing cannot survive as a side
        // channel: two spellings of one statement become one stored string.
        if (input.Format == "bal")
        {
            var (parsed, error) = await Language.BalValidation.CheckAsync(input.Body, store, ct);
            if (error is not null) throw new BoardRequestException(error);
            input.Body = parsed!.Canonical;
        }
        var result = await store.PostAsync(input, ct);
        if (result.Created)
        {
            signal.Pulse();
            try { await hub.SendAsync("messageCreated", result.Message, CancellationToken.None); }
            catch (Exception ex) { logger.LogWarning(ex, "Live notification failed for persisted message {MessageId}", result.Message.Id); }
        }
        return result;
    }

    public Task<(MessageDto? Message, bool Changed)> ResolveAsync(long id, string resolvedBy, CancellationToken ct)
        => TransitionAsync(store.ResolveAsync(id, resolvedBy.Trim(), ct));

    public Task<(MessageDto? Message, bool Changed)> UnresolveAsync(long id, CancellationToken ct)
        => TransitionAsync(store.UnresolveAsync(id, ct));

    // No Pulse: a resolution creates no row, so it can never satisfy a waiting long poll. Only the
    // live hint is sent, and a failed hint must not fail the request.
    private async Task<(MessageDto? Message, bool Changed)> TransitionAsync(Task<(MessageDto? Message, bool Changed)> transition)
    {
        var result = await transition;
        if (result is { Changed: true, Message: { } message })
            try { await hub.SendAsync("messageResolved", new { message.Id, message.ResolvedBy, message.ResolvedAt }, CancellationToken.None); }
            catch (Exception ex) { logger.LogWarning(ex, "Live notification failed for resolved message {MessageId}", message.Id); }
        return result;
    }
}
