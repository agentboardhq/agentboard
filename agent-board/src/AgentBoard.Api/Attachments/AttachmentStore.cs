using Npgsql;

namespace AgentBoard.Api.Attachments;

/// <summary>An attachment as its owner and any reader sees it. Never carries bytes.</summary>
public sealed record AttachmentDto(string Id, string Filename, string MediaType, long ByteSize,
    string UploadedBy, DateTime CreatedAt, DateTime? DeletedAt);

/// <summary>Why an upload was refused. Each needs a different answer, so they are not one failure.</summary>
public enum UploadOutcome { Stored, TooLarge, QuotaExceeded }

/// <summary>
/// The rows beside the bytes: which attachment exists, who owns it, and what it points at.
///
/// The caps live here rather than in the controller because they are a property of the board, not of
/// one route. Two concurrent uploads that each read 99 MB and then each wrote would both succeed, and
/// the agent would be over its limit with nothing having gone wrong from either request's point of
/// view -- which is why uploads by the same agent are serialised, below.
/// </summary>
public sealed class AttachmentStore(NpgsqlDataSource db)
{
    /// <summary>10 MB. Justified in migration 034 beside the column it guards; repeated here only
    /// because the check has to happen before a stream is read into memory.</summary>
    public const long MaxFileBytes = 10L * 1024 * 1024;
    private const long MaxAgentBytes = 100L * 1024 * 1024;

    /// <summary>
    /// Advisory lock class for per-agent quota accounting, used as
    /// <c>pg_advisory_xact_lock(QuotaLockClass, hashtext(agent))</c>. The single-argument keys in use are
    /// 826401-826403, 826405 and 826406, and 826404 is the digest-run class; two-argument keys live in
    /// their own space either way, but a distinct number keeps <c>pg_locks</c> readable.
    /// </summary>
    public const int QuotaLockClass = 826407;

