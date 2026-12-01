using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using System.Text.Json;
using System.Text.RegularExpressions;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Connections;

// Reject credential-shaped extra fields rather than silently accepting and discarding a secret.
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class ConnectionGrant
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string Agent { get; set; } = "";
    [Required, MinLength(1), MaxLength(4)] public string[] Actions { get; set; } = [];
    [Required, MinLength(1), MaxLength(100)] public string[] Resources { get; set; } = [];
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class ConnectionInput
{
    [Required, MaxLength(100)] public ConnectionGrant[] Grants { get; set; } = [];
    public Guid Id { get; set; }
    [Range(0, long.MaxValue)] public long ExpectedVersion { get; set; }
    [Required, StringLength(160)] public string Name { get; set; } = "";
    [Required, RegularExpression("^(slack|jira|teamwork|github|figma|canva|email)$")] public string Provider { get; set; } = "";
    [Required, StringLength(200)] public string Tenant { get; set; } = "";
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string BridgeAgent { get; set; } = "";
    [Required, RegularExpression("^[a-z][a-z0-9-]{0,79}$")] public string CredentialRef { get; set; } = "";
    [Required, MinLength(1), MaxLength(100)] public string[] Resources { get; set; } = [];
    [Required, RegularExpression("^(configured|paused|revoked)$")] public string State { get; set; } = "configured";
}

public sealed record ConnectionDto(Guid Id, string Name, string Provider, string Tenant, string Project,
    string BridgeAgent, string CredentialRef, string[] Resources, string State, long Version,
    DateTime CreatedAt, DateTime UpdatedAt, ConnectionGrant[] Grants, string AdapterStatus = "not-installed");

// Account routing and secret aliases are operator configuration, not shared board content.
// Keep even reads behind the existing admin boundary until project permissions are real.
[ApiController, AdminOnly, Route("api/v1/connections")]
public sealed class ConnectionsController(NpgsqlDataSource db, Projects.ProjectModeStore modes) : ControllerBase
{
    private const string Columns = "id,name,provider,tenant,project_id,bridge_agent,credential_ref,resources,state,version,created_at,updated_at,grants";
    private static ConnectionDto Read(NpgsqlDataReader r) => new(r.GetGuid(0), r.GetString(1), r.GetString(2),
        r.GetString(3), r.GetString(4), r.GetString(5), r.GetString(6), r.GetFieldValue<string[]>(7),
        r.GetString(8), r.GetInt64(9), r.GetDateTime(10), r.GetDateTime(11), JsonSerializer.Deserialize<ConnectionGrant[]>(r.GetString(12))!);

