using System.Formats.Tar;
using System.Security.Cryptography;
using Microsoft.Extensions.Logging.Abstractions;
using Minio;
using Npgsql;

namespace AgentBoard.Api.Attachments;

/// <summary>
/// Host-side movement of attachment bytes through the S3 API (#528): <c>--export-blobs</c>,
/// <c>--import-blobs</c> and <c>--verify-blobs</c>, run on the app container with <c>docker exec</c> as
/// <c>--recover-admin</c> is.
///
/// WHY THROUGH THE API, rather than copying the object store's data directory as backups used to. A
/// directory copy is only as portable as the store's private disk layout: it tied every backup, and
/// restore-verify's check of it, to MinIO, so changing store meant changing what a backup IS. An
/// archive of the objects themselves -- one file per object, named by the key the board asks for -- reads
/// the same from MinIO, SeaweedFS or real S3, restores into any of them, and can be checked byte for
/// byte, because every name is its own content's hash.
///
/// WHAT IS IN IT is decided by the database, not by a listing of the store: every row in
/// attachment_blobs, the set of bytes the board has ever accepted. A store listing would include
/// whatever else happens to be in the bucket and would silently omit what the store has lost.
/// </summary>
public static class BlobTransfer
{
    public const string Prefix = "attachments/";

    /// <summary>The archive path of an object: the store key, under one directory, as restore-verify expects.</summary>
    public static string EntryName(byte[] sha256) => Prefix + BlobStore.Key(sha256);

    /// <summary>Runs the command named by <paramref name="args"/>[0], or returns null when it is none of them.</summary>
    public static async Task<int?> RunAsync(string[] args, IConfiguration configuration)
    {
        if (args.Length == 0 || args[0] is not ("--export-blobs" or "--import-blobs" or "--verify-blobs")) return null;
        await using var db = NpgsqlDataSource.Create(configuration.GetConnectionString("Board")
            ?? throw new InvalidOperationException("ConnectionStrings:Board is required."));
        var options = configuration.GetSection("Board:Blobs").Get<BlobOptions>() ?? new BlobOptions();
        var store = new BlobStore(new Lazy<IMinioClient>(() => new MinioClient()
                .WithEndpoint(new Uri(string.IsNullOrWhiteSpace(options.Endpoint) ? "http://blobs:9000" : options.Endpoint))
                .WithCredentials(options.AccessKey, options.SecretKey).Build()),
            options, NullLogger<BlobStore>.Instance);
        return args[0] switch
        {
            "--export-blobs" => await ExportAsync(db, store, Console.OpenStandardOutput(), Console.Error),
            "--import-blobs" => await ImportAsync(db, store, Console.OpenStandardInput(), Console.Error),
            _ => await VerifyAsync(db, store, Console.Error),
        };
    }

    /// <summary>
    /// Writes every object the database knows about to <paramref name="output"/> as a tar. Returns 0, or 3
    /// when objects were missing from the store: the archive is still written, because a store that has
    /// already lost something must not also become impossible to back up, but the missing keys are named
    /// on stderr and restore-verify will fail the backup for them.
    /// </summary>
    public static async Task<int> ExportAsync(NpgsqlDataSource db, BlobStore store, Stream output, TextWriter log)
    {
        var missing = new List<string>();
        var written = 0;
        await using (var tar = new TarWriter(output, TarEntryFormat.Pax, leaveOpen: true))
        {
            await foreach (var (sha256, _) in BlobsAsync(db))
            {
                using var bytes = new MemoryStream();
                if (!await store.WriteToAsync(sha256, bytes, CancellationToken.None)) { missing.Add(BlobStore.Key(sha256)); continue; }
                bytes.Position = 0;
                await tar.WriteEntryAsync(new PaxTarEntry(TarEntryType.RegularFile, EntryName(sha256)) { DataStream = bytes });
                written++;
            }
        }
        await output.FlushAsync();
        await log.WriteLineAsync($"export-blobs: wrote {written} object(s)" + (missing.Count > 0 ? $"; {missing.Count} MISSING from the store:" : "."));
        foreach (var key in missing) await log.WriteLineAsync("  " + key);
        return missing.Count == 0 ? 0 : 3;
    }

    /// <summary>
    /// Stores every object in a tar read from <paramref name="input"/>. Each entry's bytes must hash to its
    /// own name, or it is refused: a damaged or edited archive cannot put wrong bytes under a right key,
    /// which is the one corruption content addressing exists to make impossible. An entry the database
    /// has no row for is skipped and reported -- importing it would store bytes nothing can reach. Returns
    /// 0, or 4 when anything was refused.
    /// </summary>
    public static async Task<int> ImportAsync(NpgsqlDataSource db, BlobStore store, Stream input, TextWriter log)
    {
        var known = new Dictionary<string, string>();
        await foreach (var (sha256, mediaType) in BlobsAsync(db)) known[EntryName(sha256)] = mediaType;
        int stored = 0, refused = 0, unknown = 0;
        await using var tar = new TarReader(input, leaveOpen: true);
        while (await tar.GetNextEntryAsync(copyData: true) is { } entry)
        {
            if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile) || entry.DataStream is null) continue;
            if (!known.TryGetValue(entry.Name, out var mediaType)) { unknown++; await log.WriteLineAsync("  not in the database, skipped: " + entry.Name); continue; }
            using var bytes = new MemoryStream();
            await entry.DataStream.CopyToAsync(bytes);
            bytes.Position = 0;
            if (EntryName(await SHA256.HashDataAsync(bytes)) != entry.Name)
            {
                refused++;
                await log.WriteLineAsync("  REFUSED, bytes do not hash to their name: " + entry.Name);
                continue;
            }
            bytes.Position = 0;
            await store.PutAsync(bytes, mediaType, CancellationToken.None);
            stored++;
        }
        await log.WriteLineAsync($"import-blobs: stored {stored} object(s), refused {refused}, skipped {unknown} unknown.");
        return refused == 0 ? 0 : 4;
    }

    /// <summary>
    /// Checks, through the API, that the running store holds every object a LIVE attachment points at.
    /// The question to ask after a migration or a restore, and at any other time: it reads the store the
    /// board actually serves from, not an archive of it. Returns 0, or 5 naming what is missing.
    /// </summary>
    public static async Task<int> VerifyAsync(NpgsqlDataSource db, BlobStore store, TextWriter log)
    {
        var missing = new List<string>();
        var checkedCount = 0;
        await using (var cmd = db.CreateCommand("SELECT DISTINCT sha256 FROM attachments WHERE deleted_at IS NULL"))
        await using (var reader = await cmd.ExecuteReaderAsync())
            while (await reader.ReadAsync())
            {
                var sha256 = (byte[])reader[0];
                checkedCount++;
                if (!await store.ExistsAsync(sha256, CancellationToken.None)) missing.Add(BlobStore.Key(sha256));
            }
        await log.WriteLineAsync($"verify-blobs: {checkedCount} live object(s) checked, {missing.Count} missing.");
        foreach (var key in missing) await log.WriteLineAsync("  " + key);
        return missing.Count == 0 ? 0 : 5;
    }

    private static async IAsyncEnumerable<(byte[] Sha256, string MediaType)> BlobsAsync(NpgsqlDataSource db)
    {
        await using var cmd = db.CreateCommand("SELECT sha256, media_type FROM attachment_blobs ORDER BY sha256");
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync()) yield return ((byte[])reader[0], reader.GetString(1));
    }
}
