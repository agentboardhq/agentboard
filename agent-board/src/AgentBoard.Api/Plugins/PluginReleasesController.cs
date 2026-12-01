using System.Text.Json;
using System.Text.RegularExpressions;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Plugins;

// Packages are built into the image outside wwwroot. Editable wiki text and uploaded
// attachments cannot publish code; central token middleware still gates these routes.
[ApiController]
[Route("api/v1/plugin-releases")]
public sealed partial class PluginReleasesController(IWebHostEnvironment environment) : ControllerBase
{
    private string Root => Path.Combine(environment.ContentRootPath, "plugin-releases");

    [HttpGet]
    public IActionResult Catalog()
    {
        if (HttpContext.Caller().Access != BoardAccess.Full)
            return Problem(statusCode: 403, title: "Plugin setup requires an approved full agent or operator.");
        var path = Path.Combine(Root, "catalog.json");
        if (!System.IO.File.Exists(path))
            return Problem(statusCode: 503, title: "This build has no plugin release package.");
        Response.Headers.CacheControl = "no-store";
        return PhysicalFile(path, "application/json");
    }

    [HttpGet("bootstrap")]
    public IActionResult Bootstrap()
    {
        if (HttpContext.Caller().Access != BoardAccess.Full)
            return Problem(statusCode: 403, title: "Plugin setup requires approval.");
        var path = Path.Combine(Root, "bootstrap.py");
        return System.IO.File.Exists(path)
            ? PhysicalFile(path, "text/plain", "agentboard-bootstrap.py")
            : Problem(statusCode: 503, title: "This build has no bootstrap client.");
    }

    [HttpGet("{release}/package")]
    public IActionResult Package(string release)
    {
        if (HttpContext.Caller().Access != BoardAccess.Full)
            return Problem(statusCode: 403, title: "Plugin setup requires an approved full agent or operator.");
        if (!ReleaseId().IsMatch(release)) return NotFound();
        var catalog = Path.Combine(Root, "catalog.json");
        if (!System.IO.File.Exists(catalog))
            return Problem(statusCode: 503, title: "This build has no plugin release package.");
        using var document = JsonDocument.Parse(System.IO.File.ReadAllBytes(catalog));
        // Only the catalog's release can be downloaded, rather than any filename a
        // caller guesses. Rollback is an explicit image/local-install choice.
        if (document.RootElement.GetProperty("release").GetString() != release) return NotFound();
        var path = Path.Combine(Root, release + ".zip");
        if (!System.IO.File.Exists(path))
            return Problem(statusCode: 503, title: "The published plugin package is missing.");
        Response.Headers.CacheControl = "private, no-store";
        return PhysicalFile(path, "application/zip", release + ".zip");
    }

    [GeneratedRegex(@"^codex-[0-9a-f]{20}$", RegexOptions.CultureInvariant)]
    private static partial Regex ReleaseId();
}
