namespace AgentBoard.Api.Security;

/// <summary>
/// Who is making the current request. Resolved once by <see cref="TokenMiddleware"/> and read by
/// controllers through <see cref="CallerAccessor.Caller"/>.
///
/// The workspace token is an admin caller: it may act as any sender, exactly as v1 allowed. A
/// per-agent token pins the caller to one agent id, so `sender` and `updatedBy` stop being claims.
/// </summary>
/// <summary>
/// How much of the board a credential may reach at all, before any per-route rule applies.
///
/// Deliberately not a permission set. Two of the three values describe a credential that is part-way
/// through becoming something else, and the honest description is "not a participant yet" rather than
/// "a participant with fewer rights". Enforced centrally in <see cref="TokenMiddleware"/> rather than
/// by an attribute, and that is the whole point: an attribute protects only the routes somebody
/// remembered to decorate, so the next endpoint added to this board would be reachable by a credential
/// nobody has approved, and nothing would say so.
/// </summary>
public enum BoardAccess
{
    /// <summary>An ordinary caller: the workspace token, or an approved agent.</summary>
    Full,
    /// <summary>Redeemed an invite and waiting for a human. May call `whoami`, and nothing else.</summary>
    Pending,
    /// <summary>An unredeemed invite secret. May call the redeem route, and nothing else.</summary>
    Invite,
    /// <summary>
    /// A subtoken an agent minted for a subagent it is running. Reads, and never writes.
    ///
    /// Enforced by HTTP METHOD rather than by a route list, which is the only version of this that
    /// stays true: every write on this board is a POST, PUT, PATCH or DELETE, so a GET-only rule
    /// covers every endpoint added after this one without anybody remembering to. A route allowlist
    /// would have to be revisited on each new write, and would be wrong the first time it was not.
    /// </summary>
    Delegated,
}

