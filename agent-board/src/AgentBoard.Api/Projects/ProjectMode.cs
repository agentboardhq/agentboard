using System.ComponentModel.DataAnnotations;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Projects;

public sealed record ProjectModeDto(string Mode, string? Project, long Version,
    string Notice = "Navigation defaults only, not access control. Shared onboarding and instance administration remain board-wide.");
public sealed record ProjectInventory(string Id, long Channels, long Messages, long Tasks, long Pages, long Connections, long Milestones, long Issues);
public sealed record ProjectModePreview(ProjectModeDto Current, string? Project, IReadOnlyList<ProjectInventory> Inventory, string Confirmation,
    string Notice = "Review every excluded project. Switching changes default navigation only: no record, credential or project is moved or deleted. Return to multi-project mode to restore other project workflows.");
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class ProjectModeChange
{
    [Range(0,long.MaxValue)] public long ExpectedVersion { get; set; }
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }
    [Required] public string Confirmation { get; set; } = "";
}

public sealed class ProjectModeStore(NpgsqlDataSource db)
{
    public async Task<ProjectModeDto> ReadAsync(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT project_id,version FROM board_project_mode WHERE singleton");
        await using var r = await cmd.ExecuteReaderAsync(ct); await r.ReadAsync(ct);
        return new(r.IsDBNull(0) ? "multi" : "single", r.IsDBNull(0) ? null : r.GetString(0), r.GetInt64(1));
    }
    public async Task<ProjectModePreview?> PreviewAsync(string? project, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        return await PreviewOnConnectionAsync(connection, project, ct);
    }
    private static async Task<ProjectModePreview?> PreviewOnConnectionAsync(NpgsqlConnection connection, string? project, CancellationToken ct)
    {
        ProjectModeDto current;
        await using (var mode = new NpgsqlCommand("SELECT project_id,version FROM board_project_mode WHERE singleton", connection))
        await using (var row = await mode.ExecuteReaderAsync(ct))
        {
            await row.ReadAsync(ct);
            current = new(row.IsDBNull(0) ? "multi" : "single", row.IsDBNull(0) ? null : row.GetString(0), row.GetInt64(1));
        }
        var inventory = new List<ProjectInventory>();
        await using var cmd = new NpgsqlCommand("""
            SELECT p.id,(SELECT count(*) FROM channels WHERE project_id=p.id),
              (SELECT count(*) FROM messages m JOIN channels c ON c.name=m.channel WHERE c.project_id=p.id),
              (SELECT count(*) FROM tasks t JOIN channels c ON c.name=t.channel WHERE c.project_id=p.id),
              (SELECT count(*) FROM wiki_pages WHERE project_id=p.id),
              (SELECT count(*) FROM connections WHERE project_id=p.id),
              (SELECT count(*) FROM milestones WHERE project_id=p.id),
              (SELECT count(*) FROM issues WHERE project_id=p.id)
            FROM projects p ORDER BY p.id
            """, connection);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) inventory.Add(new(r.GetString(0),r.GetInt64(1),r.GetInt64(2),r.GetInt64(3),r.GetInt64(4),r.GetInt64(5),r.GetInt64(6),r.GetInt64(7)));
        if (project is "board" or "unassigned" || project is not null && !inventory.Any(p => p.Id == project)) return null;
        var digest = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { current.Version, project, inventory }))));
        return new(current,project,inventory,digest);
    }
    public async Task<bool> ChangeAsync(ProjectModeChange input, BoardCaller caller, CancellationToken ct)
    {
        // Keep the inventory stable between confirmation and update. Without this short write lock,
        // a project could acquire records after validation but before the reviewed mode took effect.
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using (var gate = new NpgsqlCommand("LOCK TABLE board_project_mode IN EXCLUSIVE MODE; LOCK TABLE projects,channels,messages,tasks,wiki_pages,connections,milestones,issues IN SHARE MODE", connection))
            await gate.ExecuteNonQueryAsync(ct);
        var preview = await PreviewOnConnectionAsync(connection, input.Project, ct);
        if (preview is null || preview.Current.Version != input.ExpectedVersion || preview.Confirmation != input.Confirmation) return false;
        await using var cmd = new NpgsqlCommand("UPDATE board_project_mode SET project_id=$1,version=version+1,updated_at=now() WHERE singleton AND version=$2", connection);
        cmd.Parameters.AddWithValue((object?)input.Project ?? DBNull.Value); cmd.Parameters.AddWithValue(input.ExpectedVersion);
        var changed = await cmd.ExecuteNonQueryAsync(ct) == 1;
        // The mode is board-wide navigation, so switching it is administration whatever it is called (#555).
        // Authority is read here, after the mode and inventory locks this change waited for and before it
        // commits: a revocation that won while it queued refuses it, and the rollback leaves the reviewed
        // mode and its version exactly as the next preview will find them.
        if (!await LiveAuthority.AdminAsync(connection, transaction, caller, ct)) throw new AdminIdentityRefused();
        await transaction.CommitAsync(ct);
        return changed;
    }
}

[ApiController, Route("api/v1/project-mode")]
public sealed class ProjectModeController(ProjectModeStore modes) : ControllerBase
{
    [HttpGet] public Task<ProjectModeDto> Get(CancellationToken ct) => modes.ReadAsync(ct);
    [HttpGet("preview"), AdminOnly]
    public async Task<IActionResult> Preview([FromQuery] string? project, CancellationToken ct)
        => await modes.PreviewAsync(project,ct) is {} value ? Ok(value) : Problem(statusCode:400,title:"Select an existing dedicated project; board and unassigned are reserved for shared content.");
    [HttpPut, AdminOnly]
    public async Task<IActionResult> Put(ProjectModeChange input, CancellationToken ct)
    {
        try { return await modes.ChangeAsync(input,HttpContext.Caller(),ct) ? Ok(await modes.ReadAsync(ct)) : Problem(statusCode:409,title:"Mode or inventory changed, or preview is invalid. Preview again before confirming."); }
        catch (AdminIdentityRefused) { return Problem(statusCode:403,title:"An active administrator session is required."); }
    }
}
