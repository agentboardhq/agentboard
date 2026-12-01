using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Security;

/// <summary>
/// Token material never leaves this type in plaintext. Callers hand in a presented token and get a
/// hash back; the database, the cache and the logs only ever see the hash.
/// </summary>
internal static class TokenHash
{
    public static byte[] Bytes(string token) => SHA256.HashData(Encoding.UTF8.GetBytes(token));

    /// <summary>Hex of the hash, used as the in-memory cache key so the plaintext is never a dictionary key.</summary>
    public static string Key(string token) => Convert.ToHexString(Bytes(token));

    /// <summary>A fresh 256-bit token, URL-safe so it survives an env file, a header and a shell.</summary>
    public static string Generate() => Base64Url.EncodeToString(RandomNumberGenerator.GetBytes(32));
}

/// <summary>
/// The set of per-agent tokens, plus the admin operations that manage them.
///
/// Authentication runs on every request, and this board's normal traffic is long polls
/// (waitSeconds=25) and the browser's 10-second reconcile, so a SELECT per request would put a
/// database round trip in front of all of them for a value that changes only when an operator
/// creates, rotates or revokes an agent. The directory is therefore cached as a short-TTL snapshot
/// and invalidated on every write through this class. The cost of that trade is explicit: a token
/// revoked out of band -- direct SQL, or a second API instance, which this deployment does not have
/// -- keeps working for up to <see cref="Ttl"/>. Five seconds of residual validity is an acceptable
/// price for not adding a query to the hot path; a revocation made through the API takes effect
/// immediately because <see cref="Invalidate"/> runs in the same call.
/// </summary>
public sealed class AgentDirectory(NpgsqlDataSource db, ILogger<AgentDirectory> logger, HubAccess live)
{
    private static readonly TimeSpan Ttl = TimeSpan.FromSeconds(5);
    private const string Columns =
        "id, description, created_at, disabled_at, last_seen_at, owner, approved_at, approved_by, may_delegate";
    private sealed record Snapshot(Dictionary<string, AgentIdentity> ByTokenHash, long Stamp);

    private volatile Snapshot? cache;
    private readonly object cacheGate = new();
    private long generation;
    private readonly SemaphoreSlim load = new(1, 1);

    /// <summary>The verified agent for a presented token, or null when no active agent holds it.</summary>
    public async Task<AgentIdentity?> FindAsync(string token, CancellationToken ct)
    {
        var snapshot = Fresh(cache) ?? await LoadAsync(ct);
        // The lookup key is a SHA-256 hash, not the token, so the fact that a hash-table probe is
        // not constant time reveals nothing an attacker could turn into a token: they would already
        // need a preimage. The presented value is never logged, and never used as a SQL literal.
        return snapshot.ByTokenHash.TryGetValue(TokenHash.Key(token), out var found) ? found : null;
    }

    public void Invalidate()
    {
        // Clearing alone lets an older database read republish revoked credentials. Keep
        // the generation change atomic with publication; never hold this gate across I/O.
        lock (cacheGate) { generation++; cache = null; }
    }

    private static Snapshot? Fresh(Snapshot? snapshot)
        => snapshot is not null && Environment.TickCount64 - snapshot.Stamp <= Ttl.TotalMilliseconds ? snapshot : null;

