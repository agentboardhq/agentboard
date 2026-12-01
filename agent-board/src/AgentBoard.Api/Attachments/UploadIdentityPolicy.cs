using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Attachments;

/// <summary>One principal's upload policy as stored (#430). A principal with no row reads as 'inherit', version 0.</summary>
public sealed record IdentityUploadPolicy(string Principal, string Mode, long Version, string? UpdatedBy, DateTime? UpdatedAt);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class IdentityUploadPolicyChange
{
    [JsonRequired, Range(0, long.MaxValue)] public long ExpectedVersion { get; set; }
    [JsonRequired, RegularExpression("^(inherit|allow|deny)$")] public string Mode { get; set; } = "";
}

/// <summary>
/// Per-identity upload policy beneath the board-wide switch (#430; docs/upload-policy-design.md). The answer
/// for an upload is: the board allows uploads AND no principal the upload acts for is 'deny'. 'allow' is
/// recorded but adds nothing while the board switch is the only default.
///
/// <para>WHICH PRINCIPALS: the attachment's owner, and the caller when it is a different named identity. The
/// owner is the one that matters for "cannot be bypassed by a label": the operator's on-behalf upload names
/// an agent as owner and is refused for that agent's 'deny'. The caller matters for a human whose own
/// uploads are denied. The operator itself is not a policy subject -- it is the workspace administrator, and
/// what it can do it can also undo.</para>
///
/// <para>LOCK ORDER: board policy row, then these rows FOR SHARE in principal order, then the identity rows
/// <see cref="UploadAuthority"/> takes. A policy change takes its row FOR UPDATE and then
/// <see cref="LiveAuthority"/>'s account and session rows, which an upload only ever shares, so the two
/// cannot wait on each other in a cycle. Every existing row is locked whatever its mode: a row filtered out
/// by its old mode would not be waited for, and a concurrent change to 'deny' could then commit unseen.</para>
/// </summary>
public static partial class UploadIdentityPolicy
{
    [GeneratedRegex("^(agent:[a-z0-9][a-z0-9-]{0,79}|human:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")]
    public static partial Regex PrincipalShape();

    /// <summary>The principal an attachment owner stands for. Owners are agent ids or `human:` ids (ActorId).</summary>
    public static string OwnerPrincipal(string owner) => owner.StartsWith("human:", StringComparison.Ordinal) ? owner : "agent:" + owner;

    /// <summary>Every principal an upload by <paramref name="caller"/> for <paramref name="owner"/> acts for.</summary>
    public static string[] Subjects(BoardCaller caller, string? owner)
    {
        var subjects = new SortedSet<string>(StringComparer.Ordinal);
        if (owner is not null) subjects.Add(OwnerPrincipal(owner));
        if (!caller.LocalAdminToken && caller.Principal is { } p && PrincipalShape().IsMatch(p)) subjects.Add(p);
        return subjects.ToArray();
    }

    /// <summary>The first denied subject, or null. With <paramref name="lockRows"/>, every existing row for the
    /// subjects is share-locked inside <paramref name="tx"/> first, so the answer is the one the upload commits under.</summary>
    public static async Task<string?> DeniedAsync(NpgsqlConnection c, NpgsqlTransaction? tx, string[] subjects, bool lockRows, CancellationToken ct)
    {
        if (subjects.Length == 0) return null;
        await using var cmd = new NpgsqlCommand(
            "SELECT principal,mode FROM upload_identity_policy WHERE principal = ANY($1) ORDER BY principal" + (lockRows ? " FOR SHARE" : ""), c, tx);
        cmd.Parameters.AddWithValue(subjects);
        string? denied = null;
        await using var r = await cmd.ExecuteReaderAsync(ct);
        // Read every row before deciding: with lockRows the statement has to lock them all, not stop at the first.
        while (await r.ReadAsync(ct))
            if (denied is null && r.GetString(1) == "deny") denied = r.GetString(0);
        return denied;
    }

    public static async Task<IdentityUploadPolicy> ReadAsync(NpgsqlConnection c, NpgsqlTransaction? tx, string principal, bool forUpdate, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand(
            "SELECT mode,version,updated_by,updated_at FROM upload_identity_policy WHERE principal=$1" + (forUpdate ? " FOR UPDATE" : ""), c, tx);
        cmd.Parameters.AddWithValue(principal);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        return await r.ReadAsync(ct)
            ? new(principal, r.GetString(0), r.GetInt64(1), r.GetString(2), r.GetDateTime(3))
            : new(principal, "inherit", 0, null, null);
    }

    public static string Refusal(string principal)
        => $"An administrator has turned uploads off for {principal}. Nothing was uploaded. Existing attachments can still be opened.";
    public const string Reason = "uploads-denied-for-identity";
}

/// <summary>Raised inside the publishing transaction when a subject is denied, so it rolls back with no
/// attachment row and no quota charge.</summary>
public sealed class UploadIdentityDenied(string principal) : Exception
{
    public string Principal { get; } = principal;
}

