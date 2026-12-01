using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Attachments;

/// <summary>
/// Uploading, fetching and withdrawing attachments.
///
/// EVERY TOKEN CAN FETCH EVERY FILE, and that is deliberate rather than an oversight. Recipients and
/// teams route on this board but never hide, and an attachment inherits the same rule as the message
/// it is referenced from: there are no private channels here, so there are no private files. It is
/// documented in docs/api.md beside the routes, and it is stated before anybody attaches something in
/// the belief that it is not.
/// </summary>
[ApiController]
[Route("api/v1/attachments")]
public sealed class AttachmentsController(AttachmentStore store, BlobStore blobs, ILogger<AttachmentsController> logger) : ControllerBase
{
    /// <summary>
    /// The transport backstop, well above the per-file cap, and NOT the same limit.
    ///
    /// Kestrel enforces this one by refusing the request mid-body, which tears the connection down
    /// before the response can be read: the uploader gets a reset socket rather than the sentence
    /// explaining what the limit is. That is an unavoidably bad answer, so it is kept only for the case
    /// where the alternative is worse -- buffering an unbounded body into this process purely to tell
    /// somebody it was too big. Between the 10 MB cap and this ceiling the body IS read and the refusal
    /// below is a readable 413. Somebody attaching a 12 MB screenshot is told why; somebody streaming a
    /// gigabyte is cut off, and should be.
    /// </summary>
    private const long BackstopBytes = 32L * 1024 * 1024;

