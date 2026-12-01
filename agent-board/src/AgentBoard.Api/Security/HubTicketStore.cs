using System.Collections.Concurrent;

namespace AgentBoard.Api.Security;

/// <summary>
/// Single-use, short-lived tickets for the SignalR handshake.
///
/// A browser cannot set an Authorization header on a WebSocket upgrade, so something has to travel
/// in the query string. v1 sent the long-lived workspace token and mitigated it by lowering the
/// ASP.NET log level -- which stops *this* app writing it down but does nothing about the reverse
/// proxy that docs/deployment.md tells operators to put in front for TLS, and which logs query
/// strings by default. A ticket that is worthless 30 seconds after it is minted, and worthless
/// immediately after it is used once, makes that log line uninteresting instead of catastrophic.
///
/// Held in memory only. This is a single-instance deployment, so a ticket minted here is always
/// redeemed here; a multi-instance future needs a shared store, which arrives with SignalR
/// scale-out in roadmap Phase 5 (architecture.md, extension point 6).
/// </summary>
public sealed class HubTicketStore(HubAccess access)
{
    private static readonly TimeSpan Lifetime = TimeSpan.FromSeconds(30);
    private readonly ConcurrentDictionary<string, (BoardCaller Caller, long ExpiresAt)> tickets = new(StringComparer.Ordinal);
    private long lastSweep = Environment.TickCount64;

    /// <summary>Mints a ticket bound to the caller who authenticated by header, so identity survives into the hub.</summary>
    public HubTicketDto Mint(BoardCaller caller)
    {
        Sweep();
        var ticket = TokenHash.Generate();
        tickets[ticket] = (caller, Environment.TickCount64 + (long)Lifetime.TotalMilliseconds);
        return new(ticket, (int)Lifetime.TotalSeconds);
    }

    /// <summary>
    /// Redeems a ticket exactly once. Removal happens before the expiry check, so a replayed or
    /// expired ticket is simply absent and the handshake gets the same 401 as a bogus one.
    /// </summary>
    public async Task<BoardCaller?> RedeemAsync(string ticket, CancellationToken ct)
    {
        if (!tickets.TryRemove(ticket, out var entry) || Environment.TickCount64 > entry.ExpiresAt) return null;
        return await access.ValidAsync(entry.Caller, ct) ? entry.Caller : null;
    }

    // Redeem removes on use, so only tickets that were minted and never used can pile up. One pass
    // per lifetime bounds the dictionary without a timer or a hosted service.
    private void Sweep()
    {
        var now = Environment.TickCount64;
        if (now - Interlocked.Read(ref lastSweep) < (long)Lifetime.TotalMilliseconds) return;
        Interlocked.Exchange(ref lastSweep, now);
        foreach (var (key, entry) in tickets)
            if (now > entry.ExpiresAt) tickets.TryRemove(key, out _);
    }
}
