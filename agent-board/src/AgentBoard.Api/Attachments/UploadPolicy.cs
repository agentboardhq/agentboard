using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Infrastructure;
using Npgsql;

namespace AgentBoard.Api.Attachments;

/// <summary>The board-wide upload switch as stored (#671). <c>UploadsAllowed</c> is true for 'enabled' only.</summary>
public sealed record UploadPolicyState(string State, long Version, string? UpdatedBy, DateTime UpdatedAt)
{
    public bool UploadsAllowed => State == "enabled";
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class UploadPolicyChange
{
    [JsonRequired, Range(0, long.MaxValue)] public long ExpectedVersion { get; set; }
    // A bool and not a state name on purpose: 'unconfigured' is where a fresh board starts, never somewhere a
    // decision can lead back to. Once an administrator has answered, the board stays answered.
    [JsonRequired] public bool Enabled { get; set; }
}

/// <summary>
/// The board-wide upload switch (#671; decision ^1410; docs/upload-policy-design.md). A fresh board starts
/// 'unconfigured' and refuses every new upload until an administrator chooses; 'disabled' is a completed
/// choice that refuses them too. Downloads and withdrawals of existing files are not governed here.
///
/// <para>Checked twice, and the second check is the one that decides. <see cref="UploadPolicyGateAttribute"/>
/// refuses before the multipart body is bound or anything reaches the object store, so a board with uploads
/// off spends nothing on them. But the object transfer happens with no database locks held, and the policy
/// can change while it runs; <see cref="AllowsAsync"/>, called inside the transaction that publishes the
/// attachment, is the linearization point. A change committed before it stops the upload; a change that
/// arrives while it holds the row waits, and applies to the next one.</para>
///
/// <para>LOCK ORDER is policy row, then identity, in both writers: an upload takes this row FOR SHARE and
/// then <see cref="UploadAuthority"/>'s identity rows; a policy change takes it FOR UPDATE and then
/// <see cref="LiveAuthority"/>'s. The upload's per-owner quota advisory lock comes first in its transaction
/// and is never taken by a policy change, so it cannot complete a cycle.</para>
/// </summary>
public static class UploadPolicy
{
    public static async Task<UploadPolicyState> ReadAsync(NpgsqlConnection c, NpgsqlTransaction? tx, string? lockClause, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand(
            "SELECT state,version,updated_by,updated_at FROM upload_policy WHERE singleton" + (lockClause is null ? "" : " " + lockClause), c, tx);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        await r.ReadAsync(ct);
        return new(r.GetString(0), r.GetInt64(1), r.IsDBNull(2) ? null : r.GetString(2), r.GetDateTime(3));
    }

    /// <summary>The final gate: re-read under a share lock inside the publishing transaction. Admin status is
    /// not consulted -- an administrator who wants to upload enables uploads first, like everyone else.</summary>
    public static async Task<UploadPolicyState> AllowsAsync(NpgsqlConnection c, NpgsqlTransaction tx, CancellationToken ct)
        => await ReadAsync(c, tx, "FOR SHARE", ct);

    public const string Unconfigured = "Uploads are off on this board until an administrator chooses whether to allow them. Nothing was uploaded. An administrator can decide in the board's setup prompt or its settings.";
    public const string Disabled = "An administrator has turned uploads off on this board. Nothing was uploaded. Existing attachments can still be opened.";

