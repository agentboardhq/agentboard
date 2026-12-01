using AgentBoard.Api.Projects;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Security;

public sealed class ProvisioningStore(NpgsqlDataSource db)
{
    public async Task<object> PolicyAsync(string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT p.policy::text,p.version,a.disabled_at IS NULL AND a.approved_at IS NOT NULL
            FROM agent_provisioning_policies p JOIN agents a ON a.id=p.agent_id WHERE p.agent_id=$1
            """);
        cmd.Parameters.AddWithValue(id);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if(!await r.ReadAsync(ct)) return new {policy=new ProvisioningPolicy(),version=0,effectiveMayCreateAgents=false};
        var policy=ProvisioningJson.Read<ProvisioningPolicy>(r.GetString(0));
        return new {policy,version=r.GetInt32(1),effectiveMayCreateAgents=r.GetBoolean(2) && policy.MayCreateAgents
            && (policy.ExpiresAt is null || policy.ExpiresAt>DateTimeOffset.UtcNow)};
    }

    public async Task SetAsync(string id, PolicyChange change, string actor, BoardCaller caller, CancellationToken ct)
    {
        var p = change.Policy;
        if (p.Projects.Any(x => string.IsNullOrWhiteSpace(x)) || p.Teams.Any(x => string.IsNullOrWhiteSpace(x))
            || p.Roles.Any(x => !ProjectRoles.All.Any(r => r.Role == x))
            || p.Modes.Any(x => x is not ("invite" or "direct"))
            || (p.MayCreateAgents && (p.Projects.Length == 0 || p.Teams.Length == 0 || p.Roles.Length == 0 || p.Modes.Length == 0))
            || (p.MayCreateAgents && p.ExpiresAt is {} expiry && expiry <= DateTimeOffset.UtcNow))
            throw new ProvisioningDenied(400, "Choose existing projects/teams, supported roles/modes and a future policy expiry.");
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        // The agent lock serialises first policy creation as well as later replacement.
        await using (var a = new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 FOR UPDATE", c, tx))
        {
            a.Parameters.AddWithValue(id);
            if (await a.ExecuteScalarAsync(ct) is null) throw new ProvisioningDenied(404, "No such agent.");
        }
        await using (var refs = new NpgsqlCommand("""
            SELECT (SELECT count(*) FROM projects WHERE id=ANY($1)),
                   (SELECT count(*) FROM teams WHERE id=ANY($2) AND archived_at IS NULL)
            """, c, tx))
        {
            refs.Parameters.AddWithValue(p.Projects.Distinct().ToArray());
            refs.Parameters.AddWithValue(p.Teams.Distinct().ToArray());
            await using var r = await refs.ExecuteReaderAsync(ct);
            await r.ReadAsync(ct);
            if (p.MayCreateAgents && (r.GetInt64(0) != p.Projects.Distinct().Count() || r.GetInt64(1) != p.Teams.Distinct().Count()))
                throw new ProvisioningDenied(400, "Unknown project or unavailable team.");
        }
        await using (var cmd = new NpgsqlCommand())
        {
            cmd.Connection=c; cmd.Transaction=tx;
            cmd.CommandText = change.ExpectedVersion == 0 ? """
                INSERT INTO agent_provisioning_policies(agent_id,policy) VALUES($1,$2)
                ON CONFLICT DO NOTHING RETURNING version
                """ : """
                UPDATE agent_provisioning_policies SET policy=$2,version=version+1,updated_at=now()
                WHERE agent_id=$1 AND version=$3 RETURNING version
                """;
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(NpgsqlDbType.Jsonb, ProvisioningJson.Write(p));
            if (change.ExpectedVersion != 0) cmd.Parameters.AddWithValue(change.ExpectedVersion);
            if (await cmd.ExecuteScalarAsync(ct) is null) throw new ProvisioningDenied(409, "Policy changed; reload before saving.");
        }
        // Policy replacement invalidates every outstanding invite, even if the replacement widens grants.
        await using (var revoke = new NpgsqlCommand("""
            UPDATE agent_invites SET revoked_at=now()
            WHERE provisioning_parent=$1 AND redeemed_at IS NULL AND revoked_at IS NULL
            """, c, tx))
        {
            revoke.Parameters.AddWithValue(id); await revoke.ExecuteNonQueryAsync(ct);
        }
        await Event(c, tx, id, actor, "policy-replaced", ct);
        // A policy is what lets an agent mint agents of its own, so granting one is the widest thing an
        // administrator does here. Authority is read last, after the agent lock and every invite row the
        // revoke above waited on, so a disable or logout that committed during those waits refuses it (#548).
        if (!await LiveAuthority.AdminAsync(c, tx, caller, ct)) throw new AdminIdentityRefused();
        await tx.CommitAsync(ct);
    }

    // Preserve the deadline contract for callers such as team plans. Mint/redeem also enforce it
    // with the database clock after waits, since this initial application-clock check is not sufficient.
    internal static bool Allows(ProvisioningPolicy p, ProvisionAgentRequest s)
        => p.MayCreateAgents && (p.ExpiresAt is null || p.ExpiresAt > DateTimeOffset.UtcNow)
           && p.Projects.Contains(s.Project) && p.Teams.Contains(s.Team) && p.Roles.Contains(s.Role)
           && p.Modes.Contains(s.Mode) && s.ExpiresInMinutes <= p.MaxInviteMinutes;

    // Expiry is a wall-clock boundary, not transaction-start time. Read it after waits in its own
    // statement: even clock_timestamp() inside a locking SELECT may be evaluated before that lock waits.
    internal static async Task<bool> BeforeDeadline(NpgsqlConnection c, NpgsqlTransaction tx,
        DateTimeOffset? deadline, CancellationToken ct)
    {
        if (deadline is null) return true;
        await using var cmd = new NpgsqlCommand("SELECT $1 > clock_timestamp()", c, tx);
        cmd.Parameters.AddWithValue(deadline.Value.UtcDateTime);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    // Used at mint AND redeem, under the policy row lock. No cached whoami flag authorises a write.
    internal static async Task<(ProvisioningPolicy Policy, int Version, string Owner)> LockPolicy(
        NpgsqlConnection c, NpgsqlTransaction tx, string actor, CancellationToken ct)
    {
        await using (var parent = new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 FOR SHARE",c,tx))
        {
            parent.Parameters.AddWithValue(actor);
            await parent.ExecuteScalarAsync(ct);
        }
        await using var cmd = new NpgsqlCommand("""
            SELECT p.policy::text,p.version,a.owner
            FROM agent_provisioning_policies p JOIN agents a ON a.id=p.agent_id
            WHERE p.agent_id=$1 AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL
            FOR UPDATE OF p FOR SHARE OF a
            """, c, tx);
        cmd.Parameters.AddWithValue(actor);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        if (!await r.ReadAsync(ct)) throw new ProvisioningDenied(403, "Agent creation is not allowed.");
        return (ProvisioningJson.Read<ProvisioningPolicy>(r.GetString(0)), r.GetInt32(1), r.GetString(2));
    }

    public async Task<object> MintAsync(string actor, ProvisionAgentRequest s, CancellationToken ct)
    {
        if (s.RequestId == Guid.Empty) throw new ProvisioningDenied(400, "A non-empty requestId is required.");
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        var (p, version, owner) = await LockPolicy(c, tx, actor, ct);
        if (!Allows(p,s) || !await BeforeDeadline(c,tx,p.ExpiresAt,ct)) throw new ProvisioningDenied(403, "Request exceeds the current provisioning allowance.");
        var spec = ProvisioningJson.Write(s);
        await using (var prior = new NpgsqlCommand("""
            SELECT id,provisioning_spec::text,redeemed_agent FROM agent_invites
            WHERE provisioning_parent=$1 AND provisioning_request=$2
            """, c, tx))
        {
            prior.Parameters.AddWithValue(actor); prior.Parameters.AddWithValue(s.RequestId);
            await using var r = await prior.ExecuteReaderAsync(ct);
            if (await r.ReadAsync(ct))
            {
                var old = ProvisioningJson.Write(ProvisioningJson.Read<ProvisionAgentRequest>(r.GetString(1)));
                if (old != spec) throw new ProvisioningDenied(409, "requestId already names a different request.");
                return new { id=r.GetString(0), agentId=r.IsDBNull(2)?null:r.GetString(2), replay=true,
                    notice="No secret is replayed. Read status; if delivery was lost, have the operator revoke/replace the credential." };
            }
        }
        await using (var count = new NpgsqlCommand("SELECT count(*) FROM agent_invites WHERE provisioning_parent=$1",c,tx))
        {
            count.Parameters.AddWithValue(actor);
            if ((long)(await count.ExecuteScalarAsync(ct))! >= p.MaxAgents)
                throw new ProvisioningDenied(409,"Lifetime recruitment quota reached; operator must raise it explicitly.");
        }
        await using (var refs = new NpgsqlCommand("""
            SELECT EXISTS(SELECT 1 FROM projects WHERE id=$1),
                EXISTS(SELECT 1 FROM teams WHERE id=$2 AND archived_at IS NULL),
                EXISTS(SELECT 1 FROM agents WHERE id=$3)
            """,c,tx))
        {
            refs.Parameters.AddWithValue(s.Project); refs.Parameters.AddWithValue(s.Team); refs.Parameters.AddWithValue(s.AgentId);
            await using var r=await refs.ExecuteReaderAsync(ct); await r.ReadAsync(ct);
            if (!r.GetBoolean(0)||!r.GetBoolean(1)) throw new ProvisioningDenied(409,"Project or team is unavailable.");
            if (r.GetBoolean(2)) throw new ProvisioningDenied(409,"Agent already exists; select it for reuse instead.");
        }
        var token=TokenHash.Generate(); var id="inv-"+Guid.NewGuid().ToString("n")[..10];
        await using(var cmd=new NpgsqlCommand("""
            INSERT INTO agent_invites(id,token_hash,owner,note,created_by,expires_at,
                provisioning_parent,provisioning_request,provisioning_spec,provisioning_policy_version)
            VALUES($1,$2,$3,$4,$5,now()+make_interval(mins=>$6),$5,$7,$8,$9)
            """,c,tx))
        {
            cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(TokenHash.Bytes(token));
            cmd.Parameters.AddWithValue(owner); cmd.Parameters.AddWithValue(s.Purpose); cmd.Parameters.AddWithValue(actor);
            cmd.Parameters.AddWithValue(s.ExpiresInMinutes); cmd.Parameters.AddWithValue(s.RequestId);
            cmd.Parameters.AddWithValue(NpgsqlDbType.Jsonb,spec); cmd.Parameters.AddWithValue(version);
            await cmd.ExecuteNonQueryAsync(ct);
        }
        await Event(c,tx,id,actor,"invite-created",ct);
        // Owner FK and event writes can wait after the first policy check. Reject before returning the
        // new secret; disposal rolls back the invite and its event together. Replays minted nothing.
        if (!await BeforeDeadline(c,tx,p.ExpiresAt,ct))
            throw new ProvisioningDenied(403,"The provisioning policy expired while this request was waiting.");
        await tx.CommitAsync(ct);
        return new ProvisionedInvite(id,token,s.AgentId,s.Mode);
    }

    /// <summary>Revokes an outstanding recruit invite: the recruiting agent's own, or any for an administrator.
    /// Exactly one of <paramref name="actor"/> (owner scope) and <paramref name="admin"/> (any invite, on the
    /// authority that caller holds at commit) is given.</summary>
    public async Task RevokeAsync(string id,string? actor,BoardCaller? admin,CancellationToken ct,string? auditActor=null)
    {
        if((actor is null)==(admin is null)) throw new ArgumentException("Pass an owner or an administrator, not both or neither.");
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        await using var cmd=new NpgsqlCommand("""
            UPDATE agent_invites SET revoked_at=coalesce(revoked_at,now())
            WHERE id=$1 AND provisioning_parent IS NOT NULL AND redeemed_at IS NULL
              AND ($2::text IS NULL OR provisioning_parent=$2) RETURNING id
            """,c,tx);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.Add(new(){NpgsqlDbType=NpgsqlDbType.Text,Value=(object?)actor??DBNull.Value});
        if(await cmd.ExecuteScalarAsync(ct) is null) throw new ProvisioningDenied(404,"No outstanding recruit invite owned by this caller.");
        await Event(c,tx,id,auditActor??actor??"@workspace","invite-revoked",ct);
        // The owner scope needs nothing more: the recruiting agent revokes its own. The unscoped branch is an
        // administrator's override, and is held to the authority that caller has when it commits (#548).
        if(admin is not null && !await LiveAuthority.AdminAsync(c,tx,admin,ct)) throw new AdminIdentityRefused();
        await tx.CommitAsync(ct);
    }

    public sealed record ProvisionedInvite(string Id,string Token,string AgentId,string Mode);

    internal static async Task Event(NpgsqlConnection c,NpgsqlTransaction tx,string subject,string actor,string action,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("INSERT INTO agent_provisioning_events(subject,actor,event) VALUES($1,$2,$3)",c,tx);
        cmd.Parameters.AddWithValue(subject); cmd.Parameters.AddWithValue(actor); cmd.Parameters.AddWithValue(action);
        await cmd.ExecuteNonQueryAsync(ct);
    }

    public async Task<object> HistoryAsync(string? actor,CancellationToken ct)
    {
        await using var cmd=db.CreateCommand("""
            SELECT i.id,i.provisioning_spec::text,i.provisioning_parent,i.redeemed_agent,
              CASE WHEN a.disabled_at IS NOT NULL THEN 'retired'
                   WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                   WHEN a.approved_at IS NOT NULL THEN 'approved'
                   WHEN i.redeemed_at IS NOT NULL THEN 'pending-approval'
                   WHEN i.expires_at<=now() THEN 'expired' ELSE 'invited' END,
              i.created_at,a.last_seen_at
            FROM agent_invites i LEFT JOIN agents a ON a.id=i.redeemed_agent
            WHERE i.provisioning_parent IS NOT NULL AND ($1::text IS NULL OR i.provisioning_parent=$1)
            ORDER BY i.created_at DESC LIMIT 500
            """);
        cmd.Parameters.Add(new(){NpgsqlDbType=NpgsqlDbType.Text,Value=(object?)actor??DBNull.Value});
        var rows=new List<object>();
        await using var r=await cmd.ExecuteReaderAsync(ct);
        while(await r.ReadAsync(ct)) rows.Add(new {id=r.GetString(0),request=ProvisioningJson.Read<ProvisionAgentRequest>(r.GetString(1)),
            createdBy=r.GetString(2),agentId=r.IsDBNull(3)?null:r.GetString(3),state=r.GetString(4),
            createdAt=r.GetDateTime(5),lastSeenAt=r.IsDBNull(6)?(DateTime?)null:r.GetDateTime(6),
            runtimeState="unverified"});
        return rows;
    }
}