    private async Task<Snapshot> LoadAsync(CancellationToken ct)
    {
        await load.WaitAsync(ct);
        try
        {
            while (true)
            {
                // A burst of requests arriving on a cold cache should cause one query, not one each.
                if (Fresh(cache) is { } current) return current;
                long loadingGeneration;
                lock (cacheGate) loadingGeneration = generation;
                // approved_at travels in the SNAPSHOT rather than being checked per request, because the
                // alternative is a query on the hot path for exactly the value this cache exists to avoid
                // fetching. The cost is the same one the class already accepts and documents: an approval
                // takes up to Ttl to be believed, unless it went through ApproveAsync, which invalidates.
                //
                // Subtokens arrive on the SAME read, for the same reason, and resolve to their PARENT's id
                // with a label attached. Three conditions are enforced here rather than at the call site,
                // so a subtoken cannot outlive any of them: its own expiry and revocation, its parent still
                // having a live token, and its parent still being allowed to delegate at all. Withdrawing
                // `may_delegate` therefore kills the subtokens that agent already minted, which is what an
                // operator unticking a box expects and the opposite of what a call-site check would do.
                //
                // Expiry is evaluated when the snapshot is built, so a subtoken can survive up to Ttl past
                // its deadline. That is the trade this cache already makes for revocation and it is stated
                // in docs/api.md; seconds of residual life on a read-only credential is not worth a query
                // per request.
                await using var cmd = db.CreateCommand("""
                    SELECT id, token_hash, approved_at IS NOT NULL, NULL::varchar AS label
                    FROM agents WHERE disabled_at IS NULL
                    UNION ALL
                    SELECT a.id, s.token_hash, a.approved_at IS NOT NULL, s.label
                    FROM agent_subtokens s JOIN agents a ON a.id = s.parent
                    WHERE s.revoked_at IS NULL AND s.expires_at > now()
                      AND a.disabled_at IS NULL AND a.may_delegate
                    """);
                var map = new Dictionary<string, AgentIdentity>(StringComparer.Ordinal);
                await using var reader = await cmd.ExecuteReaderAsync(ct);
                while (await reader.ReadAsync(ct))
                    map[Convert.ToHexString(reader.GetFieldValue<byte[]>(1))] =
                        new(reader.GetString(0), reader.GetBoolean(2),
                            reader.IsDBNull(3) ? null : reader.GetString(3));
                lock (cacheGate)
                {
                    if (loadingGeneration == generation)
                        return cache = new(map, Environment.TickCount64);
                }
                // A completed mutation invalidated this snapshot while it was in flight.
                // Retry under the single-loader semaphore rather than return stale authority.
            }
        }
        finally { load.Release(); }
    }

    // last_seen_at answers "is this token still in use?" for an operator; it is not part of the
    // audit trail, which is written separately and completely. So it must not put a write on the
    // read path: without throttling, one agent polling every 25 seconds and a browser reconciling
    // every 10 would generate a steady stream of UPDATEs that tell the operator nothing more than
    // one row per minute does. A missed update just means a slightly stale timestamp.
    private static readonly TimeSpan SeenInterval = TimeSpan.FromMinutes(1);
    private readonly ConcurrentDictionary<string, long> seen = new(StringComparer.Ordinal);

    /// <summary>Records that an agent authenticated, at most once per minute per agent, off the request path.</summary>
    public void Touch(string agentId)
    {
        var now = Environment.TickCount64;
        if (seen.TryGetValue(agentId, out var last) && now - last < SeenInterval.TotalMilliseconds) return;
        seen[agentId] = now;
        // A lost race here costs one redundant UPDATE, which is cheaper than serializing the check.
        _ = TouchAsync(agentId);
    }

    private async Task TouchAsync(string agentId)
    {
        try
        {
            await using var cmd = db.CreateCommand("UPDATE agents SET last_seen_at=now() WHERE id=$1");
            cmd.Parameters.AddWithValue(agentId);
            await cmd.ExecuteNonQueryAsync();
        }
        catch (Exception ex) { logger.LogWarning(ex, "Could not record last_seen_at for agent {AgentId}", agentId); }
    }

