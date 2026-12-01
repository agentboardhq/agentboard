using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Wiki;

public sealed record WikiBundleImportItem(string Path, string Status, string? IncomingPath = null);
public sealed record WikiBundleReport(string BundleId, int Version, bool Preview, IReadOnlyList<WikiBundleImportItem> Pages);

/// <summary>Imports reviewed repository content as ordinary versioned wiki edits. The upstream
/// baseline is separate from the live page so a local edit can never become an upstream overwrite.</summary>
public static class WikiBundleImporter
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private sealed record Manifest(int SchemaVersion, string BundleId, int Version, Entry[] Pages);
    private sealed record Entry(string Id, string Path, string Title, string[] Tags, string File, string Sha256, string Project = "board");
    private sealed record Snapshot(string Title, string Markdown, string[] Tags, string Project);
    private sealed record Loaded(Entry Entry, Snapshot Snapshot);
    private sealed record Existing(Snapshot Snapshot, bool Retired);
    private sealed record Source(string Path, int Version, string Hash, Snapshot? Applied, int? AppliedVersion);

    public static async Task<WikiBundleReport> ImportAsync(NpgsqlDataSource db, string directory,
        bool preview = false, string[]? selectedPaths = null, CancellationToken ct = default)
    {
        var root = Path.GetFullPath(directory);
        var manifestBytes = await ReadBoundedAsync(Path.Combine(root, "manifest.json"), 262144, ct);
        var manifest = JsonSerializer.Deserialize<Manifest>(manifestBytes, Json)
            ?? throw new InvalidDataException("Wiki bundle manifest is empty.");
        if (manifest.SchemaVersion != 1 || !ValidId(manifest.BundleId) || manifest.Version < 1 ||
            manifest.Pages is null || manifest.Pages.Length > 200)
            throw new InvalidDataException("Unsupported or invalid wiki bundle manifest.");
        var paths = new HashSet<string>(StringComparer.Ordinal);
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var loaded = new List<Loaded>();
        long total = 0;
        foreach (var e in manifest.Pages)
        {
            if (e is null || !ValidId(e.Id) || !ids.Add(e.Id) || e.Path is null ||
                e.Path.Length > WikiPaths.MaxLength || !WikiPaths.Valid().IsMatch(e.Path) || !paths.Add(e.Path) ||
                string.IsNullOrWhiteSpace(e.Title) || e.Title.Length > 160 || e.Tags is null ||
                e.Tags.Length > WikiTags.MaxPerPage || e.Tags.Any(t => t is null || !WikiTags.Valid().IsMatch(t)) ||
                e.File is null || Path.IsPathRooted(e.File) || e.File.Contains('\\') || e.File.Split('/').Any(p => p is "" or "." or "..") ||
                !ValidId(e.Project) || !e.File.EndsWith(".md", StringComparison.Ordinal) || e.Sha256 is null || e.Sha256.Length != 64)
                throw new InvalidDataException("Invalid or duplicate wiki bundle page metadata.");
            var file = Path.GetFullPath(Path.Combine(root, e.File));
            if (!file.StartsWith(root.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                throw new InvalidDataException("Wiki bundle file escapes its directory.");
            // Reject links at every component; containment by text alone does not constrain a symlink.
            for (var current = new FileInfo(file) as FileSystemInfo; current is not null; current = current is FileInfo f ? f.Directory : ((DirectoryInfo)current).Parent)
            {
                if ((current.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("Wiki bundle links are not accepted.");
                if (current.FullName == root) break;
            }
            var bytes = await ReadBoundedAsync(file, 800000, ct);
            total += bytes.Length;
            if (total > 8000000 || !Hash(bytes).Equals(e.Sha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("Wiki bundle size or content hash mismatch.");
            var markdown = new UTF8Encoding(false, true).GetString(bytes);
            if (markdown.Length > 200000) throw new InvalidDataException("Wiki bundle page is too long.");
            loaded.Add(new(e, new(e.Title, markdown, WikiTags.Normalise(e.Tags), e.Project)));
        }
        if (selectedPaths is not null && selectedPaths.Any(p => !paths.Contains(p)))
            throw new InvalidDataException("A selected wiki bundle path does not exist.");
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var tx = await connection.BeginTransactionAsync(ct);
        // Startup is rare and bounded. Serialising wiki writes prevents a writer checked against
        // yesterday's baseline from being overwritten while the import creates its history rows.
        await Execute(connection, tx, "SET LOCAL lock_timeout='15s'; LOCK TABLE wiki_pages, wiki_tags, wiki_revisions IN SHARE ROW EXCLUSIVE MODE; LOCK TABLE wiki_bundle_sources, wiki_bundle_versions, wiki_bundle_history IN SHARE ROW EXCLUSIVE MODE", ct);
        var manifestHash = Hash(JsonSerializer.SerializeToUtf8Bytes(manifest, Json));
        await using (var check = new NpgsqlCommand("SELECT source_version,manifest_hash FROM wiki_bundle_versions WHERE bundle_id=$1 ORDER BY source_version DESC", connection, tx))
        {
            check.Parameters.AddWithValue(manifest.BundleId);
            await using var reader = await check.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
            {
                if (reader.GetInt32(0) > manifest.Version)
                    return new(manifest.BundleId, manifest.Version, preview, loaded.Select(p => new WikiBundleImportItem(p.Entry.Path, "skipped-downgrade")).ToArray());
                if (reader.GetInt32(0) == manifest.Version && reader.GetString(1) != manifestHash)
                    throw new InvalidDataException("Published wiki bundle versions are immutable; increase the version.");
            }
        }
        var results = new List<WikiBundleImportItem>();
        foreach (var page in loaded)
        {
            var e = page.Entry;
            if (selectedPaths is not null && !selectedPaths.Contains(e.Path, StringComparer.Ordinal))
            { results.Add(new(e.Path, "skipped-selection")); continue; }
            var source = await ReadSource(connection, tx, manifest.BundleId, e.Id, ct);
            if (source is not null && source.Version >= manifest.Version)
            { results.Add(new(e.Path, "unchanged")); continue; }
            var existing = await ReadPage(connection, tx, e.Path, ct);
            var status = "unchanged";
            string? incoming = null;
            var applied = source?.Applied;
            var appliedVersion = source?.AppliedVersion;
            if (source is not null && source.Path != e.Path) status = "skipped-rename";
            else if (existing?.Retired == true || (source is not null && existing is null)) status = "skipped-retired";
            else if (existing is null)
            { await WritePage(connection, tx, e.Path, page.Snapshot, manifest, e, false, ct); status = "created"; applied = page.Snapshot; appliedVersion = manifest.Version; }
            else if (Same(existing.Snapshot, page.Snapshot)) { applied = page.Snapshot; appliedVersion = manifest.Version; }
            else if (source?.Applied is not null && Same(existing.Snapshot, source.Applied))
            { await WritePage(connection, tx, e.Path, page.Snapshot, manifest, e, true, ct); status = "updated"; applied = page.Snapshot; appliedVersion = manifest.Version; }
            else
            {
                status = "conflicted";
                incoming = $"bundle-incoming/{manifest.BundleId}/{e.Id}/v{manifest.Version}";
                if (await ReadPage(connection, tx, incoming, ct) is not null)
                    throw new InvalidDataException("The incoming review path is already occupied; no pages were imported.");
                var baselineLink = "";
                if (source?.Applied is not null)
                {
                    var baselinePath = incoming + "/baseline";
                    if (await ReadPage(connection, tx, baselinePath, ct) is not null)
                        throw new InvalidDataException("The baseline review path is already occupied; no pages were imported.");
                    await WritePage(connection, tx, baselinePath, source.Applied,
                        manifest with { Version = source.AppliedVersion ?? source.Version },
                        e with { Path = source.Path, Sha256 = Hash(Encoding.UTF8.GetBytes(source.Applied.Markdown)) }, false, ct);
                    baselineLink = $" Previous applied upstream baseline: /{baselinePath}.";
                }
                var notice = $"Upstream update for /{e.Path}. Your local page was preserved.{baselineLink} Compare its revision history before accepting this content.";
                if (notice.Length + 2 + page.Snapshot.Markdown.Length <= 200000)
                {
                    var copy = page.Snapshot with { Markdown = notice + "\n\n" + page.Snapshot.Markdown };
                    await WritePage(connection, tx, incoming, copy, manifest, e, false, ct);
                }
                else
                {
                    // A valid maximum-sized source must remain editable through the normal wiki API.
                    // Put navigation beside it rather than truncating content or exceeding that limit.
                    var review = incoming + "/review";
                    if (await ReadPage(connection, tx, review, ct) is not null)
                        throw new InvalidDataException("The incoming review path is already occupied; no pages were imported.");
                    await WritePage(connection, tx, incoming, page.Snapshot, manifest, e, false, ct);
                    await WritePage(connection, tx, review, page.Snapshot with
                    {
                        Markdown = notice + $"\n\nFull incoming content: /{incoming}."
                    }, manifest, e, false, ct);
                    incoming = review;
                }
            }
            await using (var save = new NpgsqlCommand("""
                INSERT INTO wiki_bundle_sources(bundle_id,page_id,source_path,source_version,source_hash,applied_snapshot,applied_version)
                VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(bundle_id,page_id) DO UPDATE
                SET source_version=EXCLUDED.source_version,source_hash=EXCLUDED.source_hash,applied_snapshot=EXCLUDED.applied_snapshot,applied_version=EXCLUDED.applied_version
                """, connection, tx))
            {
                save.Parameters.AddWithValue(manifest.BundleId); save.Parameters.AddWithValue(e.Id);
                save.Parameters.AddWithValue(e.Path); save.Parameters.AddWithValue(manifest.Version);
                save.Parameters.AddWithValue(e.Sha256.ToLowerInvariant());
                save.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Jsonb, Value=applied is null ? DBNull.Value : JsonSerializer.Serialize(applied,Json) });
                save.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Integer, Value=(object?)appliedVersion ?? DBNull.Value });
                await save.ExecuteNonQueryAsync(ct);
            }
            await using (var history = new NpgsqlCommand("""
                INSERT INTO wiki_bundle_history(bundle_id,page_id,source_version,source_path,source_hash,upstream_snapshot,status,incoming_path)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8)
                """, connection, tx))
            {
                history.Parameters.AddWithValue(manifest.BundleId); history.Parameters.AddWithValue(e.Id);
                history.Parameters.AddWithValue(manifest.Version); history.Parameters.AddWithValue(e.Path);
                history.Parameters.AddWithValue(e.Sha256.ToLowerInvariant());
                history.Parameters.AddWithValue(NpgsqlDbType.Jsonb,JsonSerializer.Serialize(page.Snapshot,Json));
                history.Parameters.AddWithValue(status);
                history.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Text, Value=(object?)incoming ?? DBNull.Value });
                await history.ExecuteNonQueryAsync(ct);
            }
            results.Add(new(e.Path,status,incoming));
        }
        await using (var record = new NpgsqlCommand("INSERT INTO wiki_bundle_versions(bundle_id,source_version,manifest_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",connection,tx))
        { record.Parameters.AddWithValue(manifest.BundleId); record.Parameters.AddWithValue(manifest.Version); record.Parameters.AddWithValue(manifestHash); await record.ExecuteNonQueryAsync(ct); }
        if (preview) await tx.RollbackAsync(ct); else await tx.CommitAsync(ct);
        return new(manifest.BundleId,manifest.Version,preview,results);
    }

    private static bool ValidId(string? id) => id is not null && WikiTags.Valid().IsMatch(id);
    private static bool Same(Snapshot a, Snapshot b) => a.Title == b.Title && a.Markdown == b.Markdown && a.Project == b.Project && a.Tags.SequenceEqual(b.Tags);
    private static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    private static async Task<byte[]> ReadBoundedAsync(string file, int limit, CancellationToken ct)
    {
        if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("Wiki bundle links are not accepted.");
        await using var stream = File.OpenRead(file);
        if (stream.Length > limit) throw new InvalidDataException("Wiki bundle file exceeds its limit.");
        using var buffer = new MemoryStream();
        var bytes = new byte[8192];
        int count;
        while ((count = await stream.ReadAsync(bytes,ct)) != 0)
        { if (buffer.Length + count > limit) throw new InvalidDataException("Wiki bundle file exceeds its limit."); await buffer.WriteAsync(bytes.AsMemory(0,count),ct); }
        return buffer.ToArray();
    }
    private static async Task Execute(NpgsqlConnection c,NpgsqlTransaction t,string sql,CancellationToken ct)
    { await using var cmd=new NpgsqlCommand(sql,c,t); await cmd.ExecuteNonQueryAsync(ct); }
    private static async Task<Source?> ReadSource(NpgsqlConnection c,NpgsqlTransaction t,string bundle,string id,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("SELECT source_path,source_version,source_hash,applied_snapshot,applied_version FROM wiki_bundle_sources WHERE bundle_id=$1 AND page_id=$2",c,t);
        cmd.Parameters.AddWithValue(bundle);cmd.Parameters.AddWithValue(id);
        await using var r=await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct) ? new(r.GetString(0),r.GetInt32(1),r.GetString(2),r.IsDBNull(3)?null:JsonSerializer.Deserialize<Snapshot>(r.GetString(3),Json),r.IsDBNull(4)?null:r.GetInt32(4)) : null;
    }
    private static async Task<Existing?> ReadPage(NpgsqlConnection c,NpgsqlTransaction t,string path,CancellationToken ct)
    {
        await using var cmd=new NpgsqlCommand("SELECT title,markdown,project_id,deleted_at IS NOT NULL OR moved_to IS NOT NULL,ARRAY(SELECT tag FROM wiki_tags WHERE path=$1 ORDER BY tag) FROM wiki_pages WHERE path=$1",c,t);
        cmd.Parameters.AddWithValue(path);await using var r=await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct)?new(new(r.GetString(0),r.GetString(1),r.GetFieldValue<string[]>(4),r.GetString(2)),r.GetBoolean(3)):null;
    }
    private static async Task WritePage(NpgsqlConnection c,NpgsqlTransaction t,string path,Snapshot s,Manifest m,Entry e,bool update,CancellationToken ct)
    {
        var meta=JsonSerializer.Serialize(new { wikiBundle=new { bundleId=m.BundleId,pageId=e.Id,sourcePath=e.Path,version=m.Version,sha256=e.Sha256 } },Json);
        await using var cmd=new NpgsqlCommand(update ? "UPDATE wiki_pages SET title=$2,markdown=$3,version=version+1,updated_by='system:wiki-bundle',updated_at=now(),meta=$4,project_id=$5 WHERE path=$1" : "INSERT INTO wiki_pages(path,title,markdown,version,updated_by,meta,project_id) VALUES($1,$2,$3,1,'system:wiki-bundle',$4,$5)",c,t);
        cmd.Parameters.AddWithValue(path);cmd.Parameters.AddWithValue(s.Title);cmd.Parameters.AddWithValue(s.Markdown);cmd.Parameters.AddWithValue(NpgsqlDbType.Jsonb,meta);cmd.Parameters.AddWithValue(s.Project);await cmd.ExecuteNonQueryAsync(ct);
        await using (var clear = new NpgsqlCommand("DELETE FROM wiki_tags WHERE path=$1",c,t))
        { clear.Parameters.AddWithValue(path); await clear.ExecuteNonQueryAsync(ct); }
        await using var tags=new NpgsqlCommand("INSERT INTO wiki_tags(path,tag) SELECT $1,unnest($2::text[])",c,t);
        tags.Parameters.AddWithValue(path);tags.Parameters.AddWithValue(s.Tags);await tags.ExecuteNonQueryAsync(ct);
        await using var rev=new NpgsqlCommand("INSERT INTO wiki_revisions(path,title,markdown,version,updated_by,updated_at,action,tags,project_id,meta) SELECT path,title,markdown,version,updated_by,updated_at,'save',$2,project_id,meta FROM wiki_pages WHERE path=$1",c,t);
        rev.Parameters.AddWithValue(path);rev.Parameters.AddWithValue(s.Tags);await rev.ExecuteNonQueryAsync(ct);
    }
}





