using System.Security.Cryptography;
using Minio;
using Minio.DataModel.Args;
using Minio.Exceptions;

namespace AgentBoard.Api.Attachments;

/// <summary>Where the bytes live, and the credentials to reach them. Bound from `Board:Blobs:*`.</summary>
public sealed class BlobOptions
{
    public string Endpoint { get; set; } = "";
    public string Bucket { get; set; } = "attachments";
    public string AccessKey { get; set; } = "";
    public string SecretKey { get; set; } = "";
}

/// <summary>
/// The object store, wrapped thinly.
///
/// WHY A LIBRARY AT ALL, in a project whose only other dependency is Npgsql. S3 requires SigV4 request
/// signing, and a hand-rolled signer is security-sensitive code written once and then never reviewed
/// again -- the wrong thing to save three packages on. `Minio` was chosen over `AWSSDK.S3` because it
/// is purpose-built for the S3-compatible case and costs three transitive packages against the SDK's
/// dozen; it speaks plain S3, so a board that later points at real S3 needs no code change.
///
/// EVERY OBJECT IS NAMED BY ITS OWN SHA-256, which is the whole reason this type has no update and no
/// rename. Content that is addressed by its hash cannot be changed without becoming a different object,
/// so "blobs are immutable" is a property of the naming rather than a rule somebody has to enforce.
/// That is what lets a wiki revision from last week keep pointing at exactly the bytes it was written
/// against, and what makes a message's attachment unable to change under an append-only row.
/// </summary>
public sealed class BlobStore(Lazy<IMinioClient> minio, BlobOptions options, ILogger<BlobStore> logger)
{
    /// <summary>
    /// Creates the bucket when it is absent, once per start-up.
    ///
    /// Done lazily on first use rather than at boot, deliberately: the board must still start, serve
    /// its API and let an operator read the audit trail when the object store is down. Attachments are
    /// one feature, and a dependency that can refuse to let the whole board start is a bigger failure
    /// than the one it prevents.
    /// </summary>
    private readonly SemaphoreSlim ready = new(1, 1);
    private bool bucketChecked;

    private async Task EnsureBucketAsync(CancellationToken ct)
    {
        if (bucketChecked) return;
        await ready.WaitAsync(ct);
        try
        {
            if (bucketChecked) return;
            if (!await minio.Value.BucketExistsAsync(new BucketExistsArgs().WithBucket(options.Bucket), ct))
                await minio.Value.MakeBucketAsync(new MakeBucketArgs().WithBucket(options.Bucket), ct);
            bucketChecked = true;
        }
        finally { ready.Release(); }
    }

    /// <summary>The object key for a hash: hex, with a two-character prefix directory.</summary>
    /// <remarks>
    /// The fanout is not for S3's benefit -- it has no directories and does not care. It is for the
    /// human who has to look at the store's filesystem after a restore, or diff two backups, and would
    /// otherwise meet one directory holding every object the board has ever been given.
    /// </remarks>
    public static string Key(byte[] sha256)
    {
        var hex = Convert.ToHexString(sha256).ToLowerInvariant();
        return hex[..2] + "/" + hex;
    }

    /// <summary>
    /// Stores bytes under their own hash, and reports the hash and length.
    ///
    /// The stream is hashed and buffered before anything is sent, because the name of the object is
    /// derived from the content and cannot be known until the content has been read. The size cap is
    /// enforced by the caller against the length this returns; this type does not know about quotas.
    ///
    /// An object that already exists is NOT rewritten. Identical content produces an identical key, so
    /// a second upload of the same file is a no-op rather than a race between two writers putting the
    /// same bytes -- which is how "stored once" holds without a lock.
    /// </summary>
    public async Task<(byte[] Sha256, long Length)> PutAsync(Stream content, string mediaType, CancellationToken ct)
    {
        await EnsureBucketAsync(ct);
        using var buffer = new MemoryStream();
        await content.CopyToAsync(buffer, ct);
        buffer.Position = 0;
        var hash = await SHA256.HashDataAsync(buffer, ct);
        buffer.Position = 0;
        var key = Key(hash);

        if (!await ExistsAsync(key, ct))
            await minio.Value.PutObjectAsync(new PutObjectArgs()
                .WithBucket(options.Bucket).WithObject(key)
                .WithStreamData(buffer).WithObjectSize(buffer.Length)
                .WithContentType(mediaType), ct);
        return (hash, buffer.Length);
    }

    /// <summary>Whether the store holds the object for this hash. For --verify-blobs (#528), which asks the
    /// running store rather than an archive of it.</summary>
    public Task<bool> ExistsAsync(byte[] sha256, CancellationToken ct) => ExistsAsync(Key(sha256), ct);

    private async Task<bool> ExistsAsync(string key, CancellationToken ct)
    {
        try
        {
            await minio.Value.StatObjectAsync(new StatObjectArgs().WithBucket(options.Bucket).WithObject(key), ct);
            return true;
        }
        catch (ObjectNotFoundException) { return false; }
        // A bucket that does not exist yet reports the object as missing rather than failing the write
        // that is about to create it. Anything else is a real fault and must not be swallowed into
        // "not found", which would turn an unreachable store into a silent re-upload on every request.
        catch (BucketNotFoundException) { return false; }
    }

    /// <summary>
    /// Writes an object's bytes to the response stream.
    ///
    /// Streamed rather than returned as an array: a 10 MB cap is per file, not per request, and a board
    /// serving several at once should not hold all of them in memory to do it.
    /// </summary>
    public async Task<bool> WriteToAsync(byte[] sha256, Stream destination, CancellationToken ct)
    {
        await EnsureBucketAsync(ct);
        try
        {
            await minio.Value.GetObjectAsync(new GetObjectArgs()
                .WithBucket(options.Bucket).WithObject(Key(sha256))
                // The token goes to GetObjectAsync, not into the callback builder: WithCallbackStream
                // takes the callback alone, and the callback receives its own token from the client.
                .WithCallbackStream(async (stream, token) => await stream.CopyToAsync(destination, token)), ct);
            return true;
        }
        catch (ObjectNotFoundException)
        {
            // A row pointing at bytes the store does not have. This is the failure the decision to put
            // bytes outside the database creates, and it is exactly what restore-verify must catch --
            // logged here because by the time a reader sees a missing image, the useful evidence is
            // which key was absent rather than which page it was on.
            logger.LogWarning("Attachment object {Key} is missing from the store", Key(sha256));
            return false;
        }
    }
}
