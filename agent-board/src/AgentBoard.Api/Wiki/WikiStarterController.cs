using System.ComponentModel.DataAnnotations;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;
namespace AgentBoard.Api.Wiki;

public sealed record StarterSelectionInput([Required] string Path,
    [property:System.Text.Json.Serialization.JsonRequired] bool Included,
    [property:System.Text.Json.Serialization.JsonRequired] int ExpectedRevision);

[ApiController, Route("api/v1/wiki/starter-selection")]
public sealed class WikiStarterController(NpgsqlDataSource db) : ControllerBase
{
    private const string Selection = """
        SELECT w.path,coalesce(s.included,EXISTS(SELECT 1 FROM wiki_bundle_sources b WHERE b.bundle_id='agentboard-starter' AND b.source_path=w.path)),
          coalesce(s.revision,0),w.deleted_at IS NULL AND w.moved_to IS NULL
        FROM wiki_pages w LEFT JOIN wiki_starter_selection s ON s.path=w.path
        """;
    [HttpGet]
    public async Task<IActionResult> Read([FromQuery,Required] string path,CancellationToken ct)
    {
        await using var cmd=db.CreateCommand(Selection+" WHERE w.path=$1");cmd.Parameters.AddWithValue(path);
        await using var reader=await cmd.ExecuteReaderAsync(ct);
        if(!await reader.ReadAsync(ct))return NotFound();
        return Ok(new {path=reader.GetString(0),included=reader.GetBoolean(1),revision=reader.GetInt32(2),eligible=reader.GetBoolean(3)});
    }
    // A single read supports the navigation filter without one request per wiki page.
    // The UI intersects these paths with its already project-scoped page listing.
    [HttpGet("included")]
    public async Task<IActionResult> Included(CancellationToken ct)
    {
        await using var cmd=db.CreateCommand(Selection+" ORDER BY w.path");
        await using var reader=await cmd.ExecuteReaderAsync(ct);
        var paths=new List<string>();
        while(await reader.ReadAsync(ct))if(reader.GetBoolean(1))paths.Add(reader.GetString(0));
        return Ok(new {paths});
    }
    [HttpGet("export"),AdminOnly]
    public async Task<IActionResult> Export(CancellationToken ct)
    {
        // Includes invalid selections so the release tool refuses them rather than silently dropping pages.
        await using var cmd=db.CreateCommand(Selection+" ORDER BY w.path");
        await using var reader=await cmd.ExecuteReaderAsync(ct);
        var pages=new List<string>();
        while(await reader.ReadAsync(ct))if(reader.GetBoolean(1))pages.Add(reader.GetString(0));
        return Ok(new {schemaVersion=1,paths=pages});
    }
    [HttpPut,AdminOnly]
    public async Task<IActionResult> Set(StarterSelectionInput input,CancellationToken ct)
    {
        await using var c=await db.OpenConnectionAsync(ct);await using var tx=await c.BeginTransactionAsync(ct);
        await using(var page=new NpgsqlCommand("SELECT deleted_at IS NULL AND moved_to IS NULL FROM wiki_pages WHERE path=$1 FOR UPDATE",c,tx)){
            page.Parameters.AddWithValue(input.Path);var eligible=await page.ExecuteScalarAsync(ct);
            if(eligible is null)return NotFound();
            if(input.Included && eligible is not true)return Problem(statusCode:409,title:"Select a current page, not a deleted page or redirect.");
        }
        await using var current=new NpgsqlCommand("SELECT revision FROM wiki_starter_selection WHERE path=$1",c,tx);current.Parameters.AddWithValue(input.Path);
        var revision=(int?)await current.ExecuteScalarAsync(ct)??0;
        if(revision!=input.ExpectedRevision)return Problem(statusCode:409,title:"Selection changed. Reload before retrying.");
        if(!await LiveAuthority.AdminAsync(c,tx,HttpContext.Caller(),ct))return Problem(statusCode:403,title:"An active administrator session is required.");
        await using var save=new NpgsqlCommand("""
            INSERT INTO wiki_starter_selection(path,included,revision,updated_by) VALUES($1,$2,$3,$4)
            ON CONFLICT(path) DO UPDATE SET included=excluded.included,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=now()
            """,c,tx);
        save.Parameters.AddWithValue(input.Path);save.Parameters.AddWithValue(input.Included);save.Parameters.AddWithValue(revision+1);save.Parameters.AddWithValue(HttpContext.Caller().Principal!);
        await save.ExecuteNonQueryAsync(ct);await tx.CommitAsync(ct);
        return Ok(new {path=input.Path,included=input.Included,revision=revision+1,eligible=true});
    }
}
