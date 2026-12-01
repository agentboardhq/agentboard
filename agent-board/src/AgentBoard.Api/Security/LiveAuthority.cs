using Npgsql;

namespace AgentBoard.Api.Security;

/// <summary>
/// Authority inside the transaction that will write, rather than the snapshot taken at authentication.
/// Call after the operation's resource/advisory waits; retain this transaction through the write. The
/// account-then-session order matches password reset and disable. An outer transaction around another
/// store's connection would hold these locks across unrelated waits and is deliberately not supported.
/// </summary>
public static class LiveAuthority
{
    public static async Task<(bool Admin, string User)?> HumanAsync(NpgsqlConnection c, NpgsqlTransaction tx,
        BoardCaller caller, CancellationToken ct)
    {
        if (caller.Access != BoardAccess.Full || !caller.IsHumanSession || caller.CredentialHash is null
            || !Guid.TryParse(caller.PublicHumanId, out var account)) return null;
        bool admin;
        string user;
        await using (var cmd = new NpgsqlCommand(
            "SELECT is_admin,user_id FROM human_accounts WHERE id=$1 AND enabled AND NOT is_local FOR SHARE", c, tx))
        {
            cmd.Parameters.AddWithValue(account);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return null;
            admin = r.GetBoolean(0); user = r.GetString(1);
        }
        DateTime expires;
        await using (var cmd = new NpgsqlCommand(
            "SELECT expires_at FROM human_sessions WHERE token_hash=$1 AND human_id=$2 FOR SHARE", c, tx))
        {
            cmd.Parameters.AddWithValue(caller.CredentialHash); cmd.Parameters.AddWithValue(account);
            if (await cmd.ExecuteScalarAsync(ct) is not DateTime value) return null;
            expires = value;
        }
        // A time predicate in the locking SELECT may be evaluated BEFORE it waits on an unchanged row.
        // Check the database clock in a new statement after both locks, not transaction-start now().
        await using var clock = new NpgsqlCommand("SELECT $1 > clock_timestamp()", c, tx);
        clock.Parameters.AddWithValue(expires);
        return await clock.ExecuteScalarAsync(ct) is true ? (admin, user) : null;
    }

    public static async Task<bool> AdminAsync(NpgsqlConnection c, NpgsqlTransaction tx,
        BoardCaller caller, CancellationToken ct)
        => caller.Access == BoardAccess.Full && caller.IsAdmin
            && (caller.LocalAdminToken || await HumanAsync(c, tx, caller, ct) is { Admin: true });
}