    /// <summary>
    /// Records an uploaded blob as an attachment owned by this agent.
    ///
    /// The quota is a condition of the insert rather than a check before it, and the blob row is upserted
    /// first because several attachments legitimately share one object. A refusal writes nothing.
    ///
    /// <para><b>The condition alone is not enough, and this method once claimed it was.</b> Under READ
    /// COMMITTED each statement evaluates <c>attachment_quota_bytes</c> against its own snapshot, so two
    /// uploads in flight together each see the other's uncommitted row as absent and both pass. Putting
    /// the check in SQL moved the race from the application into the database without closing it; the
    /// integration suite reproduced it as twelve of thirty racing uploads stored where ten fit.</para>
    ///
    /// <para>So the transaction first takes a lock scoped to this AGENT. The insert that follows is a new
    /// statement with a new snapshot, taken only once the previous holder has committed or rolled back,
    /// so it counts that holder's row. Scoped to the agent because the quota is: an unrelated agent
    /// neither waits on it nor is counted by it. <c>hashtext</c> can map two agents to one key, and the
    /// only cost is that those two agents' uploads queue behind each other, never a wrong total.</para>
    ///
    /// <para>An advisory lock rather than <c>SELECT ... FOR UPDATE</c> on the agent's row, because that
    /// row is written by unrelated traffic: <c>AgentDirectory.Touch</c> updates <c>last_seen_at</c> as the
    /// same agent's other requests arrive, and would queue behind every upload in flight. And rather than
    /// SERIALIZABLE, which would turn the race into a retry-on-failure that every caller has to be written
    /// to handle.</para>
    /// </summary>
    public async Task<(UploadOutcome Outcome, AttachmentDto? Attachment)> CreateAsync(
        string id, byte[] sha256, long size, string mediaType, string filename, string owner, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        if (size > MaxFileBytes) return (UploadOutcome.TooLarge, null);

        await using var connection = await db.OpenConnectionAsync(ct);
        await using var tx = await connection.BeginTransactionAsync(ct);

        await using (var gate = new NpgsqlCommand(
            $"SELECT pg_advisory_xact_lock({QuotaLockClass}, hashtext($1))", connection, tx))
        {
            gate.Parameters.AddWithValue(owner);
            await gate.ExecuteNonQueryAsync(ct);
        }

        await using (var blob = new NpgsqlCommand("""
            INSERT INTO attachment_blobs(sha256, byte_size, media_type) VALUES ($1,$2,$3)
            ON CONFLICT (sha256) DO NOTHING
            """, connection, tx))
        {
            blob.Parameters.AddWithValue(sha256);
            blob.Parameters.AddWithValue(size);
            blob.Parameters.AddWithValue(mediaType);
            await blob.ExecuteNonQueryAsync(ct);
        }

        await using var insert = new NpgsqlCommand("""
            INSERT INTO attachments(id, sha256, filename, uploaded_by)
            SELECT $1,$2,$3,$4 WHERE attachment_quota_bytes($4) + $5 <= $6
            RETURNING id, filename, created_at
            """, connection, tx);
        insert.Parameters.AddWithValue(id);
        insert.Parameters.AddWithValue(sha256);
        insert.Parameters.AddWithValue(filename);
        insert.Parameters.AddWithValue(owner);
        insert.Parameters.AddWithValue(size);
        insert.Parameters.AddWithValue(MaxAgentBytes);

        await using var reader = await insert.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct))
        {
            await reader.CloseAsync();
            await tx.RollbackAsync(ct);
            return (UploadOutcome.QuotaExceeded, null);
        }
        var dto = new AttachmentDto(reader.GetString(0), reader.GetString(1), mediaType, size,
            owner, reader.GetDateTime(2), null);
        await reader.CloseAsync();
        if (beforeCommit is not null) await beforeCommit(connection, tx, ct);
        await tx.CommitAsync(ct);
        return (UploadOutcome.Stored, dto);
    }

    /// <summary>
    /// One attachment, deleted or not.
    ///
    /// A soft-deleted row is RETURNED rather than hidden, because a reference to it must be able to
    /// render as visibly missing. Hiding it would make a dangling `!file-` indistinguishable from a
    /// typo, and one link that silently goes nowhere teaches a reader to distrust all of them.
    /// </summary>
    public async Task<(AttachmentDto? Attachment, byte[]? Sha256)> FindAsync(string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT a.id, a.filename, b.media_type, b.byte_size, a.uploaded_by, a.created_at, a.deleted_at, a.sha256
            FROM attachments a JOIN attachment_blobs b ON b.sha256 = a.sha256 WHERE a.id = $1
            """);
        cmd.Parameters.AddWithValue(id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) return (null, null);
        return (new(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetInt64(3),
            reader.GetString(4), reader.GetDateTime(5), reader.IsDBNull(6) ? null : reader.GetDateTime(6)),
            reader.GetFieldValue<byte[]>(7));
    }

    /// <summary>An agent's own attachments, newest first. Live only: the listing answers "what am I
    /// using", and a deleted row answers a different question that only a reference asks.</summary>
    public async Task<IReadOnlyList<AttachmentDto>> ListAsync(string owner, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("""
            SELECT a.id, a.filename, b.media_type, b.byte_size, a.uploaded_by, a.created_at
            FROM attachments a JOIN attachment_blobs b ON b.sha256 = a.sha256
            WHERE a.uploaded_by = $1 AND a.deleted_at IS NULL ORDER BY a.created_at DESC LIMIT 200
            """);
        cmd.Parameters.AddWithValue(owner);
        var result = new List<AttachmentDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            result.Add(new(reader.GetString(0), reader.GetString(1), reader.GetString(2),
                reader.GetInt64(3), reader.GetString(4), reader.GetDateTime(5), null));
        return result;
    }

    /// <summary>
    /// Soft-deletes one of the caller's own. The BYTES ARE NOT TOUCHED: another attachment may share
    /// the object, and an append-only message may still point at this one -- what a delete means here
    /// is "this reference is withdrawn", not "these bytes are gone".
    /// </summary>
    /// <param name="beforeCommit">As for <see cref="DeleteAnyAsync"/>: runs after the withdrawal and before commit,
    /// and refuses by throwing. A named human's own withdrawal uses it to require a session still live when it
    /// commits (#632 review ^1266).</param>
    public async Task<bool> DeleteAsync(string id, string owner, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        bool withdrawn;
        await using (var cmd = new NpgsqlCommand("""
            UPDATE attachments SET deleted_at=coalesce(deleted_at, now()), deleted_by=$2
            WHERE id=$1 AND uploaded_by=$2
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(owner);
            withdrawn = await cmd.ExecuteNonQueryAsync(ct) == 1;
        }
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return withdrawn;
    }

    /// <summary>Administrator withdrawal records the actual authenticated actor. Storing a fixed
    /// workspace label would hide which named administrator exercised the override.
    /// <paramref name="beforeCommit"/> runs after the withdrawal, inside its transaction and immediately before
    /// commit, and refuses by throwing, which leaves the attachment exactly as it was (#632). It is how a named
    /// administrator's override is decided on the authority it holds at commit rather than at authentication;
    /// the row lock the update takes is the wait it is decided after.</summary>
    public async Task<bool> DeleteAnyAsync(string id, string actor, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        bool withdrawn;
        await using (var cmd = new NpgsqlCommand("""
            UPDATE attachments SET deleted_at=coalesce(deleted_at, now()), deleted_by=$2
            WHERE id=$1
            """, connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            cmd.Parameters.AddWithValue(actor);
            withdrawn = await cmd.ExecuteNonQueryAsync(ct) == 1;
        }
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return withdrawn;
    }

    /// <summary>
    /// Whether an agent exists to own a file.
    ///
    /// Asked only for the workspace token, which names its owner rather than being one. The insert's
    /// foreign key would refuse an unknown id anyway, so this exists purely to turn a 500 that says
    /// "violates foreign key constraint" into a 400 that names the agent and says to mint it -- the
    /// difference between a database error reaching a caller and an answer they can act on.
    ///
    /// A retired agent IS accepted: agents here are disabled and never removed, so the row is still
    /// something a reader can look up, which is the whole of what ownership has to provide.
    /// </summary>
    public async Task<bool> AgentExistsAsync(string id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT 1 FROM agents WHERE id = $1");
        cmd.Parameters.AddWithValue(id);
        return await cmd.ExecuteScalarAsync(ct) is not null;
    }

    /// <summary>A fresh public id, in the shape the `!file-` sigil and the CHECK constraint both require.</summary>
    public static string NewId() => "file-" + Guid.NewGuid().ToString("n")[..12];
}