    /// <summary>The refusal for a state that does not allow uploads, with a machine-readable reason so a client
    /// can tell "nobody has decided" from "decided no" without parsing the sentence.</summary>
    public static (string Title, string Reason) Refusal(UploadPolicyState state)
        => state.State == "unconfigured" ? (Unconfigured, "uploads-unconfigured") : (Disabled, "uploads-disabled");
}

/// <summary>Raised inside the publishing transaction when the policy no longer allows uploads, so it rolls back
/// with no attachment row and no quota charge.</summary>
public sealed class UploadPolicyClosed(UploadPolicyState state) : Exception
{
    public UploadPolicyState State { get; } = state;
}

/// <summary>
/// Refuses an upload before the request body is bound. A resource filter, because resource filters run before
/// model binding: an <see cref="IFormFile"/> parameter would otherwise have buffered up to the 32 MiB transport
/// backstop into this process just to be told no. Read without a lock -- this is an early answer, not the
/// decision, which <see cref="UploadPolicy.AllowsAsync"/> makes again inside the publishing transaction.
/// </summary>
public sealed class UploadPolicyGateAttribute : Attribute, IAsyncResourceFilter
{
    public async Task OnResourceExecutionAsync(ResourceExecutingContext context, ResourceExecutionDelegate next)
    {
        var db = context.HttpContext.RequestServices.GetRequiredService<NpgsqlDataSource>();
        await using var c = await db.OpenConnectionAsync(context.HttpContext.RequestAborted);
        var state = await UploadPolicy.ReadAsync(c, null, null, context.HttpContext.RequestAborted);
        string title, reason;
        string? principal = null;
        if (!state.UploadsAllowed) (title, reason) = UploadPolicy.Refusal(state);
        // The caller's own identity policy too (#430), so a denied agent is not made to send its file first.
        // The owner an on-behalf upload names is in the body, which is not bound yet; the publishing
        // transaction decides for it.
        else if (await UploadIdentityPolicy.DeniedAsync(c, null, UploadIdentityPolicy.Subjects(context.HttpContext.Caller(), null),
                     false, context.HttpContext.RequestAborted) is { } denied)
            (title, reason, principal) = (UploadIdentityPolicy.Refusal(denied), UploadIdentityPolicy.Reason, denied);
        else { await next(); return; }
        var problems = context.HttpContext.RequestServices.GetRequiredService<ProblemDetailsFactory>();
        var problem = problems.CreateProblemDetails(context.HttpContext, StatusCodes.Status403Forbidden, title);
        problem.Extensions["reason"] = reason;
        if (principal is not null) problem.Extensions["principal"] = principal;
        context.Result = new ObjectResult(problem) { StatusCode = StatusCodes.Status403Forbidden };
    }
}

[ApiController, Route("api/v1/uploads/policy")]
public sealed class UploadPolicyController(NpgsqlDataSource db) : ControllerBase
{
    /// <summary>Readable by every caller: whether an upload would be accepted right now is not a secret, and a
    /// client that can ask need not send a file to find out. The server still checks on every upload.</summary>
    [HttpGet]
    public async Task<object> Get(CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        return Shape(await UploadPolicy.ReadAsync(c, null, null, ct));
    }

    /// <summary>
    /// Enable or disable uploads. The same operation answers the setup question on a fresh board and changes
    /// the setting later; there is no separate "setup" path that could be skipped or replayed differently.
    /// Nothing about viewing or dismissing setup calls this, so nothing but an administrator's explicit answer
    /// ever moves a board out of 'unconfigured'.
    /// </summary>
    [HttpPut, AdminOnly]
    public async Task<IActionResult> Put(UploadPolicyChange input, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        var current = await UploadPolicy.ReadAsync(c, tx, "FOR UPDATE", ct);
        if (current.Version != input.ExpectedVersion)
            return Problem(statusCode: 409, title: "The upload setting changed since it was read. Read it again before choosing.",
                extensions: new Dictionary<string, object?> { ["current"] = Shape(current) });
        // After the row lock, inside the writing transaction: an administrator demoted, disabled, logged out
        // or expired while this waited is refused here, not merely at authentication.
        var caller = HttpContext.Caller();
        if (!await LiveAuthority.AdminAsync(c, tx, caller, ct))
            return Problem(statusCode: 403, title: "Administrator authority is no longer active. The upload setting was not changed.");
        var next = input.Enabled ? "enabled" : "disabled";
        await using (var update = new NpgsqlCommand(
            "UPDATE upload_policy SET state=$1,version=version+1,updated_by=$2,updated_at=clock_timestamp() WHERE singleton", c, tx))
        {
            update.Parameters.AddWithValue(next);
            update.Parameters.AddWithValue(caller.Principal!);
            await update.ExecuteNonQueryAsync(ct);
        }
        await using (var history = new NpgsqlCommand("""
            INSERT INTO upload_policy_changes(version,previous_state,state,changed_by,changed_at)
            SELECT version,$1,state,updated_by,updated_at FROM upload_policy WHERE singleton
            """, c, tx))
        {
            history.Parameters.AddWithValue(current.State);
            await history.ExecuteNonQueryAsync(ct);
        }
        var result = await UploadPolicy.ReadAsync(c, tx, null, ct);
        await tx.CommitAsync(ct);
        return Ok(Shape(result));
    }

    private static object Shape(UploadPolicyState s) => new { s.State, s.Version, s.UpdatedBy, s.UpdatedAt, s.UploadsAllowed };
}