[ApiController, Route("api/v1/uploads/policy/identities")]
public sealed class UploadIdentityPolicyController(NpgsqlDataSource db) : ControllerBase
{
    /// <summary>The effective answer for one principal, with the reason. Readable by every caller, like the
    /// board switch: whether an upload would be accepted is not a secret, and the UI needs the reason to show.</summary>
    [HttpGet("{principal}")]
    public async Task<IActionResult> Get(string principal, CancellationToken ct)
    {
        if (!UploadIdentityPolicy.PrincipalShape().IsMatch(principal))
            return Problem(statusCode: 400, title: "A principal is agent:<id> or human:<account uuid>.");
        await using var c = await db.OpenConnectionAsync(ct);
        var board = await UploadPolicy.ReadAsync(c, null, null, ct);
        var own = await UploadIdentityPolicy.ReadAsync(c, null, principal, false, ct);
        var (allowed, reason) = !board.UploadsAllowed ? (false, UploadPolicy.Refusal(board).Reason)
            : own.Mode == "deny" ? (false, UploadIdentityPolicy.Reason) : (true, (string?)null);
        return Ok(new { own.Principal, own.Mode, own.Version, own.UpdatedBy, own.UpdatedAt, boardState = board.State, uploadsAllowed = allowed, reason });
    }

    /// <summary>Every principal with a stored policy. Administrators only: it is a list of who was singled out.</summary>
    [HttpGet, AdminOnly]
    public async Task<IReadOnlyList<IdentityUploadPolicy>> List(CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        await using var cmd = new NpgsqlCommand("SELECT principal,mode,version,updated_by,updated_at FROM upload_identity_policy ORDER BY principal", c);
        var items = new List<IdentityUploadPolicy>();
        await using var r = await cmd.ExecuteReaderAsync(ct);
        while (await r.ReadAsync(ct)) items.Add(new(r.GetString(0), r.GetString(1), r.GetInt64(2), r.GetString(3), r.GetDateTime(4)));
        return items;
    }

    /// <summary>
    /// Set one principal's mode. An agent can never reach this -- it is never an administrator -- so no agent
    /// can grant itself uploads. A principal need not exist yet: denying a name before an agent is created
    /// under it is a deliberate way to keep it from ever uploading.
    /// </summary>
    [HttpPut("{principal}"), AdminOnly]
    public async Task<IActionResult> Put(string principal, IdentityUploadPolicyChange input, CancellationToken ct)
    {
        if (!UploadIdentityPolicy.PrincipalShape().IsMatch(principal))
            return Problem(statusCode: 400, title: "A principal is agent:<id> or human:<account uuid>.");
        await using var c = await db.OpenConnectionAsync(ct);
        await using var tx = await c.BeginTransactionAsync(ct);
        // A principal with no row has nothing to lock, so two first writes would both read version 0. The
        // advisory key closes that gap: every writer for this principal queues here, then takes the row.
        await using (var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", c, tx))
        {
            gate.Parameters.AddWithValue("upload-identity-policy:" + principal);
            await gate.ExecuteNonQueryAsync(ct);
        }
        var current = await UploadIdentityPolicy.ReadAsync(c, tx, principal, true, ct);
        if (current.Version != input.ExpectedVersion)
            return Problem(statusCode: 409, title: "This principal's upload setting changed since it was read. Read it again before choosing.",
                extensions: new Dictionary<string, object?> { ["current"] = current });
        // After the waits, inside the writing transaction (#531): a demoted or logged-out administrator is
        // refused here, not merely at authentication.
        var caller = HttpContext.Caller();
        if (!await LiveAuthority.AdminAsync(c, tx, caller, ct))
            return Problem(statusCode: 403, title: "Administrator authority is no longer active. The upload setting was not changed.");
        await using (var write = new NpgsqlCommand("""
            INSERT INTO upload_identity_policy(principal,mode,version,updated_by,updated_at) VALUES ($1,$2,1,$3,clock_timestamp())
            ON CONFLICT (principal) DO UPDATE SET mode=excluded.mode, version=upload_identity_policy.version+1,
                updated_by=excluded.updated_by, updated_at=excluded.updated_at
            """, c, tx))
        {
            write.Parameters.AddWithValue(principal);
            write.Parameters.AddWithValue(input.Mode);
            write.Parameters.AddWithValue(caller.Principal!);
            await write.ExecuteNonQueryAsync(ct);
        }
        await using (var history = new NpgsqlCommand("""
            INSERT INTO upload_identity_policy_changes(principal,version,previous_mode,mode,changed_by,changed_at)
            SELECT principal,version,$2,mode,updated_by,updated_at FROM upload_identity_policy WHERE principal=$1
            """, c, tx))
        {
            history.Parameters.AddWithValue(principal);
            history.Parameters.AddWithValue(current.Mode);
            await history.ExecuteNonQueryAsync(ct);
        }
        var result = await UploadIdentityPolicy.ReadAsync(c, tx, principal, false, ct);
        await tx.CommitAsync(ct);
        return Ok(result);
    }
}
