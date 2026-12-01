using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Projects;

public sealed class ProjectTeamRequest
{
    [JsonRequired, Range(0, long.MaxValue)] public long ExpectedVersion { get; set; }
    [JsonRequired] public bool Linked { get; set; }
}

[ApiController, Route("api/v1/projects/{id}/teams")]
public sealed class ProjectTeamsController(NpgsqlDataSource db) : ControllerBase
{
    [HttpGet]
    public async Task<IActionResult> Read(string id, CancellationToken ct)
    {
        // One snapshot keeps the version and associations coherent during concurrent edits.
        await using var cmd = db.CreateCommand("""
            SELECT teams_version, ARRAY(SELECT team_id FROM project_teams WHERE project_id=p.id ORDER BY team_id)
            FROM projects p WHERE id=$1
            """);
        cmd.Parameters.AddWithValue(id);
        await using var row = await cmd.ExecuteReaderAsync(ct);
        return await row.ReadAsync(ct)
            ? Ok(new { version = row.GetInt64(0), teamIds = row.GetFieldValue<string[]>(1) }) : NotFound();
    }

    [HttpPut("{team}"), AdminOnly]
    public async Task<IActionResult> Change(string id, string team, ProjectTeamRequest input, CancellationToken ct)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using (var gate = new NpgsqlCommand("SELECT teams_version FROM projects WHERE id=$1 FOR UPDATE", connection, transaction))
        {
            gate.Parameters.AddWithValue(id);
            var version = await gate.ExecuteScalarAsync(ct);
            if (version is null) return NotFound();
            if ((long)version != input.ExpectedVersion)
                return Problem(statusCode:409,title:"Project teams changed. Refresh before editing again.");
        }
        // Lock the team as well: archive must not race an association that requires an active team.
        await using (var read = new NpgsqlCommand("SELECT archived_at IS NOT NULL FROM teams WHERE id=$1 FOR UPDATE", connection, transaction))
        {
            read.Parameters.AddWithValue(team);
            var archived = await read.ExecuteScalarAsync(ct);
            if (archived is null) return NotFound();
            if (archived is true && input.Linked)
                return Problem(statusCode:409,title:"Archived teams cannot be added to projects.");
        }
        if (!await LiveAuthority.AdminAsync(connection, transaction, HttpContext.Caller(), ct))
            return Problem(statusCode:403,title:"An active administrator session is required.");
        await using var change = new NpgsqlCommand(input.Linked
            ? "INSERT INTO project_teams(project_id,team_id) VALUES($1,$2) ON CONFLICT DO NOTHING"
            : "DELETE FROM project_teams WHERE project_id=$1 AND team_id=$2", connection, transaction);
        change.Parameters.AddWithValue(id); change.Parameters.AddWithValue(team);
        var changed = await change.ExecuteNonQueryAsync(ct);
        await using var bump = new NpgsqlCommand("UPDATE projects SET teams_version=teams_version+$2 WHERE id=$1 RETURNING teams_version", connection, transaction);
        bump.Parameters.AddWithValue(id); bump.Parameters.AddWithValue(changed);
        var next = (long)(await bump.ExecuteScalarAsync(ct))!;
        await transaction.CommitAsync(ct);
        return Ok(new { version = next });
    }
}
