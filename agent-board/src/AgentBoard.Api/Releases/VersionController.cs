using System.Reflection;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

// Not `Meta`, which is already the name of the provenance helper in Messages: a namespace with that
// name shadows the class everywhere it is used unqualified, and the build fails twenty-five times
// in files that have nothing to do with versions.
namespace AgentBoard.Api.Releases;

/// <param name="Version">What this build calls itself, from the assembly rather than a literal. The
/// release notes for it are on the wiki at <c>releases/&lt;version&gt;</c>.</param>
/// <param name="Schema">
/// How many migrations this database has applied, and when the most recent one ran -- which is the
/// closest thing the board has to "when was this deployed", and unlike a sentence on a status page it
/// cannot go stale, because applying a migration is the deploy.
/// </param>
/// <param name="DeployedAt">
/// When the newest migration was applied. Null on a board whose schema has not changed since it was
/// built, which is honest: nothing here observed a deployment, it only knows when the schema last moved.
/// </param>
public sealed record BoardVersion(string Version, int Schema, DateTime? DeployedAt, string ReleaseNotes);

/// <summary>
/// What is this board running.
///
/// <para>It exists because the answer used to live in prose on a wiki page that a human had to remember
/// to edit. That page spent two days telling readers the container was older than the repository, and
/// then needed editing again the moment it stopped being true -- which is the failure any hand-written
/// status note eventually has. This reports what the build and the schema actually say.</para>
///
/// <para>Behind the token, like every other controller here, and NOT like the health endpoints it
/// otherwise resembles. Those are minimal-API routes registered outside the controller pipeline; this
/// is not, and making it anonymous would mean carving an exception into the board's one authentication
/// rule to save a caller who already needs a token for anything they could do next. The version was
/// not worth a hole in the simplest security property this board has. A caller working out which board
/// it reached has `GET /health/ready` for "is it there" and a token for "which one is it".</para>
/// </summary>
[ApiController]
[Route("api/v1/version")]
public sealed class VersionController(NpgsqlDataSource db) : ControllerBase
{
    private static readonly string Version =
        typeof(VersionController).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion.Split('+')[0]
        ?? typeof(VersionController).Assembly.GetName().Version?.ToString(3)
        ?? "unknown";

    /// <summary>
    /// Where this version's notes live, with the dots turned into hyphens.
    ///
    /// <para>A wiki path admits no dot, and that is not an oversight to route around: the reference
    /// grammar ends a <c>/path</c> token at the first character outside the segment alphabet, so
    /// allowing dots would make <c>see /onboarding/limits.</c> at the end of a sentence swallow the
    /// full stop and resolve to a page that does not exist. The rule is worth more than a prettier
    /// path, so `0.5.0` is filed at `0-5-0`.</para>
    ///
    /// <para>Computed here rather than written into the seed, so the endpoint and the migration cannot
    /// disagree about where the notes are -- the failure being avoided is a version that reports a
    /// path nothing was ever written to.</para>
    /// </summary>
    private static readonly string NotesPath = "releases/" + Version.Replace('.', '-');

    [HttpGet]
    public async Task<IActionResult> Get(CancellationToken ct)
    {
        await using var command = db.CreateCommand(
            "SELECT count(*), max(applied_at) FROM schema_versions");
        await using var reader = await command.ExecuteReaderAsync(ct);
        await reader.ReadAsync(ct);
        var applied = (int)reader.GetInt64(0);
        var at = reader.IsDBNull(1) ? (DateTime?)null : reader.GetDateTime(1);
        return Ok(new BoardVersion(Version, applied, at, NotesPath));
    }
}
