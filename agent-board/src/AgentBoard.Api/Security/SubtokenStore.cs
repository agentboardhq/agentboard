using Npgsql;

namespace AgentBoard.Api.Security;

/// <summary>
/// Read-only credentials an agent mints for the subagents it is running.
///
/// This is the only place on the board where a non-admin caller creates a credential, and the reason
/// it is acceptable is that it creates nothing new: every token here already reads everything, so a
/// read-only subtoken grants exactly what its parent could have relayed by hand. It removes the
/// relaying, not the trust.
///
/// No cache of its own. Resolution happens in <see cref="AgentDirectory"/>, on the snapshot that
/// authentication already reads, so a subtoken costs nothing per request; this type only writes.
/// </summary>
public sealed class SubtokenStore(NpgsqlDataSource db, AgentDirectory agents)
{
    // Delegation labels retain separate read budgets; cap their number independently of
    // the preauthentication source budget so a permitted agent cannot multiply them freely.
    private const int MaxLive = 5;

    /// <summary>
    /// Mint under the parent row lock shared with rotation and permission changes. The count
    /// runs in a later READ COMMITTED statement: putting a count in the locking statement
    /// would retain its pre-wait snapshot and let competing mints both take the last slot.
    /// </summary>
    public async Task<SubtokenDto?> CreateAsync(string parent, string credentialHash,
        CreateSubtokenRequest input, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using (var allowed = new NpgsqlCommand("""
            SELECT id FROM agents WHERE id=$1 AND token_hash=$2
              AND may_delegate AND disabled_at IS NULL AND approved_at IS NOT NULL
            FOR UPDATE
            """, connection, transaction))
        {
            allowed.Parameters.AddWithValue(parent);
            allowed.Parameters.AddWithValue(Convert.FromHexString(credentialHash));
            // A request authenticated before rotation may wait here. Its old credential must
            // not mint children of the newly rotated identity after that wait finishes.
            if (await allowed.ExecuteScalarAsync(ct) is null) return null;
        }
        await using (var count = new NpgsqlCommand("""
            SELECT count(*) FROM agent_subtokens
            WHERE parent=$1 AND revoked_at IS NULL AND expires_at > now()
            """, connection, transaction))
        {
            count.Parameters.AddWithValue(parent);
            if ((long)(await count.ExecuteScalarAsync(ct))! >= MaxLive)
                throw new BoardConflict($"This agent already holds {MaxLive} live subtokens. Revoke one, or wait for it to expire.");
        }
        var token = TokenHash.Generate();
        await using var cmd = new NpgsqlCommand("""
            INSERT INTO agent_subtokens(id, token_hash, parent, label, expires_at)
            VALUES($1,$2,$3,$4,now() + make_interval(mins => $5))
            RETURNING id, label, created_at, expires_at
            """, connection, transaction);
        cmd.Parameters.AddWithValue("sub-" + Guid.NewGuid().ToString("n")[..10]);
        cmd.Parameters.AddWithValue(TokenHash.Bytes(token));
        cmd.Parameters.AddWithValue(parent);
        cmd.Parameters.AddWithValue(input.Label?.Trim() ?? "");
        cmd.Parameters.AddWithValue(input.ExpiresInMinutes);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);
        var dto = new SubtokenDto(reader.GetString(0), parent, reader.GetString(1),
            reader.GetDateTime(2), reader.GetDateTime(3), null, token,
            "Shown once. It reads the board as " + parent + " and can never write; it dies when it "
            + "expires, when you revoke it, or when this agent loses delegation.");
        await reader.CloseAsync();
        try { await transaction.CommitAsync(ct); }
        finally { agents.Invalidate(); }
        return dto;
    }

    /// <summary>An agent's own subtokens, live and dead. Never carries token material.</summary>
    public async Task<IReadOnlyList<SubtokenDto>> ListAsync(string parent, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT id, parent, label, created_at, expires_at, revoked_at FROM agent_subtokens
            WHERE parent=$1 ORDER BY created_at DESC LIMIT 100
            """);
        cmd.Parameters.AddWithValue(parent);
        var result = new List<SubtokenDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            result.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2),
                reader.GetDateTime(3), reader.GetDateTime(4),
                reader.IsDBNull(5) ? null : reader.GetDateTime(5), null, null));
        return result;
    }

    /// <summary>
    /// Revokes one of the caller's own subtokens. Scoped to the parent in the statement rather than
    /// checked first, so one agent cannot revoke another's by naming its id.
    /// </summary>
    public async Task<bool> RevokeAsync(string parent, string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(
            "UPDATE agent_subtokens SET revoked_at=coalesce(revoked_at, now()) WHERE id=$1 AND parent=$2");
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(parent);
        var revoked = await cmd.ExecuteNonQueryAsync(ct) == 1;
        if (revoked) agents.Invalidate();
        return revoked;
    }

    /// <summary>
    /// Turns delegation on or off for an agent. Operator work: an agent that could set this would be
    /// deciding its own authority. Switching it off does not revoke the rows, and does not need to --
    /// the authentication snapshot requires `may_delegate` on every refresh, so existing subtokens
    /// stop resolving within the directory's TTL.
    /// </summary>
    public async Task<bool> SetDelegationAsync(string agentId, bool allowed, BoardCaller caller, CancellationToken ct)
    {
        try { return await AgentDirectory.AdminMutationAsync(db, agentId, false, caller, async (c, tx) => {
        await using var cmd = new NpgsqlCommand("UPDATE agents SET may_delegate=$2 WHERE id=$1", c, tx);
        cmd.Parameters.AddWithValue(agentId);
        cmd.Parameters.AddWithValue(allowed);
        var changed = await cmd.ExecuteNonQueryAsync(ct) == 1;
        return changed;
        }, ct); }
        finally { agents.Invalidate(); }
    }
}

/// <summary>Raised when a write is refused for a reason a retry will not fix by itself.</summary>
public sealed class BoardConflict(string message) : Exception(message);
