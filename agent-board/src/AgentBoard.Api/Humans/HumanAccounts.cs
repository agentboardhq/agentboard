using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Identity;
using Microsoft.Extensions.Options;
using Npgsql;
using AgentBoard.Api.Security;
namespace AgentBoard.Api.Humans;

public sealed record HumanAccount(Guid Id, string UserId, string Name, string? Email, bool IsAdmin, bool Enabled, bool IsLocal);
public sealed record HumanSession(string Token, DateTime ExpiresAt, HumanAccount User);

/// <summary>An account change the caller may not make, with the status and reason it should see (#492).</summary>
public sealed class AccountRefusedException(int status, string reason) : Exception(reason)
{
    public int Status { get; } = status;
}
public sealed class HumanAccounts(NpgsqlDataSource db)
{
    public const string LocalId = "00000000-0000-0000-0000-000000000001";
    private readonly PasswordHasher<string> hasher = new(Options.Create(new PasswordHasherOptions { IterationCount = 210000 }));
    private readonly string dummyHash = new PasswordHasher<string>(Options.Create(new PasswordHasherOptions { IterationCount = 210000 })).HashPassword("missing", Convert.ToHexString(RandomNumberGenerator.GetBytes(32)));
    private static string Hash(string value) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    private const string Columns = "id,user_id,name,email,is_admin,enabled,is_local";
    private static HumanAccount Read(NpgsqlDataReader r) => new(r.GetGuid(0), r.GetString(1), r.GetString(2), r.IsDBNull(3) ? null : r.GetString(3), r.GetBoolean(4), r.GetBoolean(5), r.GetBoolean(6));
    public async Task<IReadOnlyList<HumanAccount>> List(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT " + Columns + " FROM human_accounts ORDER BY created_at");
        await using var reader = await cmd.ExecuteReaderAsync(ct); var rows = new List<HumanAccount>();
        while (await reader.ReadAsync(ct)) rows.Add(Read(reader)); return rows;
    }
    /// <summary>
    /// Creates a named account. Null when the email is taken.
    ///
    /// <para>BOOTSTRAP (#492). The workspace token may create exactly one account, and only an admin: the
    /// board's first named admin. That creation writes the durable board_bootstrap row in the same
    /// transaction, and from then on the workspace token creates nothing -- it could otherwise make itself a
    /// named admin and sign in as one, a human principal minted by anything holding that token. The row is
    /// never removed, so disabling every named admin later does not hand the power back. The exclusive
    /// lock taken here is the one every work-giver change takes shared, so the switch to administered mode
    /// and the suspension of operator allows cannot interleave with a policy edit made under the old mode.</para>
    /// </summary>
    public async Task<HumanAccount?> Create(string name, string email, string password, bool admin, BoardCaller caller, CancellationToken ct)
    {
        var id = Guid.NewGuid(); var user = "human-" + id.ToString("n"); var hash = hasher.HashPassword(user, password);
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        bool bootstrapped;
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock($1)", c, tx))
        {
            gate.Parameters.AddWithValue(WorkGiverStore.BootstrapLock);
            await gate.ExecuteNonQueryAsync(ct);
        }
        await using (var state = new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM board_bootstrap)", c, tx))
            bootstrapped = (bool)(await state.ExecuteScalarAsync(ct))!;
        if (caller.LocalAdminToken)
        {
            if (bootstrapped)
                throw new AccountRefusedException(403, "This board has a named admin, so accounts are created from a "
                    + "named admin's signed-in session. The workspace token cannot create accounts any more: an account it "
                    + "made is one it could sign in as.");
            if (!admin)
                throw new AccountRefusedException(403, "The workspace token may create one account only: the board's "
                    + "first named admin. Create that (isAdmin true), sign in as it, and create everyone else from there.");
        }
        else if (await LiveAccountAsync(c, tx, caller, ct) is not { Admin: true })
            throw new AccountRefusedException(403, "Your account is no longer an enabled admin, so it cannot create accounts.");
        try
        {
            await using (var cmd = new NpgsqlCommand("INSERT INTO users(id,display_name) VALUES($1,$2)", c, tx))
            {
                cmd.Parameters.AddWithValue(user); cmd.Parameters.AddWithValue(name.Trim()); await cmd.ExecuteNonQueryAsync(ct);
            }
            await using (var cmd = new NpgsqlCommand("INSERT INTO human_accounts(id,user_id,name,email,password_hash,is_admin) VALUES($1,$2,$3,$4,$5,$6)", c, tx))
            {
                foreach (var v in new object[] { id, user, name.Trim(), email.Trim().ToLowerInvariant(), hash, admin }) cmd.Parameters.AddWithValue(v);
                await cmd.ExecuteNonQueryAsync(ct);
            }
            // A new account gets its own inbox identity. Existing PM identities are never guessed from names.
            await using (var cmd = new NpgsqlCommand("INSERT INTO pm_humans(id,name,token_hash) VALUES($1,$2,$3)", c, tx))
            {
                cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(name.Trim()); cmd.Parameters.AddWithValue(Hash(Convert.ToHexString(RandomNumberGenerator.GetBytes(32)))); await cmd.ExecuteNonQueryAsync(ct);
            }
            await using (var link = new NpgsqlCommand("UPDATE human_accounts SET pm_identity_id=id WHERE id=$1", c, tx))
            { link.Parameters.AddWithValue(id); await link.ExecuteNonQueryAsync(ct); }
            if (admin && !bootstrapped) await BootstrapAsync(c, tx, id, caller.Principal ?? "unknown", ct);
            // Account/session locks prevent revocation, but inbox and uniqueness waits can outlast
            // the session. Bootstrap has no human session and keeps its stricter gate above.
            if (!caller.LocalAdminToken && await LiveAccountAsync(c, tx, caller, ct) is not { Admin: true })
                throw new AccountRefusedException(403, "Your administrator session expired before account creation finished.");
            await tx.CommitAsync(ct); return new(id, user, name.Trim(), email.Trim().ToLowerInvariant(), admin, true, false);
        }
        catch (PostgresException e) when (e.SqlState == PostgresErrorCodes.UniqueViolation) { await tx.RollbackAsync(ct); return null; }
    }
    public async Task<HumanSession?> Login(string email, string password, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        HumanAccount account; string hash; bool locked;
        await using (var cmd = new NpgsqlCommand("SELECT " + Columns + ",password_hash,locked_until>now() FROM human_accounts WHERE email=$1 FOR UPDATE", c, tx))
        {
            cmd.Parameters.AddWithValue(email.Trim().ToLowerInvariant()); await using var r = await cmd.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) { hasher.VerifyHashedPassword("missing", dummyHash, password); return null; }
            account = Read(r); hash = r.GetString(7); locked = !r.IsDBNull(8) && r.GetBoolean(8);
        }
        if (!account.Enabled || locked) { hasher.VerifyHashedPassword("missing", dummyHash, password); return null; }
        var verified = hasher.VerifyHashedPassword(account.UserId, hash, password);
        if (verified == PasswordVerificationResult.Failed)
        {
            await using var bad = new NpgsqlCommand("UPDATE human_accounts SET failed_attempts=CASE WHEN locked_until<=now() THEN 1 ELSE failed_attempts+1 END, locked_until=CASE WHEN failed_attempts>=4 AND (locked_until IS NULL OR locked_until>now()) THEN now()+interval '15 minutes' ELSE NULL END WHERE id=$1", c, tx);
            bad.Parameters.AddWithValue(account.Id); await bad.ExecuteNonQueryAsync(ct); await tx.CommitAsync(ct); return null;
        }
        await using (var reset = new NpgsqlCommand("UPDATE human_accounts SET failed_attempts=0,locked_until=NULL,password_hash=$2 WHERE id=$1", c, tx))
        {
            reset.Parameters.AddWithValue(account.Id); reset.Parameters.AddWithValue(verified == PasswordVerificationResult.SuccessRehashNeeded ? hasher.HashPassword(account.UserId, password) : hash); await reset.ExecuteNonQueryAsync(ct);
        }
        var token = "human-session-" + Convert.ToHexString(RandomNumberGenerator.GetBytes(32)); var expires = DateTime.UtcNow.AddHours(8);
        await using (var cmd = new NpgsqlCommand("INSERT INTO human_sessions(token_hash,human_id,expires_at) VALUES($1,$2,$3)", c, tx))
        {
            cmd.Parameters.AddWithValue(Hash(token)); cmd.Parameters.AddWithValue(account.Id); cmd.Parameters.AddWithValue(expires); await cmd.ExecuteNonQueryAsync(ct);
        }
        await tx.CommitAsync(ct); return new(token, expires, account);
    }
    /// <summary>
    /// The caller's own account as it stands INSIDE the caller's transaction (#492, ^983): whether it is still
    /// enabled, still an admin, and which user it is. Null when the caller is not a named human session, or
    /// its account has since been disabled, or its presented session was revoked or expired.
    ///
    /// <para>A request authenticates once, at the door, and carries `IsAdmin` from that moment. Disabling an
    /// admin can commit while that request waits for a lock -- the bootstrap lock, which disabling holds
    /// exclusive -- and the request then carried on as an admin it no longer was: it could grant work, set
    /// the can-wake flag, create a successor admin that outlives the disable, or reset a password. Every
    /// privileged account or policy write therefore asks this, after taking its lock, instead of trusting the
    /// door. FOR SHARE so that a change to the caller's own row cannot slip in before the write commits.</para>
    /// </summary>
    public static Task<(bool Admin, string User)?> LiveAccountAsync(NpgsqlConnection c, NpgsqlTransaction tx,
        BoardCaller caller, CancellationToken ct) => LiveAuthority.HumanAsync(c, tx, caller, ct);

    public async Task<BoardCaller?> Authenticate(string token, CancellationToken ct)
    {
        if (!token.StartsWith("human-session-", StringComparison.Ordinal)) return null;
        await using var cmd = db.CreateCommand("SELECT h.id::text,h.name,h.is_admin,coalesce(h.pm_identity_id,h.id)::text FROM human_sessions s JOIN human_accounts h ON h.id=s.human_id WHERE s.token_hash=$1 AND s.expires_at>now() AND h.enabled");
        cmd.Parameters.AddWithValue(Hash(token)); await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? new BoardCaller(null, r.GetBoolean(2), HumanId: r.GetString(3), PublicHumanId: r.GetString(0), HumanName: r.GetString(1), CredentialHash: Hash(token)) : null;
    }
    /// <summary>
    /// The host-side recovery behind `--recover-admin` (#492): re-enables one named ADMIN by email and sets
    /// its password, ending its sessions. Named admins only -- recovery restores the board's administration,
    /// it does not hand out other people's accounts -- and never the local row, which has no password.
    /// </summary>
    public static async Task<bool> RecoverAdminAsync(NpgsqlDataSource db, string email, string password, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        string? user;
        Guid id;
        await using (var find = new NpgsqlCommand(
            "SELECT id, user_id FROM human_accounts WHERE email=$1 AND is_admin AND NOT is_local FOR UPDATE", c, tx))
        {
            find.Parameters.AddWithValue(email.Trim().ToLowerInvariant());
            await using var r = await find.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return false;
            id = r.GetGuid(0); user = r.GetString(1);
        }
        var hash = new PasswordHasher<string>(Options.Create(new PasswordHasherOptions { IterationCount = 210000 })).HashPassword(user, password);
        await using (var set = new NpgsqlCommand(
            "UPDATE human_accounts SET enabled=true, password_hash=$2, failed_attempts=0, locked_until=NULL WHERE id=$1", c, tx))
        {
            set.Parameters.AddWithValue(id); set.Parameters.AddWithValue(hash);
            await set.ExecuteNonQueryAsync(ct);
        }
        await using (var end = new NpgsqlCommand("DELETE FROM human_sessions WHERE human_id=$1", c, tx))
        { end.Parameters.AddWithValue(id); await end.ExecuteNonQueryAsync(ct); }
        await tx.CommitAsync(ct);
        return true;
    }

    public async Task Logout(string token, CancellationToken ct) { await using var cmd = db.CreateCommand("DELETE FROM human_sessions WHERE token_hash=$1"); cmd.Parameters.AddWithValue(Hash(token)); await cmd.ExecuteNonQueryAsync(ct); }
    /// <summary>
    /// The board's switch to administered mode, inside the transaction that created its first named admin:
    /// the durable row, and every operator allow suspended -- kept and marked rather than deleted, so the new
    /// admin sees what single-user mode allowed and decides, instead of finding it silently kept or gone.
    /// </summary>
    private static async Task BootstrapAsync(NpgsqlConnection c, NpgsqlTransaction tx, Guid firstAdmin, string by, CancellationToken ct)
    {
        await using (var row = new NpgsqlCommand(
            "INSERT INTO board_bootstrap(id, first_admin, completed_by) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING", c, tx))
        {
            row.Parameters.AddWithValue(firstAdmin); row.Parameters.AddWithValue(by);
            await row.ExecuteNonQueryAsync(ct);
        }
        await using var suspend = new NpgsqlCommand("""
            WITH suspended AS (
                UPDATE agent_work_givers SET allowed = false, suspended_at_bootstrap = now(), set_by = $1, set_at = now()
                WHERE principal = 'operator' AND allowed RETURNING agent_id
            )
            INSERT INTO agent_work_giver_events(agent_id, principal, change, actor)
            SELECT agent_id, 'operator', 'suspended', $1 FROM suspended
            """, c, tx);
        suspend.Parameters.AddWithValue(by);
        await suspend.ExecuteNonQueryAsync(ct);
    }

    /// <summary>
    /// Enables, disables or resets the password of a named account.
    ///
    /// <para>NEVER the workspace token (#492): resetting a human's password is signing in as them, so a
    /// token that could do it could mint any allowed human principal. Named admins can, which the design's
    /// trust statement says plainly: admins are root over the humans they administer.</para>
    ///
    /// <para>The LAST enabled named admin cannot be disabled. Checked under the bootstrap lock, so two admins
    /// disabling each other at once cannot both succeed and leave a board only host recovery can reopen.</para>
    /// </summary>
    public async Task<bool> Update(Guid id, bool? enabled, string? password, BoardCaller caller, CancellationToken ct)
    {
        if (caller.LocalAdminToken)
            throw new AccountRefusedException(403, "Account administration belongs to a named admin's signed-in session. "
                + "The workspace token cannot enable, disable or reset a human: resetting a password is signing in as them.");
        if (id.ToString() == LocalId) return false;
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        // EVERY account update takes the bootstrap lock exclusive, not only a disable (^983). Then the caller's
        // own standing is read under it: an admin disabled while this request waited is refused rather than
        // trusted from the door. Row locks alone would let two admins resetting each other deadlock, each
        // holding its own row; account administration is rare enough that serializing it costs nothing.
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock($1)", c, tx))
        {
            gate.Parameters.AddWithValue(WorkGiverStore.BootstrapLock);
            await gate.ExecuteNonQueryAsync(ct);
        }
        if (await LiveAccountAsync(c, tx, caller, ct) is not { Admin: true })
            throw new AccountRefusedException(403, "Your account is no longer an enabled admin, so it cannot change accounts.");
        // The live check holds this account/session against concurrent revocation until commit.
        // Capture its deadline before a legitimate self-reset/disable deletes the session itself:
        // a final live-row lookup would mistake our own intended revocation for lost authority.
        DateTime sessionExpires;
        await using (var session = new NpgsqlCommand("SELECT expires_at FROM human_sessions WHERE token_hash=$1", c, tx))
        {
            session.Parameters.AddWithValue(caller.CredentialHash!);
            sessionExpires = (DateTime)(await session.ExecuteScalarAsync(ct))!;
        }
        if (enabled == false)
        {
            await using var last = new NpgsqlCommand("""
                SELECT h.is_admin AND h.enabled AND NOT h.is_local
                   AND (SELECT count(*) FROM human_accounts a WHERE a.is_admin AND a.enabled AND NOT a.is_local) <= 1
                FROM human_accounts h WHERE h.id = $1
                """, c, tx);
            last.Parameters.AddWithValue(id);
            if (await last.ExecuteScalarAsync(ct) is true)
                throw new AccountRefusedException(409, "This is the board's last enabled named admin. Make another admin "
                    + "first: with none left, only a host-side recovery could administer accounts again.");
        }
        string user;
        await using (var cmd = new NpgsqlCommand("SELECT user_id FROM human_accounts WHERE id=$1 FOR UPDATE", c, tx)) { cmd.Parameters.AddWithValue(id); user = await cmd.ExecuteScalarAsync(ct) as string ?? ""; }
        if (user.Length == 0) return false;
        await using (var cmd = new NpgsqlCommand("UPDATE human_accounts SET enabled=coalesce($2,enabled),password_hash=coalesce($3,password_hash),failed_attempts=0,locked_until=NULL WHERE id=$1", c, tx))
        {
            cmd.Parameters.AddWithValue(id); cmd.Parameters.Add(new NpgsqlParameter { Value = (object?)enabled ?? DBNull.Value, NpgsqlDbType = NpgsqlTypes.NpgsqlDbType.Boolean }); cmd.Parameters.Add(new NpgsqlParameter { Value = password is null ? DBNull.Value : hasher.HashPassword(user, password), NpgsqlDbType = NpgsqlTypes.NpgsqlDbType.Text }); await cmd.ExecuteNonQueryAsync(ct);
        }
        await using (var cmd = new NpgsqlCommand("DELETE FROM human_sessions WHERE human_id=$1", c, tx)) { cmd.Parameters.AddWithValue(id); await cmd.ExecuteNonQueryAsync(ct); }
        if (enabled is not null) { await using var cmd = new NpgsqlCommand("UPDATE pm_humans SET enabled=$2 WHERE id=(SELECT coalesce(pm_identity_id,id) FROM human_accounts WHERE id=$1)", c, tx); cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(enabled.Value); await cmd.ExecuteNonQueryAsync(ct); }
        // Time is the one authority change row locks cannot exclude, including the PM-row wait
        // after deleting the target sessions. Reject it and roll back all tentative changes.
        await using (var clock = new NpgsqlCommand("SELECT $1 > clock_timestamp()", c, tx))
        {
            clock.Parameters.AddWithValue(sessionExpires);
            if (await clock.ExecuteScalarAsync(ct) is not true)
                throw new AccountRefusedException(403, "Your administrator session expired before the account change finished.");
        }
        await tx.CommitAsync(ct); return true;
    }
    public async Task<bool> ChangePassword(Guid id, string current, string password, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        string user, hash;
        await using (var cmd = new NpgsqlCommand("SELECT user_id,password_hash FROM human_accounts WHERE id=$1 AND enabled AND NOT is_local FOR UPDATE", c, tx))
        {
            cmd.Parameters.AddWithValue(id);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            if (!await reader.ReadAsync(ct)) return false;
            user = reader.GetString(0); hash = reader.GetString(1);
        }
        if (hasher.VerifyHashedPassword(user, hash, current) == PasswordVerificationResult.Failed) return false;
        await using (var cmd = new NpgsqlCommand("UPDATE human_accounts SET password_hash=$2,failed_attempts=0,locked_until=NULL WHERE id=$1", c, tx))
        {
            cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(hasher.HashPassword(user, password));
            await cmd.ExecuteNonQueryAsync(ct);
        }
        await using (var cmd = new NpgsqlCommand("DELETE FROM human_sessions WHERE human_id=$1", c, tx))
        { cmd.Parameters.AddWithValue(id); await cmd.ExecuteNonQueryAsync(ct); }
        await tx.CommitAsync(ct); return true;
    }

}
