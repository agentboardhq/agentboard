using System.ComponentModel.DataAnnotations;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Projects;

public sealed record ProjectScopeInfo(string? Project, string Visibility, long ExcludedMatches)
{
    public static ProjectScopeInfo For(string? project, long excludedMatches = 0) => new(project, "shared", excludedMatches);
}

public sealed record ProjectDto(string Id, string Name, string Description);
public sealed class CreateProjectRequest
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string Id { get; set; } = "";
    [Required, StringLength(160)] public string Name { get; set; } = "";
    [StringLength(1000)] public string Description { get; set; } = "";
}
public sealed class UpdateProjectRequest
{
    [Required, StringLength(160)] public string Name { get; set; } = "";
    [System.Text.Json.Serialization.JsonRequired, Required(AllowEmptyStrings = true), StringLength(1000)] public string Description { get; set; } = "";
    [Required] public string ExpectedName { get; set; } = "";
    [System.Text.Json.Serialization.JsonRequired, Required(AllowEmptyStrings = true)] public string ExpectedDescription { get; set; } = "";
}
public sealed class AssignChannelProjectRequest
{
    [Required] public string TargetProject { get; set; } = "";
    [Required] public string ExpectedProject { get; set; } = "";
}

[ApiController, Route("api/v1/projects")]
public sealed class ProjectsController(NpgsqlDataSource db, ProjectDirectory directory, ProjectModeStore modes) : ControllerBase
{
    [HttpGet]
    public async Task<object> List(CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT id,name,description FROM projects ORDER BY name,id");
        var items = new List<ProjectDto>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) items.Add(new(r.GetString(0),r.GetString(1),r.GetString(2)));
        return new { items, projectMode = await modes.ReadAsync(ct), visibility = "shared", notice = "Projects organize content. Every authenticated token can read every project." };
    }

    [HttpPut("{id}"), AdminOnly]
    public async Task<IActionResult> Update(string id, UpdateProjectRequest input, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(input.Name)) return Problem(statusCode:400,title:"A project name is required.");
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // Serialize edits before checking authority: an administrator may be revoked while waiting.
        await using (var read = new NpgsqlCommand("SELECT name,description FROM projects WHERE id=$1 FOR UPDATE", connection, transaction))
        {
            read.Parameters.AddWithValue(id);
            await using var row = await read.ExecuteReaderAsync(ct);
            if (!await row.ReadAsync(ct)) return NotFound();
            if (row.GetString(0) != input.ExpectedName || row.GetString(1) != input.ExpectedDescription)
                return Problem(statusCode:409,title:"Project details changed. Reload before saving again.");
        }
        if (!await LiveAuthority.AdminAsync(connection, transaction, HttpContext.Caller(), ct))
            return Problem(statusCode:403,title:"An active administrator session is required.");
        await using var save = new NpgsqlCommand("UPDATE projects SET name=$2,description=$3 WHERE id=$1", connection, transaction);
        save.Parameters.AddWithValue(id); save.Parameters.AddWithValue(input.Name.Trim()); save.Parameters.AddWithValue(input.Description);
        await save.ExecuteNonQueryAsync(ct);
        await transaction.CommitAsync(ct);
        directory.Invalidate();
        return Ok(new ProjectDto(id,input.Name.Trim(),input.Description));
    }

    [HttpPost]
    public async Task<IActionResult> Create(CreateProjectRequest input, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(input.Name)) return Problem(statusCode:400,title:"A project name is required.");
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        if (!await LockMultiProjectAsync(connection, transaction, ct))
            return Problem(statusCode:409,title:"Restore multi-project mode before creating another project.");
        await using var cmd = new NpgsqlCommand("INSERT INTO projects(id,name,description) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", connection, transaction);
        cmd.Parameters.AddWithValue(input.Id);
        cmd.Parameters.AddWithValue(input.Name.Trim());
        cmd.Parameters.AddWithValue(input.Description);
        var created=await cmd.ExecuteNonQueryAsync(ct)==1;
        if (!await SessionStillLiveAsync(connection, transaction, ct)) return SessionRefused();
        await transaction.CommitAsync(ct);
        if(created) directory.Invalidate();
        return created
            ? Created("/api/v1/projects",new ProjectDto(input.Id,input.Name.Trim(),input.Description))
            : Problem(statusCode:409,title:"A project with this id already exists.");
    }

    [HttpPut("/api/v1/channels/{name}/project")]
    public async Task<IActionResult> AssignChannel(string name, AssignChannelProjectRequest input, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        if (!await LockMultiProjectAsync(connection, transaction, ct))
            return Problem(statusCode:409,title:"Restore multi-project mode before reassigning channel ownership.");
        // Membership saves hold this channel FOR SHARE while validating its project. Serialize the
        // move on the same row before checking links, otherwise each side can validate the old world.
        await using (var channel = new NpgsqlCommand("SELECT name FROM channels WHERE name=$1 FOR UPDATE", connection, transaction))
        {
            channel.Parameters.AddWithValue(name);
            if (await channel.ExecuteScalarAsync(ct) is null) return NotFound();
        }
        await using (var links = new NpgsqlCommand("""
            SELECT 1 FROM milestone_tasks mt JOIN tasks t ON t.id=mt.task_id
            JOIN milestones m ON m.id=mt.milestone_id
            WHERE t.channel=$1 AND m.project_id<>$2 LIMIT 1
            """, connection, transaction))
        {
            links.Parameters.AddWithValue(name); links.Parameters.AddWithValue(input.TargetProject);
            if (await links.ExecuteScalarAsync(ct) is not null)
                return Problem(statusCode:409,title:"This channel has tasks linked to milestones in another project. Remove those milestone links before moving it.");
        }
        await using (var links = new NpgsqlCommand("""
            SELECT 1 FROM issue_tasks it JOIN tasks t ON t.id=it.task_id
            JOIN issues i ON i.id=it.issue_id WHERE t.channel=$1 AND i.project_id<>$2 LIMIT 1
            """, connection, transaction))
        {
            links.Parameters.AddWithValue(name); links.Parameters.AddWithValue(input.TargetProject);
            if (await links.ExecuteScalarAsync(ct) is not null)
                return Problem(statusCode:409,title:"This channel has tasks linked to issues in another project. Remove those issue links before moving it.");
        }
        await using var cmd = new NpgsqlCommand("""
            UPDATE channels SET project_id=$2 WHERE name=$1 AND project_id=$3
              AND EXISTS(SELECT 1 FROM projects WHERE id=$2)
            RETURNING name
            """, connection, transaction);
        cmd.Parameters.AddWithValue(name);
        cmd.Parameters.AddWithValue(input.TargetProject);
        cmd.Parameters.AddWithValue(input.ExpectedProject);
        var changed = await cmd.ExecuteScalarAsync(ct) is not null;
        if (!await SessionStillLiveAsync(connection, transaction, ct)) return SessionRefused();
        await transaction.CommitAsync(ct);
        return changed
            ? Ok(new { name, project = input.TargetProject })
            : Problem(statusCode:409,title:"Channel ownership changed, the channel is missing, or the target project does not exist. Reload channels and projects before retrying.");
    }

    // Match ChangeAsync's table-lock order (mode before inventory tables). A plain mode read can
    // go stale during the subsequent insert/update wait; taking this after the write could deadlock
    // against a mode switch holding the mode table while waiting for those inventory writes.
    private static async Task<bool> LockMultiProjectAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, CancellationToken ct)
    {
        await using (var gate = new NpgsqlCommand("LOCK TABLE board_project_mode IN SHARE MODE", connection, transaction))
            await gate.ExecuteNonQueryAsync(ct);
        await using var mode = new NpgsqlCommand("SELECT project_id IS NULL FROM board_project_mode WHERE singleton", connection, transaction);
        return await mode.ExecuteScalarAsync(ct) is true;
    }

    // These operations need no administrator privilege, but a named human must still have the
    // presented session after resource waits. Refusal disposes the uncommitted transaction.
    private async Task<bool> SessionStillLiveAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        return !caller.IsHumanSession || await LiveAuthority.HumanAsync(connection, transaction, caller, ct) is not null;
    }
    private ObjectResult SessionRefused() => Problem(statusCode:403,title:"An active session is required. Nothing was changed.");
}
