using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Npgsql;
using AgentBoard.Api.Security;
namespace AgentBoard.Api.PrivateMessaging;
public sealed class PrivateMessageStore(NpgsqlDataSource db)
{
    /// <summary>
    /// Deletes report evidence past its retention (#530). Run by every report read and write, inside its own
    /// statement, and by <see cref="EvidenceSweeper"/> hourly, so expiry bounds what is STORED and not only what
    /// is served -- an idle board would otherwise keep expired text for as long as nobody looked at reports.
    /// Reads also filter on expiry, so nothing expired is served even between sweeps.
    /// </summary>
    public const string PurgeExpiredEvidence="""
        DELETE FROM pm_report_evidence e USING pm_reports r WHERE r.id=e.report_id AND r.evidence_expires_at<=now()
        """;
    public static string Hash(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));
    public static string? Principal(BoardCaller c) => c.Access != BoardAccess.Full ? null
        : c.HumanId is {} human ? "human:" + human : c.AgentId is {} agent ? "agent:" + agent : null;
    public async Task<string?> Authenticate(string token, CancellationToken ct)
    {
        if (!token.StartsWith("pmh_", StringComparison.Ordinal)) return null;
        await using var cmd=db.CreateCommand("SELECT id::text FROM pm_humans WHERE enabled AND token_hash=$1");
        cmd.Parameters.AddWithValue(Hash(token)); return await cmd.ExecuteScalarAsync(ct) as string;
    }
    public async Task<JsonElement> Query(string sql, CancellationToken ct, params object[] values)
    {
        await using var cmd=db.CreateCommand(sql); foreach(var v in values) cmd.Parameters.AddWithValue(v);
        var json=await cmd.ExecuteScalarAsync(ct) as string ?? "null";
        return JsonSerializer.Deserialize<JsonElement>(json);
    }
    public async Task<int> Execute(string sql, CancellationToken ct, params object[] values)
    {
        await using var cmd=db.CreateCommand(sql);foreach(var v in values)cmd.Parameters.AddWithValue(v);
        return await cmd.ExecuteNonQueryAsync(ct);
    }
    // Serialize PM policy transitions and delivery, so a concurrent block is not a check-then-write race.
    public async Task<T> Locked<T>(Func<NpgsqlConnection,NpgsqlTransaction,Task<T>> action,CancellationToken ct)
    {
        await using var c=await db.OpenConnectionAsync(ct);await using var t=await c.BeginTransactionAsync(ct);
        await using(var cmd=new NpgsqlCommand("SELECT pg_advisory_xact_lock(356038)",c,t))await cmd.ExecuteNonQueryAsync(ct);
        var result=await action(c,t);await t.CommitAsync(ct);return result;
    }
    public static async Task<object?> Scalar(NpgsqlConnection c,NpgsqlTransaction t,string sql,CancellationToken ct,params object[] values)
    {
        await using var cmd=new NpgsqlCommand(sql,c,t);foreach(var v in values)cmd.Parameters.AddWithValue(v);
        return await cmd.ExecuteScalarAsync(ct);
    }
    public static async Task<bool> Active(NpgsqlConnection c,NpgsqlTransaction t,string p,CancellationToken ct)
        => await Scalar(c,t,"""
        SELECT EXISTS(SELECT 1 FROM pm_humans WHERE 'human:'||id::text=$1 AND enabled)
          OR EXISTS(SELECT 1 FROM agents a JOIN pm_agent_grants g ON g.agent_id=a.id
            WHERE 'agent:'||a.id=$1 AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL AND g.enabled)
        """,ct,p) is true;
    public static async Task<bool> Member(NpgsqlConnection c,NpgsqlTransaction t,Guid id,string p,CancellationToken ct)
        => await Scalar(c,t,"SELECT EXISTS(SELECT 1 FROM pm_conversations WHERE id=$1 AND (first_party=$2 OR second_party=$2))",ct,id,p) is true;
}
