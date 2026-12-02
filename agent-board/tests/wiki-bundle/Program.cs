using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using AgentBoard.Api.Data;
using AgentBoard.Api.Wiki;
using Npgsql;

// These tests call the same importer startup uses, against a throwaway database. The ordinary wiki
// store makes competing local edits, so safety is tested across real transactions rather than mocks.
var connectionString = Environment.GetEnvironmentVariable("WIKI_TEST_DATABASE")
    ?? throw new InvalidOperationException("Set WIKI_TEST_DATABASE to an isolated test database.");
var connectionSettings = new NpgsqlConnectionStringBuilder(connectionString);
if (connectionSettings.Database != "wiki_bundle_test")
    throw new InvalidOperationException("Refusing a database outside the wiki_bundle_test namespace.");
var runtimePassword = Guid.NewGuid().ToString("N");
await using (var migration = NpgsqlDataSource.Create(connectionString))
{
    // The test importer uses the serving role; a superuser-only test would miss grants
    // needed by real startup and hide accidental reliance on schema-owner authority.
    await using var provision = migration.CreateCommand($"CREATE ROLE wiki_bundle_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '{runtimePassword}'");
    await provision.ExecuteNonQueryAsync();
    await Database.InitializeAsync(migration, "wiki_bundle_runtime");
}
connectionSettings.Username = "wiki_bundle_runtime";
connectionSettings.Password = runtimePassword;
await using var db = NpgsqlDataSource.Create(connectionSettings.ConnectionString);
await Database.VerifyRuntimeAsync(db);
var wiki = new WikiStore(db);
var root = Path.Combine(Path.GetTempPath(), "wiki-bundle-tests-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(root);
var passed = 0;
try
{
    await Run("fresh import creates readable pages, tags, attribution and immutable first revisions", async () =>
    {
        var dir = Bundle("fresh", 1, new Input("guide", "test-fresh/guide", "Welcome", "First body", ["setup"]));
        await Import(dir);
        var page = await Page("test-fresh/guide");
        Check(page.Markdown == "First body" && page.Title == "Welcome" && page.Version == 1, "imported content");
        Check(page.Tags.SequenceEqual(["setup"]), "imported tags");
        Check(!string.IsNullOrWhiteSpace(page.UpdatedBy), "attribution");
        Check((await wiki.RevisionsAsync(page.Path, default)).Count == 1, "first revision");
    });
    await Run("upstream update preserves old text in wiki history and replay creates no revision", async () =>
    {
        var dir = Bundle("upgrade", 1, new Input("guide", "test-upgrade/guide", "Old title", "Old body", ["old"]));
        await Import(dir);
        Bundle("upgrade", 2, new Input("guide", "test-upgrade/guide", "New title", "New body", ["new"]));
        await Import(dir);
        var current = await Page("test-upgrade/guide");
        Check(current.Markdown == "New body" && current.Version == 2 && current.Tags.SequenceEqual(["new"]), "upstream update");
        Check((await wiki.GetAsync(current.Path, 1, default))!.Markdown == "Old body", "old content survives");
        await Import(dir);
        Check((await Page(current.Path)).Version == 2, "replay did not revise");
        Check((await wiki.RevisionsAsync(current.Path, default)).Count == 2, "exact history count");
    });
    await Run("local text and metadata changes survive upstream update in a separate incoming copy", async () =>
    {
        var path = "test-conflict/guide";
        var dir = Bundle("conflict", 1, new Input("guide", path, "Guide", "Baseline", ["setup"]));
        await Import(dir);
        await Save(path, "My title", "My local body\r\nwith exact newlines", 1, ["local"]);
        var before = await Page(path);
        Bundle("conflict", 2, new Input("guide", path, "New guide", "New upstream", ["upstream"]));
        await Import(dir);
        var after = await Page(path);
        Check(JsonSerializer.Serialize(before) == JsonSerializer.Serialize(after), "local page preserved byte-for-byte");
        var incoming = await Page("bundle-incoming/conflict/guide/v2");
        Check(incoming.Markdown.Contains("New upstream"), "incoming content retained");
        Check((await Page(incoming.Path + "/baseline")).Markdown.Contains("Baseline"), "previous upstream available for three-way review");
        await Import(dir);
        Check((await Page(incoming.Path)).Version == incoming.Version, "incoming copy replay is idempotent");
    });
    await Run("maximum-size incoming content remains exact and editable with separate review navigation", async () =>
    {
        var path = "test-boundary/guide";
        var dir = Bundle("boundary", 1, new Input("guide", path, "Guide", "Original baseline", []));
        await Import(dir);
        await Save(path, "Guide", "Local edits", 1, []);
        var full = new string('x', 200000);
        Bundle("boundary", 2, new Input("guide", path, "Guide", full, []));
        var report = await WikiBundleImporter.ImportAsync(db, dir);
        var incomingPath = "bundle-incoming/boundary/guide/v2";
        Check(report.Pages.Single().IncomingPath == incomingPath + "/review", "report points at review navigation");
        var incoming = await Page(incomingPath);
        var review = await Page(incomingPath + "/review");
        var baseline = await Page(incomingPath + "/baseline");
        Check(incoming.Markdown == full, "maximum source body is retained exactly");
        Check(review.Markdown.Contains("/" + path) && review.Markdown.Contains("/" + incomingPath) &&
            review.Markdown.Contains("/" + baseline.Path), "review links local, incoming and baseline");
        Check(new[] { incoming, review, baseline }.All(p => p.Markdown.Length <= 200000), "all generated pages stay within edit limit");
        Check((await Page(path)).Markdown == "Local edits", "local content unchanged");
        await Save(incomingPath, incoming.Title, incoming.Markdown, incoming.Version, []);
        Check((await Page(incomingPath)).Version == 2, "ordinary wiki editing accepts full incoming page");
    });
    await Run("unknown legacy page with differing content is preserved with an incoming copy", async () =>
    {
        var path = "test-legacy/guide";
        await Save(path, "Guide", "Same body", 0, ["setup"]);
        var before = await Page(path);
        var dir = Bundle("legacy", 1, new Input("guide", path, "Guide", "Different upstream", ["setup"]));
        await Import(dir);
        Check(JsonSerializer.Serialize(before) == JsonSerializer.Serialize(await Page(path)), "unknown provenance preserved");
        Check((await Page("bundle-incoming/legacy/guide/v1")).Markdown.Contains("Different upstream"), "legacy incoming copy");
    });
    await Run("exact legacy match establishes a baseline without revising the local page", async () =>
    {
        var path = "test-adopt/guide";
        await Save(path, "Guide", "Same body", 0, ["setup"]);
        var before = await Page(path);
        var dir = Bundle("adopt", 1, new Input("guide", path, "Guide", "Same body", ["setup"]));
        await Import(dir);
        Check(JsonSerializer.Serialize(before) == JsonSerializer.Serialize(await Page(path)), "adoption causes no wiki write");
        Bundle("adopt", 2, new Input("guide", path, "Guide", "New upstream", ["setup"]));
        await Import(dir);
        Check((await Page(path)).Markdown == "New upstream", "known exact baseline permits later update");
    });
    await Run("removed source pages remain in the wiki when a later manifest omits them", async () =>
    {
        var dir = Bundle("removed", 1, new Input("one", "test-remove/one", "One", "Retain", []), new Input("two", "test-remove/two", "Two", "Old", []));
        await Import(dir);
        var before = await Page("test-remove/one");
        Bundle("removed", 2, new Input("two", "test-remove/two", "Two", "New", []));
        await Import(dir);
        Check(JsonSerializer.Serialize(before) == JsonSerializer.Serialize(await Page(before.Path)), "omission is not deletion");
    });
    await Run("deleted pages stay deleted and moved pages keep their redirect and destination", async () =>
    {
        var dir = Bundle("lifecycle", 1, new Input("deleted", "test-life/deleted", "Delete", "Old", []), new Input("moved", "test-life/moved", "Move", "Old", []));
        await Import(dir);
        Check((await wiki.DeleteAsync(new() { Path = "test-life/deleted", ExpectedVersion = 1 }, "test-human", default)).Status == 200, "delete fixture");
        Check((await wiki.MoveAsync(new() { FromPath = "test-life/moved", ToPath = "test-life/destination", ExpectedVersion = 1 }, "test-human", default)).Status == 200, "move fixture");
        var deleted = await Page("test-life/deleted");
        var moved = await Page("test-life/moved");
        var destination = await Page("test-life/destination");
        Bundle("lifecycle", 2, new Input("deleted", deleted.Path, "Delete", "New", []), new Input("moved", moved.Path, "Move", "New", []));
        await Import(dir);
        Check(JsonSerializer.Serialize(deleted) == JsonSerializer.Serialize(await Page(deleted.Path)), "no resurrection");
        Check(JsonSerializer.Serialize(moved) == JsonSerializer.Serialize(await Page(moved.Path)), "redirect retained");
        Check(JsonSerializer.Serialize(destination) == JsonSerializer.Serialize(await Page(destination.Path)), "moved content retained");
    });
    await Run("source renames do not silently move local pages or create new canonical pages", async () =>
    {
        var dir = Bundle("rename", 1, new Input("guide", "test-rename/old", "Guide", "Old", []));
        await Import(dir);
        Bundle("rename", 2, new Input("guide", "test-rename/new", "Guide", "New", []));
        await Import(dir);
        Check((await Page("test-rename/old")).Markdown == "Old", "old source path retained");
        Check(await wiki.GetAsync("test-rename/new", null, default) is null, "rename not automatic");
    });
    await Run("older bundle version cannot roll back a newer wiki revision", async () =>
    {
        var dir = Bundle("downgrade", 2, new Input("guide", "test-down/guide", "Guide", "New", []));
        await Import(dir);
        Bundle("downgrade", 1, new Input("guide", "test-down/guide", "Guide", "Old", []));
        await Import(dir);
        Check((await Page("test-down/guide")).Markdown == "New", "downgrade refused");
    });
    await Run("preview reports changes without writing pages or consuming the bundle version", async () =>
    {
        var dir = Bundle("preview", 1, new Input("guide", "test-preview/guide", "Guide", "Preview", []));
        await WikiBundleImporter.ImportAsync(db, dir, preview: true);
        Check(await wiki.GetAsync("test-preview/guide", null, default) is null, "preview no page");
        await Import(dir);
        Check((await Page("test-preview/guide")).Version == 1, "normal import remains possible");
    });
    await Run("selected paths import only the selected pages and unselected pages remain available", async () =>
    {
        var dir = Bundle("selection", 1, new Input("one", "test-select/one", "One", "One", []), new Input("two", "test-select/two", "Two", "Two", []));
        await WikiBundleImporter.ImportAsync(db, dir, selectedPaths: ["test-select/one"]);
        Check(await wiki.GetAsync("test-select/two", null, default) is null, "unselected absent");
        await Import(dir);
        Check((await Page("test-select/two")).Markdown == "Two", "later selection available");
    });
    await Run("a corrupt later file fails atomically before any earlier page is imported", async () =>
    {
        var dir = Bundle("invalid", 1, new Input("one", "test-invalid/one", "One", "Good", []), new Input("two", "test-invalid/two", "Two", "Good", []));
        await File.WriteAllTextAsync(Path.Combine(dir, "two.md"), "Tampered");
        await Reject(() => Import(dir));
        Check(await wiki.GetAsync("test-invalid/one", null, default) is null, "no partial first page");
        Check(await wiki.GetAsync("test-invalid/two", null, default) is null, "no corrupt page");
    });
    await Run("path traversal in a manifest is refused before reading outside the bundle", async () =>
    {
        var dir = Bundle("traversal", 1, new Input("guide", "test-traversal/guide", "Guide", "Body", []));
        var manifest = Path.Combine(dir, "manifest.json");
        await File.WriteAllTextAsync(manifest, (await File.ReadAllTextAsync(manifest)).Replace("guide.md", "../outside.md"));
        await Reject(() => Import(dir));
        Check(await wiki.GetAsync("test-traversal/guide", null, default) is null, "no traversal write");
    });
    await Run("same version with different manifest is refused without rewriting prior data", async () =>
    {
        var dir = Bundle("immutable", 1, new Input("guide", "test-immutable/guide", "Guide", "Original", []));
        await Import(dir);
        Bundle("immutable", 1, new Input("guide", "test-immutable/guide", "Guide", "Changed", []));
        await Reject(() => Import(dir));
        Check((await Page("test-immutable/guide")).Markdown == "Original", "version immutability");
    });
    await Run("an importer waiting behind a committed local edit preserves the edit", async () =>
    {
        var path = "test-race/guide";
        var dir = Bundle("race", 1, new Input("guide", path, "Guide", "Baseline", []));
        await Import(dir);
        Bundle("race", 2, new Input("guide", path, "Guide", "Upstream", []));
        await using var connection = await db.OpenConnectionAsync();
        await using var tx = await connection.BeginTransactionAsync();
        var pid = connection.ProcessID;
        await using (var held = new NpgsqlCommand("UPDATE wiki_pages SET markdown='Local won',version=version+1 WHERE path=$1", connection, tx))
        {
            held.Parameters.AddWithValue(path);
            await held.ExecuteNonQueryAsync();
        }
        var importing = Import(dir);
        try
        {
            var waiting = false;
            for (var attempt = 0; attempt < 200; attempt++)
            {
                await using var probe = db.CreateCommand("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)))");
                probe.Parameters.AddWithValue(pid);
                if ((bool)(await probe.ExecuteScalarAsync())!) { waiting = true; break; }
                if (importing.IsCompleted) break;
                await Task.Delay(25);
            }
            Check(waiting, "importer must actually wait on the edited row");
            await tx.CommitAsync();
            await importing.WaitAsync(TimeSpan.FromSeconds(10));
            Check((await Page(path)).Markdown == "Local won", "committed local edit kept");
            Check((await Page("bundle-incoming/race/guide/v2")).Markdown.Contains("Upstream"), "incoming race copy");
        }
        finally { if (!importing.IsCompleted) { await tx.RollbackAsync(); await importing; } }
    });
    Console.WriteLine($"Wiki bundle regressions: {passed} passed; 0 failed.");
}
finally { Directory.Delete(root, recursive: true); }

async Task Run(string name, Func<Task> action) { await action(); passed++; Console.WriteLine("Verified: " + name); }
void Check(bool ok, string reason) { if (!ok) throw new Exception("Assertion failed: " + reason); }
async Task Reject(Func<Task> action)
{
    var rejected = false;
    try { await action(); } catch (Exception) { rejected = true; }
    Check(rejected, "invalid input must be rejected");
}
async Task Import(string directory) => await WikiBundleImporter.ImportAsync(db, directory);
async Task<WikiPage> Page(string path) => await wiki.GetAsync(path, null, default) ?? throw new Exception("Missing page " + path);
async Task Save(string path, string title, string body, int version, List<string> tags)
{
    var result = await wiki.SaveAsync(new() { Path = path, Title = title, Markdown = body, ExpectedVersion = version, Tags = tags }, "test-human", default);
    Check(result.Status == 200, "local edit fixture: " + result.Title);
}
string Bundle(string id, int version, params Input[] pages)
{
    var directory = Path.Combine(root, id);
    Directory.CreateDirectory(directory);
    foreach (var page in pages) File.WriteAllText(Path.Combine(directory, page.Id + ".md"), page.Body, new UTF8Encoding(false));
    var manifest = new { schemaVersion = 1, bundleId = id, version, pages = pages.Select(p => new {
        id = p.Id, path = p.Path, title = p.Title, tags = p.Tags, project = "unassigned", file = p.Id + ".md",
        sha256 = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(p.Body))).ToLowerInvariant()
    }) };
    File.WriteAllText(Path.Combine(directory, "manifest.json"), JsonSerializer.Serialize(manifest), new UTF8Encoding(false));
    return directory;
}
record Input(string Id, string Path, string Title, string Body, string[] Tags);