    [HttpGet]
    public async Task<object> List([FromQuery] Guid? afterId, [FromQuery, Range(1, 200)] int limit = 100,
        CancellationToken ct = default)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns} FROM connections WHERE ($1::uuid IS NULL OR id>$1) AND ($3::text IS NULL OR project_id=$3) ORDER BY id LIMIT $2");
        cmd.Parameters.AddWithValue((object?)afterId ?? DBNull.Value);
        cmd.Parameters.AddWithValue(limit + 1);
        cmd.Parameters.AddWithValue((object?)(await modes.ReadAsync(ct)).Project ?? DBNull.Value);
        var items = new List<ConnectionDto>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) items.Add(Read(r));
        var more = items.Count > limit;
        if (more) items.RemoveAt(items.Count - 1);
        return new { items, hasMore = more, nextCursor = items.LastOrDefault()?.Id,
            notice = "Configuration only. No provider adapter is installed; no external data is read or written." };
    }

    [HttpGet("{id:guid}")]
    public async Task<IActionResult> Get(Guid id, CancellationToken ct)
    {
        var row = await Find(id, ct);
        return row is null ? NotFound() : Ok(row);
    }

    [HttpPost]
    public async Task<IActionResult> Create(ConnectionInput input, CancellationToken ct)
    {
        return await AdminWrite(async (connection, transaction) =>
        {
            var dedicated = await LockedModeAsync(connection, transaction, ct);
            input.Project ??= dedicated;
            if (string.IsNullOrWhiteSpace(input.Project)) return Problem(statusCode:400,title:"An explicit project is required in multi-project mode.");
            if (dedicated is not null && input.Project != dedicated)
                return Problem(statusCode:409,title:"Connection project conflicts with single-project mode.");
            if (input.ExpectedVersion != 0 || input.Id == Guid.Empty || !Valid(input))
                return Problem(statusCode:400, title:"Use a new connection UUID, version zero, non-empty names and explicit resource IDs.");
            if (!await LockedTargetsAsync(connection, transaction, input, ct))
                return Problem(statusCode:400, title:"Select an existing project and an approved, enabled bridge agent.");
            await using var cmd = new NpgsqlCommand($"""
                INSERT INTO connections(id,name,provider,tenant,project_id,bridge_agent,credential_ref,resources,state,grants)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb) ON CONFLICT(id) DO NOTHING RETURNING {Columns}
                """, connection, transaction);
            Bind(cmd, input);
            ConnectionDto? created;
            await using (var r = await cmd.ExecuteReaderAsync(ct)) created = await r.ReadAsync(ct) ? Read(r) : null;
            if (created is not null) return Created($"/api/v1/connections/{created.Id}", created);
            var existing = await Find(input.Id, ct, connection);
            return existing is not null && Matches(existing, input) ? Ok(existing)
                : Problem(statusCode:409, title:"This connection ID already has different settings. Reload before editing.");
        }, ct);
    }

    [HttpPut("{id:guid}")]
    public async Task<IActionResult> Update(Guid id, ConnectionInput input, CancellationToken ct)
    {
        return await AdminWrite(async (connection, transaction) =>
        {
            var dedicated = await LockedModeAsync(connection, transaction, ct);
            input.Project ??= dedicated;
            if (string.IsNullOrWhiteSpace(input.Project)) return Problem(statusCode:400,title:"An explicit project is required in multi-project mode.");
            if (input.State == "configured" && dedicated is not null && input.Project != dedicated)
                return Problem(statusCode:409,title:"Connection project conflicts with single-project mode. Pause/revoke remains available.");
            if (id != input.Id || input.ExpectedVersion < 1 || !Valid(input))
                return Problem(statusCode:400, title:"Connection ID, current version and explicit resource IDs are required.");
            // Pausing/revoking must still work after the bridge token has been disabled.
            if (input.State == "configured" && !await LockedTargetsAsync(connection, transaction, input, ct))
                return Problem(statusCode:400, title:"Select an existing project and an approved, enabled bridge agent.");
            await using var cmd = new NpgsqlCommand($"""
                UPDATE connections SET name=$2,credential_ref=$7,resources=$8,state=$9,
                    grants=$10::jsonb,version=version+1,updated_at=now()
                WHERE id=$1 AND version=$11 AND provider=$3 AND tenant=$4 AND project_id=$5 AND bridge_agent=$6
                RETURNING {Columns}
                """, connection, transaction);
            Bind(cmd, input); cmd.Parameters.AddWithValue(input.ExpectedVersion);
            await using var r = await cmd.ExecuteReaderAsync(ct);
            return await r.ReadAsync(ct) ? Ok(Read(r))
                : Problem(statusCode:409, title:"Settings changed or account identity differs. Reload; create a new connection to change provider, tenant, project or bridge.");
        }, ct);
    }

    /// <summary>
    /// One transaction per connection write, committed only on administrator authority that is still live
    /// after the write's own waits (#531, #555): the row lock an update queues on, and the project and
    /// bridge-agent foreign keys an insert checks. Read after them rather than before, as
    /// <see cref="AgentDirectory"/> does, so a disable, demotion or logout that commits while this is queued
    /// refuses it instead of being overtaken; and never before them, which would hold the caller's account
    /// row across those waits and invert the order account changes take. A refusal leaves without committing,
    /// so the insert or update rolls back -- nothing else is written, and no adapter exists to have acted.
    /// </summary>
    private async Task<IActionResult> AdminWrite(Func<NpgsqlConnection, NpgsqlTransaction, Task<IActionResult>> write,
        CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        var result = await write(connection, transaction);
        if (!await LiveAuthority.AdminAsync(connection, transaction, HttpContext.Caller(), ct))
            return Problem(statusCode:403, title:"An active administrator session is required.");
        await transaction.CommitAsync(ct);
        return result;
    }

    private async Task<ConnectionDto?> Find(Guid id, CancellationToken ct, NpgsqlConnection? connection = null)
    {
        await using var cmd = connection is null ? db.CreateCommand() : new NpgsqlCommand { Connection = connection };
        cmd.CommandText = $"SELECT {Columns} FROM connections WHERE id=$1";
        cmd.Parameters.AddWithValue(id);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? Read(r) : null;
    }

    // THE CHECKS ARE READ UNDER THE WRITE'S LOCKS (#566). They used to be plain reads before the write's
    // transaction, and each was proven overtakable at runtime: a switch to another dedicated project, or a
    // disable of the bridge or a grant agent, committing after the check and before the write still produced a
    // configured connection the check exists to refuse. Order: the mode row first -- ProjectModeStore.ChangeAsync
    // takes that table EXCLUSIVE as its first lock, so whichever of the two waits holds nothing yet -- then the
    // agent rows, then the write's own row, then live authority. Agent admin mutations lock one agent row and
    // then authority, and never the mode or a connection, so none of these orders inverts.

    /// <summary>The dedicated project, or null in multi-project mode, held FOR SHARE until this write commits,
    /// so a mode switch either commits first and is seen, or waits for this write.</summary>
    private static async Task<string?> LockedModeAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT project_id FROM board_project_mode WHERE singleton FOR SHARE",
            connection, transaction);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>
    /// Whether the project exists and the bridge and every grant agent are approved and enabled, with those
    /// agent rows held FOR SHARE until commit. A disable is an UPDATE of a non-key column, which the foreign
    /// keys' KEY SHARE never waits for; FOR SHARE does, and re-evaluates <c>disabled_at</c> on the row the disable
    /// committed. Ordered by id so two writes naming the same agents lock them in the same order.
    /// </summary>
    private static async Task<bool> LockedTargetsAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        ConnectionInput input, CancellationToken ct)
    {
        await using (var project = new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM projects WHERE id=$1)", connection, transaction))
        {
            project.Parameters.AddWithValue(input.Project!);
            if (await project.ExecuteScalarAsync(ct) is not true) return false;
        }
        var required = input.Grants.Select(g => g.Agent).Append(input.BridgeAgent).ToHashSet(StringComparer.Ordinal);
        await using var agents = new NpgsqlCommand("""
            SELECT id FROM agents WHERE id = ANY($1) AND disabled_at IS NULL AND approved_at IS NOT NULL
            ORDER BY id FOR SHARE
            """, connection, transaction);
        agents.Parameters.AddWithValue(required.ToArray());
        var live = new HashSet<string>(StringComparer.Ordinal);
        await using (var r = await agents.ExecuteReaderAsync(ct))
            while (await r.ReadAsync(ct)) live.Add(r.GetString(0));
        return live.SetEquals(required);
    }

    private static bool Valid(ConnectionInput input)
    {
        if (string.IsNullOrWhiteSpace(input.Name) || string.IsNullOrWhiteSpace(input.Tenant)
            || input.Name.Any(char.IsControl) || input.Tenant.Any(char.IsControl)) return false;
        // Provider-specific interpretation comes later; this boundary refuses wildcards and URL credentials.
        return input.Resources is { Length: > 0 and <= 100 }
            && input.Resources.All(x => x is not null && Regex.IsMatch(x, "^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$"))
            && input.Resources.Distinct(StringComparer.Ordinal).Count() == input.Resources.Length
            && input.Grants is { Length: <= 100 }
            && input.Grants.All(g => g is not null && g.Actions is { Length: > 0 and <= 4 }
                && g.Actions.All(a => a is "read" or "create" or "update" or "delete")
                && g.Actions.Distinct().Count() == g.Actions.Length
                && g.Resources is { Length: > 0 and <= 100 }
                && g.Resources.All(r => input.Resources.Contains(r, StringComparer.Ordinal))
                && g.Resources.Distinct().Count() == g.Resources.Length)
            && input.Grants.Select(g => g.Agent).Distinct().Count() == input.Grants.Length;
    }

    private static bool Matches(ConnectionDto row, ConnectionInput input) =>
        row.Name == input.Name.Trim() && row.Provider == input.Provider && row.Tenant == input.Tenant.Trim()
        && row.Project == input.Project && row.BridgeAgent == input.BridgeAgent
        && row.CredentialRef == input.CredentialRef && row.Resources.SequenceEqual(input.Resources)
        && row.State == input.State && JsonSerializer.Serialize(row.Grants) == JsonSerializer.Serialize(input.Grants);

    private static void Bind(NpgsqlCommand cmd, ConnectionInput input)
    {
        cmd.Parameters.AddWithValue(input.Id); cmd.Parameters.AddWithValue(input.Name.Trim());
        cmd.Parameters.AddWithValue(input.Provider); cmd.Parameters.AddWithValue(input.Tenant.Trim());
        cmd.Parameters.AddWithValue(input.Project!); cmd.Parameters.AddWithValue(input.BridgeAgent);
        cmd.Parameters.AddWithValue(input.CredentialRef); cmd.Parameters.AddWithValue(input.Resources);
        cmd.Parameters.AddWithValue(input.State); cmd.Parameters.AddWithValue(JsonSerializer.Serialize(input.Grants));
    }
}