    /// <summary>
    /// Uploads a file and returns its reference.
    ///
    /// The id in the response is what goes in prose as `!file-&lt;id&gt;`. That is why the upload happens
    /// FIRST and separately from whatever will point at it: a message is append-only, so its body has
    /// to contain the reference at the moment it is posted, which is impossible if the file can only
    /// be attached to a message that already exists.
    /// </summary>
    [HttpPost]
    [RequestSizeLimit(BackstopBytes)]
    [UploadPolicyGate]
    public async Task<IActionResult> Upload(IFormFile file, [FromForm] string? uploadedBy, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        var owner = caller.ActorId;
        // Only the local operator token keeps the legacy explicit on-behalf upload path.
        // A named human's supplied uploadedBy is ignored just like an agent's supplied sender.
        if (caller.LocalAdminToken && !string.IsNullOrWhiteSpace(uploadedBy))
        {
            if (!await store.AgentExistsAsync(uploadedBy.Trim(), ct))
                return Problem(statusCode: 400, title: "The requested agent owner does not exist.");
            owner = uploadedBy.Trim();
        }
        if (owner is null) return Problem(statusCode: 403, title: "An authenticated owner is required.");
        if (file is null || file.Length == 0)
            return Problem(statusCode: 400, title: "No file was sent, or it was empty.");
        // This does NOT avoid the buffering: binding an IFormFile has already read the body by the time
        // this action runs, and `file.Length` is a fact about bytes that are already here. What it buys
        // is the only thing that matters to whoever sent them -- an answer that says what the limit is
        // and that they can actually read, which the transport backstop above cannot give them.
        if (file.Length > AttachmentStore.MaxFileBytes)
            return Problem(statusCode: 413,
                title: $"That file is {file.Length / 1024 / 1024} MB. The limit is {AttachmentStore.MaxFileBytes / 1024 / 1024} MB per file.");

        await using var content = file.OpenReadStream();
        // The declared content type is the uploader's claim and is stored as one. The board does not
        // sniff the bytes to check it: it has no view into what a file really is, exactly as it has no
        // view into a harness, and a guessed media type would be a second unverifiable claim wearing
        // the board's name instead of the uploader's.
        var mediaType = string.IsNullOrWhiteSpace(file.ContentType) ? "application/octet-stream" : file.ContentType;

        byte[] sha256;
        long size;
        try
        {
            (sha256, size) = await blobs.PutAsync(content, mediaType, ct);
        }
        // A store that is absent, unreachable or refusing credentials. This is the shape of a deployment
        // that took the new image without adding the object store beside it, and it was worth catching
        // because of how that deployment presents: the board boots, every other route works, health is
        // green, and the first upload answers with an unhandled 500 that names nothing. An operator
        // reading that has no reason to suspect the service they never added. 503 rather than 500 is the
        // honest code -- nothing the caller sent is wrong and retrying after the store is up will work.
        //
        // The catch is deliberately broad rather than a list of the client library's exception types: an
        // unreachable host surfaces differently depending on whether DNS, TCP or the S3 handshake failed,
        // and a list that misses one would return the mystery 500 again in exactly the case this exists
        // for. The exception is logged in full, so nothing is hidden by answering clearly.
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "The object store refused or could not accept an upload from {Agent}", owner);
            return Problem(statusCode: 503,
                title: "The attachment store is not reachable, so this file was not saved. Nothing you sent is wrong. If this board was just deployed, check that the object store service is running and that Board:Blobs is configured.");
        }

        var filename = Path.GetFileName(file.FileName ?? "");
        UploadOutcome outcome;
        AttachmentDto? created;
        try
        {
            (outcome, created) = await store.CreateAsync(AttachmentStore.NewId(), sha256, size, mediaType,
                filename.Length > 240 ? filename[^240..] : filename, owner, ct,
                async (connection, transaction, token) =>
                {
                    // Policy first, then identity: the order UploadPolicyController takes them in too (#671).
                    // The gate attribute answered from an unlocked read before the transfer; this is the check
                    // that counts, because uploads may have been switched off while the bytes were moving.
                    var policy = await UploadPolicy.AllowsAsync(connection, transaction, token);
                    if (!policy.UploadsAllowed) throw new UploadPolicyClosed(policy);
                    // Then the per-identity policy (#430), for the owner as well as the caller: the owner is
                    // what an on-behalf upload names, so denying an agent cannot be bypassed by uploading
                    // "for" it. Decided here, under the rows' share locks, for the same reason as the switch.
                    if (await UploadIdentityPolicy.DeniedAsync(connection, transaction,
                            UploadIdentityPolicy.Subjects(caller, owner), true, token) is { } denied)
                        throw new UploadIdentityDenied(denied);
                    if (!await UploadAuthority.CheckAsync(connection, transaction, caller, token))
                        throw new UploadAuthorityLost();
                });
        }
        catch (UploadPolicyClosed closed)
        {
            var (title, reason) = UploadPolicy.Refusal(closed.State);
            return Problem(statusCode: 403, title: title, extensions: new Dictionary<string, object?> { ["reason"] = reason });
        }
        catch (UploadIdentityDenied denied)
        {
            // An audit line, not a record of the file: who was refused and why, never its name or bytes.
            logger.LogInformation("Upload refused by identity policy: {Principal} (caller {Caller})", denied.Principal, caller.AuditActor);
            return Problem(statusCode: 403, title: UploadIdentityPolicy.Refusal(denied.Principal),
                extensions: new Dictionary<string, object?> { ["reason"] = UploadIdentityPolicy.Reason, ["principal"] = denied.Principal });
        }
        catch (UploadAuthorityLost)
        {
            return Problem(statusCode: 403, title: "An active upload identity is required. No attachment was published.");
        }

        return outcome switch
        {
            UploadOutcome.Stored => Created($"/api/v1/attachments/{created!.Id}", created),
            UploadOutcome.TooLarge => Problem(statusCode: 413, title: "That file is over the per-file limit."),
            // The bytes are already in the store and are deliberately left there: they are named by
            // their own hash, so they are either shared with an attachment that is still live or they
            // are an orphan costing one object until something sweeps them. Deleting here would race
            // with another agent uploading the same file at the same moment.
            _ => Problem(statusCode: 409,
                title: "This owner is at their attachment quota. Delete something it no longer references, or ask an operator to raise the limit."),
        };
    }

    /// <summary>An agent's own attachments. Not a board-wide listing: that would be a second, weaker
    /// way of asking what exists, when the references in prose already say what is used.</summary>
    [HttpGet]
    public async Task<IActionResult> Mine(CancellationToken ct)
        => HttpContext.Caller().ActorId is { } owner
            ? Ok(await store.ListAsync(owner, ct))
            : Problem(statusCode: 403, title: "Listing attachments needs a human or agent identity.");

    /// <summary>Metadata for one attachment, including a withdrawn one, so a reference can render as
    /// visibly missing rather than as nothing.</summary>
    [HttpGet("{id}")]
    public async Task<IActionResult> Describe(string id, CancellationToken ct)
        => (await store.FindAsync(id, ct)).Attachment is { } found
            ? Ok(found)
            : Problem(statusCode: 404, title: "No attachment with this id.");

    /// <summary>
    /// The bytes.
    ///
    /// A withdrawn attachment answers 410 rather than 404, because "this was deliberately withdrawn" and
    /// "this never existed" are different facts and a client fetching a file directly can act on the
    /// difference -- the first is worth reporting to whoever withdrew it, the second is a typo.
    ///
    /// The prose renderer deliberately does NOT act on it. A `!file-` reference resolves `exists: false`
    /// for both, and a reader of a message gets one struck-through reference either way, the same answer
    /// a dangling `#task` gets. That is not the distinction being lost by accident: the reference list
    /// answers "is there anything here to show", and there is not, in both cases.
    /// </summary>
    [HttpGet("{id}/content")]
    public async Task<IActionResult> Content(string id, CancellationToken ct)
    {
        var (found, sha256) = await store.FindAsync(id, ct);
        if (found is null) return Problem(statusCode: 404, title: "No attachment with this id.");
        if (found.DeletedAt is not null)
            return Problem(statusCode: 410, title: "This attachment was withdrawn by its owner.");

        // A MIME claim is metadata, not permission to run a document on the board's origin.
        // Raster types retain previews; all other bytes are downloads, including HTML/SVG.
        var mediaType = found.MediaType.ToLowerInvariant();
        Response.ContentType = mediaType is "image/png" or "image/jpeg" or "image/gif" or "image/webp"
            ? mediaType : "application/octet-stream";
        Response.Headers.ContentDisposition = new Microsoft.Net.Http.Headers.ContentDispositionHeaderValue("attachment")
            { FileNameStar = found.Filename }.ToString();
        Response.Headers["X-Content-Type-Options"] = "nosniff";
        Response.Headers["Content-Security-Policy"] = "sandbox; default-src 'none'";
        Response.Headers.CacheControl = "no-store";
        try
        {
            if (await blobs.WriteToAsync(sha256!, Response.Body, ct)) return new EmptyResult();
        }
        // Same reasoning as the upload path: a store that is down is not the same failure as a row whose
        // object is gone, and answering 500 for both would send an operator looking for a lost restore
        // when the store is simply not running. The check on HasStarted is not defensive padding -- this
        // streams into the response, so once any byte has left, the status is already sent and the only
        // honest thing left to do is let the connection break rather than append an error to a
        // half-written image.
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogError(ex, "The object store could not serve attachment {Id}", id);
            if (Response.HasStarted) throw;
            return Problem(statusCode: 503,
                title: "The attachment store is not reachable, so these bytes could not be served. The attachment itself is fine.");
        }

        // The row exists and the object does not. This is the failure that putting bytes outside the
        // database creates, and it is reported as a server fault rather than a 404 because it is one:
        // nothing the caller did is wrong, and a restore that brought back rows without objects is the
        // most likely cause.
        return Problem(statusCode: 500,
            title: "This attachment's bytes are missing from the object store. The row survived a restore that the file did not; check the store against the database.");
    }

    /// <summary>
    /// Withdraws one of the caller's own, or any of them for the workspace token. Soft, like every
    /// other delete here.
    ///
    /// The operator override is not a convenience, it is what makes uploading-then-changing-your-mind
    /// survivable. An upload happens BEFORE the message that references it, so a draft abandoned after
    /// attaching leaves a real row counting against a real quota; whoever uploaded through the shared
    /// token has to be able to take it back, and under the rule above they are not the owner of what
    /// they just uploaded. Without this, a quota fills up with drafts nobody remembers writing.
    /// </summary>
    ///
    /// <para>WHERE THE OVERRIDE IS DECIDED (#531, #632). A named administrator's override used to rest on the
    /// flag read at authentication, so one disabled, demoted, logged out or expired while the withdrawal waited
    /// on the attachment's row still withdrew someone else's file. It is now decided after that wait, inside
    /// the withdrawal's own transaction, the way the task routes decide theirs (#613): still an administrator,
    /// it commits; demoted with the session still live, the override rolls back and the ordinary owner rule
    /// decides, so a demoted administrator can still withdraw its own upload; no live session at all, it is
    /// refused and nothing changes. The operator token cannot be revoked and is passed through.</para>
    ///
    /// <para>The owner rule needs the same session gate (review ^1266): it is what a demoted administrator falls
    /// back to, with a wait of its own, and it is how an ordinary human withdraws its own upload. A named human's
    /// owner withdrawal therefore commits only with a session still live at commit. Agent tokens have no human
    /// session to revoke and keep the ungated owner rule.</para>
    [HttpDelete("{id}")]
    public async Task<IActionResult> Withdraw(string id, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (caller.IsAdmin)
        {
            try
            {
                return await store.DeleteAnyAsync(id, caller.AuditActor, ct, caller.LocalAdminToken ? null
                    : async (connection, transaction, token) =>
                    {
                        var live = await LiveAuthority.HumanAsync(connection, transaction, caller, token)
                            ?? throw new SessionRevoked();
                        if (!live.Admin) throw new AdministrationLost();
                    })
                    ? NoContent()
                    : Problem(statusCode: 404, title: "No attachment with this id.");
            }
            catch (SessionRevoked) { return Revoked(); }
            catch (AdministrationLost) { /* fall through to the owner rule */ }
        }
        try
        {
            return await store.DeleteAsync(id, caller.ActorId!, ct, caller.IsHumanSession
                ? async (connection, transaction, token) =>
                {
                    if (await LiveAuthority.HumanAsync(connection, transaction, caller, token) is null) throw new SessionRevoked();
                }
                : null)
                ? NoContent()
                : Problem(statusCode: 404, title: "No attachment with this id belongs to this agent.");
        }
        catch (SessionRevoked) { return Revoked(); }
    }

    private ObjectResult Revoked() => Problem(statusCode: 403, title: "An active session is required. Nothing was withdrawn.");

    private sealed class AdministrationLost : Exception { }
    private sealed class SessionRevoked : Exception { }
}
