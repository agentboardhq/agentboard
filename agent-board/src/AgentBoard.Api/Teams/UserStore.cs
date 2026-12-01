using AgentBoard.Api.Security;
using Npgsql;

namespace AgentBoard.Api.Teams;

/// <summary>Human ownership records. Account-linked rows are retained when the login is disabled,
/// so sponsorship and historical attribution survive deactivation.</summary>
public sealed class UserStore(NpgsqlDataSource db)
{
    private const string Columns = """
        u.id, u.display_name, u.created_at,
        (SELECT count(*) FROM agents a WHERE a.owner = u.id)
        """;

    private static UserDto Read(NpgsqlDataReader r) =>
        new(r.GetString(0), r.GetString(1), r.GetDateTime(2), (int)r.GetInt64(3));

    public async Task<IReadOnlyList<UserDto>> ListAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns} FROM users u ORDER BY u.id");
        var items = new List<UserDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(Read(reader));
        return items;
    }

    /// <summary>Null when the id is taken.</summary>
    public async Task<UserDto?> CreateAsync(CreateUserRequest input, BoardCaller caller, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        UserDto? created;
        await using (var cmd = new NpgsqlCommand("""
            INSERT INTO users(id, display_name) VALUES ($1,$2)
            ON CONFLICT (id) DO NOTHING RETURNING id, display_name, created_at
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(input.Id);
            cmd.Parameters.AddWithValue(input.DisplayName.Trim());
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            created = await reader.ReadAsync(ct) ? new(reader.GetString(0), reader.GetString(1), reader.GetDateTime(2), 0) : null;
        }
        // A user is the owner every agent and invite must name, so making one is administration (#531, #560).
        // Read after the insert, which may have waited on a concurrent insert of the same id, and checked
        // on the 409 path too: whichever answer this gives, it gives on authority live at commit.
        await AdminAtCommitAsync(connection, transaction, caller, ct);
        return created;
    }

    /// <summary>Commits only if the caller is still a live administrator, after every wait the write took.
    /// Account then session, last, matching account administration and password reset; throwing leaves the
    /// transaction uncommitted, so the write and anything it cascaded roll back together.</summary>
    private static async Task AdminAtCommitAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        BoardCaller caller, CancellationToken ct)
    {
        if (!await LiveAuthority.AdminAsync(connection, transaction, caller, ct)) throw new AdminIdentityRefused();
        await transaction.CommitAsync(ct);
    }

    /// <summary>Whether this user id exists. Used to explain a failed agent create, never to gate one:
    /// the create selects its own owner from users in a single statement, so this cannot introduce a
    /// check-then-act race -- by the time it runs, the write it is describing has already failed.</summary>
    public async Task<bool> ExistsAsync(string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)");
        cmd.Parameters.AddWithValue(id);
        return await cmd.ExecuteScalarAsync(ct) is true;
    }

    /// <summary>Delete unused legacy ownership labels only. Account-linked records and agent sponsors
    /// remain present: substituting another person would fabricate ownership.</summary>
    public async Task<UserDeleted> DeleteAsync(string id, BoardCaller caller, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        UserDeleted outcome;
        await using (var cmd = new NpgsqlCommand("""
            WITH removed AS (
                DELETE FROM users WHERE id=$1
                  AND NOT EXISTS (SELECT 1 FROM agents WHERE owner=$1)
                  AND NOT EXISTS (SELECT 1 FROM human_accounts WHERE user_id=$1)
                  AND NOT EXISTS (SELECT 1 FROM human_legacy_users WHERE user_id=$1)
                RETURNING 1
            )
            SELECT EXISTS(SELECT 1 FROM removed),
                   EXISTS(SELECT 1 FROM users WHERE id=$1),
                   (SELECT count(*) FROM agents WHERE owner=$1)
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            await using var reader = await cmd.ExecuteReaderAsync(ct);
            outcome = !await reader.ReadAsync(ct) ? UserDeleted.NoUser
                : reader.GetBoolean(0) ? UserDeleted.Deleted
                : reader.GetBoolean(1) ? UserDeleted.OwnsAgents : UserDeleted.NoUser;
        }
        // The delete waits on the user's row and cascades to its unredeemed invites; authority is read after
        // both, so a refusal rolls the user and every cascaded invite back together (#560). It never waits on
        // the PM or bootstrap locks that sponsorship and account administration take first, so it cannot close
        // a cycle with either.
        await AdminAtCommitAsync(connection, transaction, caller, ct);
        return outcome;
    }
}

/// <summary>Why deleting a user did or did not happen. <see cref="OwnsAgents"/> is the 019 case.</summary>
public enum UserDeleted { NoUser, OwnsAgents, Deleted }
