using AgentBoard.Api.Security;
using Npgsql;

namespace AgentBoard.Api.Attachments;

/// <summary>
/// Admission precedes multipart buffering, object storage and quota waits. Only the identity still
/// authorised at publication may create a reference. Keep these locks through metadata commit;
/// deleting a rejected content hash would instead risk another attachment sharing those bytes.
/// </summary>
public static class UploadAuthority
{
    public static async Task<bool> CheckAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        BoardCaller caller, CancellationToken ct)
    {
        if (caller.Access != BoardAccess.Full) return false;
        if (caller.LocalAdminToken) return true;
        if (caller.IsHumanSession)
            return await LiveAuthority.HumanAsync(connection, transaction, caller, ct) is not null;
        if (caller.AgentId is not { } agent || caller.CredentialHash is not { } hash) return false;
        // Match the exact credential as well as approval. Rotation preserves the id, so checking only
        // that id would let an old token finish uploading into its newly rotated successor's account.
        await using var cmd = new NpgsqlCommand("""
            SELECT id FROM agents WHERE id=$1 AND token_hash=$2
                AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE
            """, connection, transaction);
        cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.AddWithValue(Convert.FromHexString(hash));
        return await cmd.ExecuteScalarAsync(ct) is not null;
    }
}

public sealed class UploadAuthorityLost : Exception { }
