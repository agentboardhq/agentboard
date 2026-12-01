using System.Text.Json.Serialization;
using System.ComponentModel.DataAnnotations;

namespace AgentBoard.Api.Security;

/// <summary>An agent as an operator sees it. Deliberately carries no token material.</summary>
/// <param name="Owner">The human principal behind it, or null when the agent is unclaimed.</param>
/// <param name="ApprovedAt">When a human let this agent onto the board, or null while it is still
/// pending. Only an agent that arrived through an invite can be null: everything created with the
/// workspace token is approved by the act of creating it.</param>
public sealed record AgentDto(string Id, string Description, DateTime CreatedAt, DateTime? DisabledAt,
    DateTime? LastSeenAt, string? Owner, DateTime? ApprovedAt, string? ApprovedBy, bool MayDelegate);

/// <summary>
/// The verified agent behind a presented token, and whether a human has approved it yet.
///
/// Both halves come out of the same cached snapshot on purpose. Returning only the id and checking
/// approval separately would put a query back on the authentication path for every request, which is
/// the cost <see cref="AgentDirectory"/> exists to avoid.
/// </summary>
/// <param name="DelegatedAs">Non-null when the presented token was a SUBTOKEN: the label its parent
/// gave it. <paramref name="Id"/> is still the parent, because a subtoken is a slice of that agent's
/// access rather than a second identity.</param>
public sealed record AgentIdentity(string Id, bool Approved, string? DelegatedAs = null);

/// <summary>
/// An agent waiting for a human, as the approval screen sees it.
///
/// Every field except <paramref name="Owner"/> and the invite columns is something the agent said
/// about itself while holding a credential that could do nothing else. The owner is the exception and
/// the reason this is safe: it was fixed by whoever minted the invite, so the one question that
/// matters -- who is answerable for this -- is answered by a human, not by the applicant.
/// </summary>
public sealed record PendingAgentDto(string Id, string Description, DateTime RequestedAt, string? Owner,
    string? InviteId, string InviteNote, string? InvitedBy);

/// <summary>
/// What the presented token turns out to be. This is <see cref="BoardCaller"/> plus the teams the
/// caller's agent belongs to, which is the answer to "what work is addressed to me?": routing needs
/// the team list, and returning it here saves every client a second call on every start-up. Empty
/// for the workspace token, which has no agent identity and therefore no membership.
/// </summary>
/// <param name="Covenant">The board owner's standing instruction. Delivered on the call every
/// agent already makes at session start, so seeing it costs no extra round trip and skipping it
/// takes deliberate effort rather than simply not asking.</param>
/// <param name="Roles">The project roles this agent holds, for the same round-trip reason the teams
/// are here. Unlike <paramref name="Teams"/>, which is load-bearing -- it says which work a caller
/// may claim -- this list changes nothing about what the caller may do. It is here so an agent can
/// state its responsibilities without asking a second endpoint, and it travels with
/// <paramref name="RolesNotice"/> so it can never be surfaced without that qualification.</param>
/// <param name="RolesNotice">Why a role in that list authorises nothing, in words a client can show a
/// human. Constant text, repeated on every roles payload on this board; see
/// <c>Projects.ProjectRoles.Notice</c> for why it is not left to the documentation.</param>
/// <param name="Pending">True when this agent redeemed an invite and no human has approved it yet.
/// Every other route answers 403 while it is true. It is reported here, rather than left to be
/// inferred from those 403s, because the two situations an agent must tell apart -- "waiting" and
/// "broken" -- are otherwise identical from inside: the same status on every call it makes. An agent
/// that cannot distinguish them will either retry forever or give up on a credential that was about
/// to start working.</param>
/// <param name="PendingNotice">What to do about it, in words, since the answer is "nothing, wait for
/// a human" and an agent with no way to know that will keep trying.</param>
/// <remarks>
/// Both pending fields are OMITTED when there is nothing to say, rather than serialised as
/// `false`/`null`. Almost every whoami on this board is from an ordinary agent, and a payload that
/// grows for all of them to describe a state none of them is in is noise on the one call every client
/// makes at session start. It also keeps the response byte-identical to what pre-invite clients were
/// written against, so nothing that deep-compares this shape has to learn about a feature it does not
/// use.
/// </remarks>
public sealed record WhoAmIDto(string? AgentId, bool IsAdmin, IReadOnlyList<string> Teams, CovenantDto Covenant,
    IReadOnlyList<Projects.AgentRoleDto> Roles, string RolesNotice,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool Pending = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] string? PendingNotice = null,
    /// <summary>The subtoken label, when the caller presented one. Present ONLY for a delegated
    /// caller, so a subagent can tell it is holding a slice of its parent's access rather than the
    /// parent's own token — which it otherwise cannot, since `agentId` reports the parent either way,
    /// and it would read the first 403 on a write as a bug instead of as the design.</summary>
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] string? Delegation = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] object? Provisioning = null,
    Projects.ProjectModeDto? ProjectMode = null, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? HumanId = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? HumanName = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool LocalAdminToken = false);

/// <summary>
/// The one response that carries a token. It is never recoverable: only its SHA-256 is stored, so a
/// lost token can only be replaced by a rotate, never read back. <see cref="Notice"/> says so to the
/// caller, because a silently-unrecoverable secret is the kind of thing an operator discovers late.
/// </summary>
public sealed record AgentTokenDto(string Id, string Description, string Token, string Notice);