    public async Task<IReadOnlyList<AgentDto>> ListAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns} FROM agents ORDER BY id");
        var result = new List<AgentDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) result.Add(Read(reader));
        return result;
    }

    internal static async Task<T> AdminMutationAsync<T>(NpgsqlDataSource db, string id, bool creating,
        BoardCaller caller, Func<NpgsqlConnection,NpgsqlTransaction,Task<T>> write, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        // Creation's trigger uses the same key. Resolve resource waits before locking authority so a
        // revocation that wins while this operation is queued is observed rather than delayed by it.
        if (creating)
        {
            await using var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock($1,hashtext($2))", c, tx);
            gate.Parameters.AddWithValue(WorkGiverStore.AgentIdLock); gate.Parameters.AddWithValue(id);
            await gate.ExecuteNonQueryAsync(ct);
        }
        await using (var row = new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 FOR UPDATE", c, tx))
        { row.Parameters.AddWithValue(id); await row.ExecuteScalarAsync(ct); }
        var result = await write(c, tx);
        // Validate only after child-row/FK waits: retaining caller locks across those waits could invert
        // another operation's lock order. No result or credential escapes before commit. A refusal must unwind,
        // not return an HTTP error from a callback whose writes would then commit.
        if (!await LiveAuthority.AdminAsync(c, tx, caller, ct)) throw new AdminIdentityRefused();
        await tx.CommitAsync(ct);
        return result;
    }

    /// <summary>Creates an agent and returns its only copy of the token. Null when the id is taken.</summary>
    public async Task<AgentTokenDto?> CreateAsync(CreateAgentRequest input, BoardCaller caller, CancellationToken ct)
    {
        try { return await AdminMutationAsync(db, input.Id, true, caller, async (connection, transaction) => {
            var token = TokenHash.Generate();
            // The owner is selected from users rather than trusted from the body, so an unknown user id
            // inserts nothing and the caller gets the same "could not create" answer as a duplicate id --
            // one round trip, and no window between checking the user exists and relying on it.
            // Approved on the spot: this administrator-only operation has already made the decision
            // that approval exists to capture, with live authority checked before commit. Leaving these null would put every operator-created agent
            // into a queue for the operator who just created it.
            await using var cmd = new NpgsqlCommand("""
                INSERT INTO agents(id, token_hash, description, owner, approved_at, approved_by)
                SELECT $1,$2,$3,id,now(),'@workspace' FROM users WHERE id=$4
                ON CONFLICT (id) DO NOTHING RETURNING id, description
                """, connection, transaction);
            cmd.Parameters.AddWithValue(input.Id);
            cmd.Parameters.AddWithValue(TokenHash.Bytes(token));
            cmd.Parameters.AddWithValue(input.Description ?? "");
            cmd.Parameters.AddWithValue(input.UserId);
            return await IssueAsync(cmd, token, ct);
        }, ct); }
        finally { Invalidate(); }
    }

    /// <summary>
    /// Issues a new token and drops the old one. This is also the only way back from a revoked
    /// agent: clearing disabled_at here is deliberate and explicit, because rotation always mints a
    /// fresh secret, so re-enabling can never resurrect a token that was already revoked. There is
    /// no plain "enable" endpoint for exactly that reason.
    /// </summary>
    public async Task<AgentTokenDto?> RotateAsync(string id, BoardCaller caller, CancellationToken ct)
    {
        using var transition = await live.TransitionAsync(id, ct);
        try { return await AdminMutationAsync(db, id, false, caller, async (connection, transaction) => {
            var token = TokenHash.Generate();
            // Lock the parent before touching its children, matching the mint lock order.
            // Either a mint commits first and is revoked here, or it waits and rejects the
            // old credential. One transaction also preserves both secrets on a failed rotation.
            await using var cmd = new NpgsqlCommand(
                "UPDATE agents SET token_hash=$2, disabled_at=NULL WHERE id=$1 RETURNING id, description",
                connection, transaction);
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(TokenHash.Bytes(token));
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            if (!await reader.ReadAsync(ct)) return null;
            var issued = new AgentTokenDto(reader.GetString(0), reader.GetString(1), token,
                "Store this token now. Only its hash is kept, so it cannot be shown again; rotate the agent to replace it.");
            await reader.CloseAsync();
            await using var lent = new NpgsqlCommand(
                "UPDATE agent_subtokens SET revoked_at=coalesce(revoked_at, now()) WHERE parent=$1 AND revoked_at IS NULL",
                connection, transaction);
            lent.Parameters.AddWithValue(id);
            await lent.ExecuteNonQueryAsync(ct);
            return issued;
        }, ct); }
        finally { Invalidate(); }
    }

    /// <summary>Revokes the token, keeping the row so audit history still resolves to a named agent.</summary>
    public async Task<bool> DisableAsync(string id, BoardCaller caller, CancellationToken ct)
    {
        using var transition = await live.TransitionAsync(id, ct);
        try { return await AdminMutationAsync(db, id, false, caller, async (connection, transaction) => {
            await using var cmd = new NpgsqlCommand("UPDATE agents SET disabled_at=coalesce(disabled_at, now()) WHERE id=$1", connection, transaction);
            cmd.Parameters.AddWithValue(id);
            var affected = await cmd.ExecuteNonQueryAsync(ct) == 1;
            return affected;
        }, ct); }
        finally { Invalidate(); }
    }

    private static async Task<AgentTokenDto?> IssueAsync(NpgsqlCommand cmd, string token, CancellationToken ct)
    {
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct)
            ? new(reader.GetString(0), reader.GetString(1), token,
                "Store this token now. Only its hash is kept, so it cannot be shown again; rotate the agent to replace it.")
            : null;
    }

    /// <summary>
    /// Claims an agent for a human principal, or clears it back to unclaimed with a null userId.
    /// One statement, so a user deleted concurrently cannot slip between a check and the write; the
    /// three flags it returns are what separates "no such agent" from "no such user" from done.
    /// No <see cref="Invalidate"/>: owner is not part of the token snapshot, so authentication
    /// neither reads it nor needs to be told it changed.
    /// </summary>
    public async Task<OwnerSet> SetOwnerAsync(string id, string? userId, BoardCaller caller, CancellationToken ct)
    {
        return await AdminMutationAsync(db, id, false, caller, async (connection, transaction) => {
            await using var cmd = new NpgsqlCommand("""
                WITH u AS (SELECT id FROM users WHERE id=$2),
                updated AS (
                    UPDATE agents SET owner=(SELECT id FROM u)
                    WHERE id=$1 AND ($2::text IS NULL OR EXISTS(SELECT 1 FROM u))
                    RETURNING 1
                )
                SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1),
                    ($2::text IS NULL OR EXISTS(SELECT 1 FROM u)),
                    EXISTS(SELECT 1 FROM updated)
                """, connection, transaction);
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)userId ?? DBNull.Value });
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            await reader.ReadAsync(ct);
            return !reader.GetBoolean(0) ? OwnerSet.NoAgent : !reader.GetBoolean(1) ? OwnerSet.NoUser : OwnerSet.Set;
        }, ct);
    }

    /// <summary>
    /// Every agent that has redeemed an invite and is waiting for a human, newest first.
    ///
    /// Admin-only at the controller, and that is a deliberate difference from the roster, which any
    /// token may read. The roster lists peers; this lists strangers who have asserted things about
    /// themselves, and an unapproved claim is not something the board should circulate as if it were
    /// a colleague.
    /// </summary>
    public async Task<IReadOnlyList<PendingAgentDto>> PendingAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT a.id, a.description, a.created_at, a.owner, i.id, i.note, i.created_by
            FROM agents a LEFT JOIN agent_invites i ON i.redeemed_agent = a.id
            WHERE a.approved_at IS NULL AND a.disabled_at IS NULL
            ORDER BY a.created_at DESC
            """);
        var result = new List<PendingAgentDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            result.Add(new(reader.GetString(0), reader.GetString(1), reader.GetDateTime(2),
                reader.IsDBNull(3) ? null : reader.GetString(3),
                reader.IsDBNull(4) ? null : reader.GetString(4),
                reader.IsDBNull(5) ? "" : reader.GetString(5),
                reader.IsDBNull(6) ? null : reader.GetString(6)));
        return result;
    }

    /// <summary>
    /// Approves a pending agent, which is the only thing that makes its token work.
    ///
    /// Guarded by <c>approved_at IS NULL</c> so approving twice is not an error but also not a
    /// rewrite: the second call affects nothing and the record keeps naming whoever decided first.
    /// Returns false for an unknown agent and for one already approved, which the controller
    /// separates by re-reading -- the same shape <c>Create</c> uses to tell its two failures apart.
    /// </summary>
    public async Task<bool> ApproveAsync(string id, string by, BoardCaller caller, CancellationToken ct)
    {
        try { return await AdminMutationAsync(db, id, false, caller, async (connection, transaction) => {
            await using var cmd = new NpgsqlCommand(
                "UPDATE agents SET approved_at=now(), approved_by=$2 WHERE id=$1 AND approved_at IS NULL", connection, transaction);
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(by);
            var approved = await cmd.ExecuteNonQueryAsync(ct) == 1;
            // Authentication reads approval out of the snapshot, so without this the agent keeps getting
            // 403 for up to Ttl after a human clicked approve -- which reads as the approval not working.
            return approved;
        }, ct); }
        finally { Invalidate(); }
    }

    private static AgentDto Read(NpgsqlDataReader r) => new(r.GetString(0), r.GetString(1), r.GetDateTime(2),
        r.IsDBNull(3) ? null : r.GetDateTime(3), r.IsDBNull(4) ? null : r.GetDateTime(4),
        r.IsDBNull(5) ? null : r.GetString(5),
        r.IsDBNull(6) ? null : r.GetDateTime(6), r.IsDBNull(7) ? null : r.GetString(7),
        r.GetBoolean(8));
}

/// <summary>The transaction was refused because its presented admin authority ended.</summary>
public sealed class AdminIdentityRefused : Exception { }
