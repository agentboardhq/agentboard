using Npgsql;

namespace AgentBoard.Api.Security;

/// <summary>
/// One-time invites: the way an agent gets onto this board without a human handling the workspace
/// token.
///
/// WHY NOTHING HERE IS CACHED, unlike <see cref="AgentDirectory"/>. That class caches because
/// authentication runs on every request and the answer changes rarely. An invite is the opposite on
/// both counts: it is looked up on exactly one route that is called once in an agent's lifetime, and
/// its answer changes permanently the moment it is used. A five-second cache over a single-use secret
/// would mean a redeemed invite still authenticating for five seconds -- which is precisely the window
/// two sessions primed with the same prompt would arrive in.
/// </summary>
public sealed class InviteStore(NpgsqlDataSource db, AgentDirectory agents)
{
    private const string Columns = """
        id, owner, note, created_by, created_at, expires_at, revoked_at, redeemed_at, redeemed_agent,
        CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
             WHEN redeemed_at IS NOT NULL THEN 'redeemed'
             WHEN expires_at <= now() THEN 'expired'
             ELSE 'open' END
        """;

    /// <summary>Mints an invite and returns its only copy of the secret. Null when the user is unknown.</summary>
    public async Task<InviteTokenDto?> CreateAsync(CreateInviteRequest input, string createdBy, BoardCaller caller,
        CancellationToken ct)
    {
        var token = TokenHash.Generate();
        // The id is public and appears on the approval screen; it is not the secret and is never
        // compared against one. It is short because a human reads it when revoking.
        var id = "inv-" + Guid.NewGuid().ToString("n")[..10];
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        InviteTokenDto? minted;
        // Owner selected from users in the same statement as the insert, so an unknown user writes
        // nothing -- the same shape, and the same reasoning, as AgentDirectory.CreateAsync.
        await using (var cmd = new NpgsqlCommand("""
            INSERT INTO agent_invites(id, token_hash, owner, note, created_by, expires_at)
            SELECT $1,$2,id,$3,$4, now() + make_interval(mins => $5) FROM users WHERE id=$6
            RETURNING id, expires_at
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(TokenHash.Bytes(token));
            cmd.Parameters.AddWithValue(input.Note ?? "");
            cmd.Parameters.AddWithValue(createdBy);
            cmd.Parameters.AddWithValue(input.ExpiresInMinutes);
            cmd.Parameters.AddWithValue(input.UserId);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            minted = await reader.ReadAsync(ct)
                ? new(reader.GetString(0), token, reader.GetDateTime(1),
                    "Shown once. Paste it into the new agent's prompt; it can call nothing but the redeem "
                    + "route, and the agent it creates can do nothing at all until you approve it.")
                : null;
        }
        // An invite is a credential that becomes an agent, so it is minted on the authority the caller
        // holds when it commits, not the one it held when the request was authenticated (#548). Checked
        // after the insert's waits, as AgentDirectory.AdminMutationAsync does: a refusal throws and the
        // rollback discards the secret, which has not left this method.
        if (!await LiveAuthority.AdminAsync(connection, transaction, caller, ct)) throw new AdminIdentityRefused();
        await transaction.CommitAsync(ct);
        return minted;
    }

    public async Task<IReadOnlyList<InviteDto>> ListAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns} FROM agent_invites ORDER BY created_at DESC");
        var result = new List<InviteDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            result.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3),
                reader.GetDateTime(4), reader.GetDateTime(5),
                reader.IsDBNull(6) ? null : reader.GetDateTime(6),
                reader.IsDBNull(7) ? null : reader.GetDateTime(7),
                reader.IsDBNull(8) ? null : reader.GetString(8), reader.GetString(9)));
        return result;
    }

    /// <summary>Revokes an unredeemed invite. Idempotent, and deliberately does nothing to an invite
    /// already redeemed -- the agent it produced is revoked through the agent, not through this.</summary>
    public async Task<bool> RevokeAsync(string id, BoardCaller caller, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        bool revoked;
        await using (var cmd = new NpgsqlCommand(
            "UPDATE agent_invites SET revoked_at=coalesce(revoked_at, now()) WHERE id=$1 AND redeemed_at IS NULL",
            connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            revoked = await cmd.ExecuteNonQueryAsync(ct) == 1;
        }
        // Revoking looks harmless, but it is still administration: an admin removed while this waited on
        // a redemption's row lock must not be able to cancel somebody else's onboarding (#548).
        if (!await LiveAuthority.AdminAsync(connection, transaction, caller, ct)) throw new AdminIdentityRefused();
        await transaction.CommitAsync(ct);
        return revoked;
    }

    /// <summary>
    /// The invite id for a presented secret, or null. Matches only an invite that is still usable, so
    /// a revoked, expired or spent secret authenticates as nothing rather than reaching the redeem
    /// route and being refused there.
    /// </summary>
    public async Task<string?> FindAsync(string token, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT id FROM agent_invites
            WHERE token_hash=$1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
            """);
        cmd.Parameters.AddWithValue(TokenHash.Bytes(token));
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>
    /// Spends the invite and creates the agent it names, pending approval.
    ///
    /// TRANSACTIONAL, AND THE ORDER MATTERS. `SELECT ... FOR UPDATE` runs first and takes the row
    /// lock, so two sessions primed with the same prompt serialise on it: the loser blocks until the
    /// winner commits, then re-evaluates its predicate against the committed row, sees the invite
    /// spent and gets nothing. Check-then-insert without the lock would let both through and produce
    /// two agents from one invite, with nothing anywhere reporting it.
    ///
    /// The row is LOCKED rather than updated here, and that is not a stylistic choice: marking it
    /// redeemed before the agent exists would violate the `redeemed_together` check, and PostgreSQL
    /// cannot defer a CHECK constraint the way it can a foreign key. So the two columns that must
    /// agree are written in one statement at the end, once the agent they name is real.
    ///
    /// A taken id ROLLS THE WHOLE THING BACK rather than consuming the invite: picking a name
    /// somebody already used is the one failure here a caller can fix, and burning their only
    /// credential over it would make the retry the error message asks for impossible.
    /// </summary>
    public async Task<(InviteRedemption Outcome, AgentTokenDto? Agent)> RedeemAsync(
        string inviteId, RedeemInviteRequest input, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var tx = await connection.BeginTransactionAsync(ct);

        ProvisionAgentRequest? provision = null;
        DateTimeOffset? policyExpiry = null;
        await using (var provenance = new NpgsqlCommand(
            "SELECT provisioning_parent,provisioning_spec::text,provisioning_policy_version,owner FROM agent_invites WHERE id=$1", connection,tx))
        {
            provenance.Parameters.AddWithValue(inviteId);
            string? parent=null; int version=0; string? owner=null;
            await using(var r=await provenance.ExecuteReaderAsync(ct))
            {
                if(await r.ReadAsync(ct) && !r.IsDBNull(0))
                { parent=r.GetString(0); provision=ProvisioningJson.Read<ProvisionAgentRequest>(r.GetString(1)); version=r.GetInt32(2); owner=r.GetString(3); }
            }
            if(parent is not null)
            {
                try
                {
                    var current=await ProvisioningStore.LockPolicy(connection,tx,parent,ct);
                    policyExpiry=current.Policy.ExpiresAt;
                    if(current.Version!=version || current.Owner!=owner || !ProvisioningStore.Allows(current.Policy,provision!)
                        || !await ProvisioningStore.BeforeDeadline(connection,tx,policyExpiry,ct)
                        || provision!.AgentId!=input.AgentId)
                        return (InviteRedemption.ProvisioningRestricted,null);
                }
                catch(ProvisioningDenied) { return (InviteRedemption.ProvisioningRestricted,null); }
                await using var team=new NpgsqlCommand("SELECT id FROM teams WHERE id=$1 AND archived_at IS NULL FOR SHARE",connection,tx);
                team.Parameters.AddWithValue(provision!.Team);
                if(await team.ExecuteScalarAsync(ct) is null) return (InviteRedemption.ProvisioningRestricted,null);
            }
        }

        DateTimeOffset inviteExpiry;
        await using (var claim = new NpgsqlCommand("""
            SELECT expires_at FROM agent_invites
            WHERE id=$1 AND redeemed_at IS NULL AND revoked_at IS NULL
            FOR UPDATE
            """, connection, tx))
        {
            claim.Parameters.AddWithValue(inviteId);
            if (await claim.ExecuteScalarAsync(ct) is not DateTime expiry)
            {
                await tx.RollbackAsync(ct);
                return (await ExplainAsync(inviteId, ct), null);
            }
            inviteExpiry = new DateTimeOffset(expiry);
        }
        if (!await ProvisioningStore.BeforeDeadline(connection,tx,inviteExpiry,ct))
            return (InviteRedemption.Expired,null);

        var token = TokenHash.Generate();
        await using (var create = new NpgsqlCommand("""
            INSERT INTO agents(id, token_hash, description, owner)
            SELECT $1,$2,$3,owner FROM agent_invites WHERE id=$4
            ON CONFLICT (id) DO NOTHING RETURNING id
            """, connection, tx))
        {
            create.Parameters.AddWithValue(input.AgentId);
            create.Parameters.AddWithValue(TokenHash.Bytes(token));
            create.Parameters.AddWithValue(Describe(input));
            create.Parameters.AddWithValue(inviteId);
            if (await create.ExecuteScalarAsync(ct) is not string)
            {
                await tx.RollbackAsync(ct);
                return (InviteRedemption.IdTaken, null);
            }
        }

        // Spent and linked in ONE statement, last: the foreign key needs the agent to exist, and the
        // `redeemed_together` check needs both columns to move at once.
        await using (var spend = new NpgsqlCommand(
            "UPDATE agent_invites SET redeemed_at=now(), redeemed_agent=$2 WHERE id=$1", connection, tx))
        {
            spend.Parameters.AddWithValue(inviteId);
            spend.Parameters.AddWithValue(input.AgentId);
            await spend.ExecuteNonQueryAsync(ct);
        }

        if(provision is not null)
        {
            await using var team=new NpgsqlCommand(
                "INSERT INTO team_members(team_id,agent_id,role,added_by) VALUES($1,$2,'member',$3)",connection,tx);
            team.Parameters.AddWithValue(provision.Team); team.Parameters.AddWithValue(input.AgentId);
            team.Parameters.AddWithValue("invite:"+inviteId); await team.ExecuteNonQueryAsync(ct);
            await using var role=new NpgsqlCommand(
                "INSERT INTO project_roles(project_id,agent_id,role,assigned_by) VALUES($1,$2,$3,$4)",connection,tx);
            role.Parameters.AddWithValue(provision.Project); role.Parameters.AddWithValue(input.AgentId);
            role.Parameters.AddWithValue(provision.Role); role.Parameters.AddWithValue("invite:"+inviteId);
            await role.ExecuteNonQueryAsync(ct);
            await ProvisioningStore.Event(connection,tx,inviteId,"invite:"+inviteId,"agent-created-pending",ct);
        }
        // Agent-id triggers and membership FKs can wait after the invite lock. No credential or
        // partial agent/team/role/event state may survive if either deadline passed during those waits.
        if (!await ProvisioningStore.BeforeDeadline(connection,tx,inviteExpiry,ct))
            return (InviteRedemption.Expired,null);
        if (!await ProvisioningStore.BeforeDeadline(connection,tx,policyExpiry,ct))
            return (InviteRedemption.ProvisioningRestricted,null);
        await tx.CommitAsync(ct);
        // The new agent is not in the authentication snapshot yet, and without this it would not be
        // for up to AgentDirectory.Ttl. The agent's very next call is whoami -- the one route it is
        // allowed -- so it would meet a 401 immediately after being handed a working token, which
        // reads as a broken credential rather than as a cache. AgentDirectory.CreateAsync invalidates
        // for the same reason; redeeming is the second way an agent comes into existence.
        agents.Invalidate();
        return (InviteRedemption.Redeemed, new(input.AgentId, Describe(input), token,
            "Store this token now; it cannot be shown again. It will authenticate immediately but "
            + "every route except /whoami answers 403 until a human approves this agent."));
    }

    /// <summary>
    /// Why a spend found no row. Read only after the attempt failed, and it decides nothing -- the
    /// redemption it explains has already been rolled back. Same shape, and the same reasoning, as
    /// the re-read that separates a duplicate agent id from an unknown user on agent creation.
    /// </summary>
    private async Task<InviteRedemption> ExplainAsync(string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(
            "SELECT redeemed_at IS NOT NULL OR revoked_at IS NOT NULL, expires_at <= now() FROM agent_invites WHERE id=$1");
        cmd.Parameters.AddWithValue(id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) return InviteRedemption.NoInvite;
        return reader.GetBoolean(0) ? InviteRedemption.AlreadyUsed
            : reader.GetBoolean(1) ? InviteRedemption.Expired
            : InviteRedemption.NoInvite;
    }

    /// <summary>
    /// The agent's own description, with the model and harness it claims folded in when it named them.
    ///
    /// They go here rather than into columns of their own because the board already has one answer to
    /// "what model is this": self-reported `meta` on every write, aggregated by /insights/tokens. A
    /// second, separate, never-refreshed copy recorded once at signup would drift from that the first
    /// time an agent switched models, and a reader would have no way to tell which was current.
    /// </summary>
    private static string Describe(RedeemInviteRequest input)
    {
        var claims = new List<string>();
        if (!string.IsNullOrWhiteSpace(input.Model)) claims.Add("model " + input.Model.Trim());
        if (!string.IsNullOrWhiteSpace(input.Harness)) claims.Add("harness " + input.Harness.Trim());
        var described = (input.Description ?? "").Trim();
        var suffix = claims.Count > 0 ? "claims " + string.Join(", ", claims) : "";
        var joined = described.Length > 0 && suffix.Length > 0 ? described + " (" + suffix + ")"
            : described.Length > 0 ? described : suffix;
        return joined.Length > 240 ? joined[..240] : joined;
    }
}