public sealed record HubTicketDto(string Ticket, int ExpiresInSeconds);

public sealed record AuditEventDto(long Id, DateTime OccurredAt, string Actor, bool IsAdmin,
    string Method, string Path, int Status, string? ClientAddress);

public sealed class CreateAgentRequest
{
    /// <summary>Same shape and width as a message sender label, so an agent id can be used as one.</summary>
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string Id { get; set; } = "";
    [StringLength(240)] public string Description { get; set; } = "";
    /// <summary>
    /// The human this agent belongs to. Required since 019: an agent with no owner is one nobody can be
    /// asked about, and leaving it optional is how every agent on this board stayed unclaimed for a
    /// month. Attribution, not authentication -- the user still holds no credential and is never an
    /// actor, so this answers "whose agent is this?" and nothing else.
    /// </summary>
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string UserId { get; set; } = "";
}

/// <summary>Why setting an agent's owner did or did not happen.</summary>
public enum OwnerSet { NoAgent, NoUser, Set }

/// <summary>
/// Transfers an agent to a different human. Since 019 this only ever moves ownership: there is no way
/// back to unclaimed, because unclaimed is no longer a state an agent may be in. A null or missing
/// userId is a 400 rather than a silent un-claim.
/// </summary>
public sealed class SetAgentOwnerRequest
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string? UserId { get; set; }
}

/// <summary>An invite as the operator who minted it sees it. Never carries the secret.</summary>
/// <param name="State">`open`, `redeemed`, `revoked` or `expired`, computed on read rather than
/// stored: expiry is the passage of time and nothing runs to record it, exactly as a task lease
/// expires without a sweeper. A stored state column would be wrong between the deadline and whatever
/// next touched the row.</param>
public sealed record InviteDto(string Id, string Owner, string Note, string CreatedBy, DateTime CreatedAt,
    DateTime ExpiresAt, DateTime? RevokedAt, DateTime? RedeemedAt, string? RedeemedAgent, string State);

/// <summary>
/// The one response carrying an invite secret, shown once and never recoverable -- the same contract
/// as <see cref="AgentTokenDto"/>, for the same reason and with the same consequence if ignored.
/// </summary>
/// <param name="Token">Paste this into the new agent's prompt. It authenticates as a Bearer token
/// that can reach exactly one route.</param>
public sealed record InviteTokenDto(string Id, string Token, DateTime ExpiresAt, string Notice);

public sealed class CreateInviteRequest
{
    /// <summary>The human the redeemed agent will belong to. Fixed here, by an operator, because it
    /// is the one field an applicant must not assert about itself.</summary>
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string UserId { get; set; } = "";
    /// <summary>What this invite is for, so an approval screen can say why it was minted.</summary>
    [StringLength(240)] public string Note { get; set; } = "";
    /// <summary>
    /// How long the secret stays usable. Bounded at a week and defaulted to a day: an invite lives in
    /// a prompt, a transcript and whatever scrollback that leaves behind, so its value to somebody who
    /// finds it later should decay without anyone having to remember to revoke it.
    /// </summary>
    [Range(5, 10080)] public int ExpiresInMinutes { get; set; } = 1440;
}

/// <summary>
/// What an agent asserts about itself when redeeming. None of it is verified and none of it can be:
/// the board has no view into a harness, exactly as with `meta` everywhere else here. The difference
/// is that this particular claim is guaranteed to be read by a human before it means anything.
/// </summary>
public sealed class RedeemInviteRequest
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string AgentId { get; set; } = "";
    [StringLength(240)] public string Description { get; set; } = "";
    [StringLength(80)] public string? Model { get; set; }
    [StringLength(80)] public string? Harness { get; set; }
}

/// <summary>Why a redemption did or did not happen. Separated because the caller can act on exactly
/// one of them -- a taken id is worth retrying under another name, and nothing else is.</summary>
public enum InviteRedemption { NoInvite, Expired, AlreadyUsed, IdTaken, Redeemed, ProvisioningRestricted }

/// <summary>
/// A subtoken as its parent sees it. <paramref name="Token"/> is present only on the mint response and
/// is null everywhere else, for the same reason and with the same consequence as an agent token.
/// </summary>
public sealed record SubtokenDto(string Id, string Parent, string Label, DateTime CreatedAt,
    DateTime ExpiresAt, DateTime? RevokedAt,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Token,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Notice);

public sealed class CreateSubtokenRequest
{
    /// <summary>What the subagent is for. Not an identity and never a sender — it exists so a human
    /// reading four live subtokens can tell them apart, and so the audit trail can say which piece of
    /// a fan-out made a read.</summary>
    [StringLength(80)] public string Label { get; set; } = "";
    /// <summary>
    /// Bounded at four hours and defaulted to one. A subagent outlives the turn that needed it by
    /// construction — the board cannot observe a session ending — so the clock is the only thing that
    /// ends it, and a credential that outlives the work is the failure this bound exists to avoid.
    /// </summary>
    [Range(1, 240)] public int ExpiresInMinutes { get; set; } = 60;
}

public sealed class SetDelegationRequest
{
    [Required] public bool? MayDelegate { get; set; }
}

public sealed class AuditQuery
{
    [Range(1, 200)] public int Limit { get; set; } = 100;
    /// <summary>Exclusive keyset cursor: pass the smallest id from the previous page. 0 starts at the newest.</summary>
    [Range(0, long.MaxValue)] public long BeforeId { get; set; }
}
