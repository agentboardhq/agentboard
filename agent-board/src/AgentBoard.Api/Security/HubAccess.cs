using Microsoft.AspNetCore.SignalR;
using Npgsql;
using AgentBoard.Api.Messages;

namespace AgentBoard.Api.Security;

/// <summary>
/// A connection is a continuing grant, not a permanent copy of handshake identity. The gate
/// orders local revocation against registration and fan-out; checking only during handshake
/// would leave a revoked worker receiving messages until its socket happened to close.
/// </summary>
public sealed class HubAccess(NpgsqlDataSource db, IHubContext<BoardHub> hub)
{
    private readonly SemaphoreSlim gate = new(1, 1);
    private readonly Dictionary<string, (BoardCaller Caller, Action Abort)> connections = new();

    public async Task<bool> ValidAsync(BoardCaller caller, CancellationToken ct)
    {
        if (caller.LocalAdminToken) return true;
        if (caller.AgentId is null || caller.Access != BoardAccess.Full || caller.CredentialHash is null) return false;
        // No directory cache here: rotation changes the hash, and an old connection must not
        // regain access when the same agent is re-enabled with a different credential.
        await using var cmd = db.CreateCommand("SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL)");
        cmd.Parameters.AddWithValue(caller.AgentId);
        cmd.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    public async Task<bool> RegisterAsync(HubCallerContext context, BoardCaller caller)
    {
        await gate.WaitAsync(context.ConnectionAborted);
        try
        {
            if (!await ValidAsync(caller, context.ConnectionAborted)) return false;
            connections[context.ConnectionId] = (caller, context.Abort);
            return true;
        }
        finally { gate.Release(); }
    }

    public async Task RemoveAsync(string id)
    {
        await gate.WaitAsync();
        try { connections.Remove(id); }
        finally { gate.Release(); }
    }

    public async Task SendAsync(string method, object payload, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            foreach (var (id, entry) in connections.ToArray())
            {
                if (!await ValidAsync(entry.Caller, ct))
                { connections.Remove(id); entry.Abort(); continue; }
                // A slow client cannot hold the revocation gate indefinitely. A failed live
                // hint is recoverable through the browser's ordinary HTTP reconciliation.
                using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
                deadline.CancelAfter(TimeSpan.FromSeconds(2));
                try { await hub.Clients.Client(id).SendCoreAsync(method, [payload], deadline.Token); }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                { connections.Remove(id); entry.Abort(); }
            }
        }
        finally { gate.Release(); }
    }

    public async Task<IDisposable> TransitionAsync(string agentId, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        return new Transition(this, agentId);
    }

    private sealed class Transition(HubAccess owner, string agentId) : IDisposable
    {
        public void Dispose()
        {
            try
            {
                // Disconnect even on a failed/ambiguous database operation. Reconnecting with
                // a still-valid credential is preferable to retaining possibly revoked access.
                foreach (var (id, entry) in owner.connections.ToArray())
                    if (entry.Caller.AgentId == agentId)
                    { owner.connections.Remove(id); entry.Abort(); }
            }
            finally { owner.gate.Release(); }
        }
    }
}