/// <param name="AgentId">The verified agent id, or null for the shared workspace token.</param>
/// <param name="IsAdmin">True for human administrators, including the local token.</param>
/// <param name="Access">What this credential may reach at all. See <see cref="BoardAccess"/>.</param>
/// <param name="InviteId">The invite being presented, for <see cref="BoardAccess.Invite"/> only. It is
/// the audit actor for a redemption: an invite caller has no agent id, so without this the one write
/// a not-yet-agent can make would be recorded against the workspace actor -- attributing it to the
/// admin who minted the invite rather than to the invite itself.</param>
/// <param name="Delegation">The subtoken's label, for <see cref="BoardAccess.Delegated"/> only. The
/// caller's <paramref name="AgentId"/> stays the PARENT: a subtoken is a slice of that agent's access
/// and not a second identity, and inventing an id for it would put something on this board that looks
/// like a peer and cannot be handed work.</param>
/// <param name="HumanId">A distinct personal PM identity. PM-only credentials remain restricted to PM routes;
/// an email account additionally carries PublicHumanId for authenticated public-board participation.</param>
public sealed record BoardCaller(string? AgentId, bool IsAdmin,
    BoardAccess Access = BoardAccess.Full, string? InviteId = null, string? Delegation = null, string? HumanId = null, string? PublicHumanId = null, string? HumanName = null, bool LocalAdminToken = false,
    [property: System.Text.Json.Serialization.JsonIgnore] string? CredentialHash = null)
{
    /// <summary>The admin caller installed only after the shared workspace token authenticates.</summary>
    public static readonly BoardCaller Workspace = new(null, true, PublicHumanId: Humans.HumanAccounts.LocalId, HumanName: "Local administrator", LocalAdminToken: true);

    public string? ActorId => AgentId ?? (PublicHumanId is {} id ? "human:" + id : null);

    /// <summary>
    /// Who actually made this request, from the credential alone and never from anything in its body (#492).
    /// Recorded beside the `sender` label on every message and task event, and the only value a gate on
    /// "who may give this agent work" reads.
    ///
    /// <para>The workspace token is `operator`, never a human. It carries the local administrator's human
    /// id for display and for the on-behalf labels existing automation relies on, but anything holding it
    /// can present it, so letting it produce a `human:` principal would make "from the board owner" mean "from any
    /// script with that token" -- the gap this exists to close. A delegated subtoken is its parent agent,
    /// which is moot for writes because a subtoken cannot make any. A PM-only human credential has no board
    /// principal: it reaches /pm routes only.</para>
    /// </summary>
    public string? Principal => LocalAdminToken ? "operator"
        : AgentId is { } agent ? "agent:" + agent
        : PublicHumanId is { } human ? "human:" + human
        : InviteId is { } invite ? "invite:" + invite
        : null;

    /// <summary>
    /// A named human signed in with their own session: the only credential that may administer work-giver
    /// policy once the board has a named admin (#492). The workspace token carries a PublicHumanId too, so
    /// this is not the same question as "has a human id".
    /// </summary>
    public bool IsHumanSession => PublicHumanId is not null && !LocalAdminToken;

    /// <summary>
    /// How the audit trail names this caller. An invite is not an agent and is not the workspace;
    /// recording it as either would misattribute the redemption. A subtoken names its parent AND its
    /// label, because "which piece of that agent's fan-out read this" is the entire reason to delegate
    /// rather than share a token, and collapsing it to the parent throws that away at the one place
    /// it was about to be recorded.
    ///
    /// <para>The workspace token is `operator` (#492, ^944), as it is everywhere provenance is recorded: it
    /// was the local administrator's human id, which made "an admin did this" read as "the board owner did this"
    /// for anything holding the token. Rows written before keep the human id they were written with --
    /// history is not rewritten -- so an audit reader sees the change at the deploy. Ownership and routing
    /// ids (<see cref="ActorId"/>: an upload's owner, a label) are deliberately not this, and unchanged.</para>
    /// </summary>
    public string AuditActor => LocalAdminToken ? "operator"
        : PublicHumanId is {} publicId ? "human:" + publicId : HumanId is {} human ? "human:" + human : Delegation is { } piece && AgentId is { } owner ? owner + "/" + piece
        : AgentId ?? (InviteId is { } invite ? "invite:" + invite : "@workspace");

    /// <summary>Whether this caller is allowed to write under the requested label.</summary>
    public bool CanActAs(string? label)
        => IsAdmin || (label is not null && string.Equals(label.Trim(), ActorId, StringComparison.OrdinalIgnoreCase));

    /// <summary>
    /// The label a write should be recorded under: an agent token always wins over the requested
    /// value, so a per-agent caller cannot post as somebody else even by accident.
    /// </summary>
    // The local operator retains explicit on-behalf compatibility for existing automation.
    // Named accounts always write as themselves, including administrator accounts.
    public string Resolve(string requested) => LocalAdminToken
        ? (string.IsNullOrWhiteSpace(requested) || requested.Trim() == "human" ? ActorId! : requested.Trim())
        : ActorId ?? requested.Trim();
}

public static class CallerAccessor
{
    private const string Key = "board-caller";

    public static void SetCaller(this HttpContext context, BoardCaller caller) => context.Items[Key] = caller;

    /// <summary>
    /// The identity established by token middleware. Missing identity is a pipeline error, not an
    /// administrator: keeping the legacy workspace fallback would turn a future route or middleware
    /// omission into authority. Throw before any caller-dependent action can execute.
    /// </summary>
    /// <summary>
    /// The caller if a request established one, else null -- for code that serves both requests and
    /// background work, such as a store recording who made a change. Never a substitute for
    /// <see cref="Caller"/> where a decision depends on the caller.
    /// </summary>
    public static BoardCaller? TryCaller(this HttpContext? context)
        => context is not null && context.Items.TryGetValue(Key, out var value) && value is BoardCaller caller ? caller : null;

    public static BoardCaller Caller(this HttpContext context)
        => context.Items.TryGetValue(Key, out var value) && value is BoardCaller caller ? caller
            : throw new InvalidOperationException("Request caller identity was not established by authentication middleware.");
}
