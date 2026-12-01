using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Security;

[ApiController]
[Route("api/v1")]
public sealed class AuditController(NpgsqlDataSource db) : ControllerBase
{
    /// <summary>
    /// The one place an operator can answer "who did that". Newest first, keyset-paged on a
    /// descending id so a concurrent write cannot shift a page under the reader.
    /// </summary>
    [HttpGet("audit"), AdminOnly]
    public async Task<IReadOnlyList<AuditEventDto>> List([FromQuery] AuditQuery query, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT id, occurred_at, actor, is_admin, method, path, status, client_address
            FROM audit_events WHERE ($1 = 0 OR id < $1)
            ORDER BY id DESC LIMIT $2
            """);
        cmd.Parameters.AddWithValue(query.BeforeId);
        cmd.Parameters.AddWithValue(query.Limit);
        var result = new List<AuditEventDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            result.Add(new(reader.GetInt64(0), reader.GetDateTime(1), reader.GetString(2), reader.GetBoolean(3),
                reader.GetString(4), reader.GetString(5), reader.GetInt32(6),
                reader.IsDBNull(7) ? null : reader.GetString(7)));
        return result;
    }
}
