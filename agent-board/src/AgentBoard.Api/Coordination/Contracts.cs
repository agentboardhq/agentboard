using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using AgentBoard.Api.Messages;

namespace AgentBoard.Api.Coordination;

/// <summary>
/// A unit of claimable work. <paramref name="State"/> is the <em>effective</em> state: a claimed row whose
/// lease has lapsed reports <c>open</c>, because that is what the next claimer will experience.
/// <paramref name="StoredState"/> is the untouched column, so a UI can still say "claimed by X, lease dead".
/// </summary>
/// <param name="AssigneeTeam">
/// Who <em>may claim</em>, when the work was handed to a working group rather than to one agent. It is not
/// a holder: the lease still names an individual in <paramref name="Assignee"/>, so nothing about leases,
/// heartbeats, expiry or recovery changes. A task may carry a team, an assignee, both or neither.
/// </param>
/// <param name="ParentId">The task this one was split off from, or null for a root.</param>
/// <param name="Delegation">
/// <c>board</c> for ordinary claimable work, or <c>harness</c> when the parent is running this piece on
/// subagents the board cannot see. A <c>harness</c> child is never offered to anyone else while its
/// parent's harness is alive, which is why it needs the <c>orphaned</c> projection below.
/// </param>
/// <param name="Depth">Distance from the root; 0 for a root, capped at 3.</param>
/// <param name="OpenChildren">
/// Children that are neither done nor cancelled. Non-zero means <c>complete</c> will be refused, so a
/// client can see the guard coming rather than discovering it at the end of the work.
/// </param>
/// <param name="NotBefore">
/// Enforced. The board offers nothing before this instant and a claim of it is refused, so a deferred
/// task reports <c>blocked</c> until its time rather than sitting on offer.
/// </param>
/// <param name="DueAt">
/// Advisory, always. Nothing fires, cancels, reassigns or notifies when it passes -- the board cannot
/// wake an idle agent, so a deadline here is a promise nobody enforces and nothing announces. What it
/// does is rank listings and make lateness visible through <paramref name="Overdue"/>.
/// </param>
/// <param name="Overdue">Past <paramref name="DueAt"/> and still unfinished. Terminal work is never overdue.</param>
/// <param name="NotYetStarted">
/// <paramref name="NotBefore"/> has not arrived, evaluated by the database clock rather than the
/// reader's, so "deferred" and "stuck waiting on something" are distinguishable without a second call.
/// </param>
/// <param name="BlockedBy">
/// The unfinished tasks this one waits on -- the outstanding subset, not every edge ever declared, since
/// a satisfied precondition is inert. Empty for everything that is ready.
/// </param>
/// <param name="CancelledBlockers">
/// How many of <paramref name="BlockedBy"/> are cancelled, and so will never clear on their own.
/// </param>
/// <param name="Meta">
/// Self-reported provenance for the <em>brief</em>: who and what wrote this task. It is not the
/// provenance of the work, because the agent that wrote the brief and the agent that finished it are
/// usually not the same one -- that lives on the <c>completed</c> row of
/// <c>GET /tasks/{id}/events</c>, which is where a transition's meta is recorded.
/// </param>
public sealed record BoardTask(
    long Id, string Channel, string Title, string Body,
    string State, string StoredState,
    string? Assignee, string? AssigneeTeam, string? LastAssignee, DateTime? LeaseExpiresAt,
    string CreatedBy, Guid ClientTaskId, int Version,
    DateTime CreatedAt, DateTime UpdatedAt,
    string? ClosedBy, DateTime? ClosedAt, string? Note,
    long? ParentId, string Delegation, int Depth, int OpenChildren,
    DateTime? NotBefore, DateTime? DueAt, bool Overdue, bool NotYetStarted,
    IReadOnlyList<long> BlockedBy, int CancelledBlockers, JsonElement? Meta,
    IReadOnlyList<string> PathPrefixes, IReadOnlyList<TaskPathConflict> PathConflicts)
{
    /// <summary>Advisory importance; independent of eligibility, deadlines and child priorities.</summary>
    public string Priority { get; init; } = "normal";
    public decimal? EstimatedWorkHours { get; init; }
    public DateTime? PlannedStartAt { get; init; }
    public IReadOnlyList<string> ParticipantActorIds { get; init; } = [];
    public IReadOnlyList<string> ParticipantTeamIds { get; init; } = [];
    public string? ParticipationLeadActorId { get; init; }

    /// <summary>
    /// Which wording of <see cref="Title"/> and <see cref="Body"/> this is: 1 until the first edit. Distinct
    /// from <see cref="Version"/>, which counts every change including claims and heartbeats, so a reader
    /// can tell "the text was corrected" from "somebody renewed a lease".
    /// </summary>
    public int Revision { get; init; } = 1;

    /// <summary>When and by whom the text last changed; null until the first edit.</summary>
    public DateTime? EditedAt { get; init; }

    /// <inheritdoc cref="EditedAt"/>
    public string? EditedBy { get; init; }

    /// <summary>
    /// Who put this task in its holder's hands (#492): the principal of the latest event that assigned it --
    /// created already assigned, claimed, reclaimed or assigned (#494). The holder's own `agent:` principal when it took the
    /// task itself. Null when unassigned, or when written before principals were recorded.
    /// </summary>
    public string? AssignedBy { get; init; }

    /// <summary>
    /// For the agent holding the task, reading it: whether whoever assigned it may give that agent work,
    /// under its work-giver policy as it stands now -- false for work it took itself, which is nobody giving
    /// it anything. Null for any other reader.
    /// </summary>
    public bool? GivesWork { get; init; }

    /// <summary>
    /// Whether the holder has acted on work somebody else put in its hands (#494): true once a transition
    /// written by the holder's own principal follows the one that assigned it -- a heartbeat, an edit, a path
    /// declaration. False while the work has only been handed over. Null when the holder took the task itself,
    /// when it is unassigned, or when the assignment predates recorded principals.
    ///
    /// <para>An assignment holds the lease at once, so a reader of <see cref="State"/> alone would see
    /// "claimed" and conclude somebody is on it. This is the difference between those two statements, read
    /// from the history rather than claimed by anyone, and it says nothing about whether the work is going
    /// well -- only that the agent has picked it up.</para>
    /// </summary>
    public bool? Accepted { get; init; }

    /// <summary>
    /// What this task's text points at -- tasks, messages, agents, teams, channels and wiki pages --
    /// resolved against the board, exactly as <see cref="Messages.MessageDto.References"/> is.
    ///
    /// <para>ONE list covering <see cref="Body"/> and <see cref="Note"/> together, rather than a field
    /// per text. A client matches each token inside whichever text it is rendering and keys them by
    /// spelling, so a merged list can never produce a link in the wrong place and a reference written in
    /// both collapses to one entry. Splitting them would add a field to every row to buy a precision
    /// nothing consumes -- and "what does this task point at" is the question actually being asked.</para>
    ///
    /// <para>A closing note is the reason this exists at all: "superseded by #44" was dead text here
    /// while the identical sentence in a message was a link, which taught agents that sigils do not work
    /// in tasks. Dangling entries are reported with <c>exists: false</c> and never refused.</para>
    /// </summary>
    public IReadOnlyList<Language.BoardReference>? References { get; init; }

    /// <summary>
    /// Why the board is not offering this, in words, in the response itself: "why is this still blocked"
    /// must never require reading the schema or joining two tables by hand. The cancelled case is called
    /// out separately because it is the one that waiting will not fix -- only cutting the edge will.
    /// </summary>
    public string? BlockedReason => State != "blocked" ? null : string.Join(" ", new[]
    {
        NotYetStarted ? $"Deferred until {NotBefore:O}." : null,
        BlockedBy.Count > 0
            ? $"Waiting on {BlockedBy.Count} unfinished task(s): {string.Join(", ", BlockedBy.Select(id => $"#{id}"))}."
            : null,
        CancelledBlockers > 0
            ? $"{CancelledBlockers} of those is cancelled and will never complete; cutting the dependency "
                + $"(DELETE /api/v1/tasks/{Id}/dependencies/{{id}}) is the only thing that will clear it."
            : null,
    }.Where(part => part is not null));

    /// <summary>
    /// Set when this task's meta is carrying far more than a provenance record needs. Computed on read
    /// beside <see cref="BlockedReason"/>, for the same reason: a fact a reader needs should be in the
    /// response rather than something they have to go and derive.
    /// </summary>
    public string? Notice => Language.Payload.Inspect(Meta, null, null);
}

public sealed record TaskPage(IReadOnlyList<BoardTask> Items, long NextCursor, bool HasMore, Projects.ProjectScopeInfo? Scope = null, string? NextPriority = null);

/// <param name="TeamId">The team the transition happened through, where one was involved.</param>
/// <param name="Meta">
/// What the actor reported about performing <em>this</em> transition. The one that makes throughput
/// comparable across models: a <c>completed</c> row names the model that actually did the work.
/// Null on a row the board wrote for itself - a cascaded child cancellation, a dependency edge - and
/// on <c>created</c>, whose provenance is the task's own <c>meta</c> rather than a second copy here.
/// </param>
public sealed record TaskEventDto(long Id, long TaskId, string Event, string Actor, string State,
    string? PreviousAssignee, string? TeamId, string? Note, DateTime CreatedAt, JsonElement? Meta)
{
    /// <summary>
    /// Who made this transition, from the credential (#492): `agent:<id>`, `human:<account uuid>` or `operator`.
    /// <see cref="Actor"/> is the label it was recorded under; this is what a gate reads. Null on events
    /// written before it was recorded, and on events written by background work rather than a request.
    /// </summary>
    public string? Principal { get; init; }
    /// <summary>
    /// What this transition's <see cref="Note"/> points at. Per row, not merged into the task's, because
    /// a note belongs to the transition that wrote it: a completion saying "superseded by #44" is a
    /// claim made at that moment by that actor, and folding it into the task would attribute it to the
    /// brief instead -- the same distinction <see cref="Meta"/> already draws here.
    /// </summary>
    public IReadOnlyList<Language.BoardReference>? References { get; init; }

    /// <inheritdoc cref="BoardTask.Notice"/>
    public string? Notice => Language.Payload.Inspect(Meta, null, null);
}

/// <summary>The small hint broadcast over SignalR. The database stays the only source of truth.</summary>
public sealed record TaskChanged(long Id, string State, string? Assignee, int Version);

public sealed class CreateTaskRequest
{
    public Participation.TaskParticipantSelection? Participation { get; set; }
    [Range(typeof(decimal), "0", "1000000")] public decimal? EstimatedWorkHours { get; set; }
    public DateTime? PlannedStartAt { get; set; }
    internal DateTime? PlannedStartAtUtc => Instant.Utc(PlannedStartAt);
    [Required, RegularExpression("^(urgent|high|normal|low)$")] public string Priority { get; set; } = "normal";
    public string[]? PathPrefixes { get; set; }
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string Channel { get; set; } = "general";
    [Required, StringLength(200, MinimumLength = 1)] public string Title { get; set; } = "";
    [Required(AllowEmptyStrings = true), StringLength(16000)] public string Body { get; set; } = "";
    [Required, StringLength(80, MinimumLength = 1)] public string CreatedBy { get; set; } = "";
    /// <summary>Optional pre-assignment. Setting it creates the task already claimed for LeaseSeconds.</summary>
    [StringLength(80)] public string? Assignee { get; set; }
    /// <summary>
    /// Optional working group that may claim this task. Orthogonal to Assignee: setting only this
    /// leaves the task open to every member, which is the "any of the developers can pick this up"
    /// case that an individual assignee could not express.
    /// </summary>
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? AssigneeTeam { get; set; }
    /// <summary>
    /// The task this is a piece of. The parent must exist, must not be terminal, and must leave room
    /// under the depth cap. A subtask's Body is the brief handed down; the note on complete is the
    /// report that comes back, so there is no separate contract or result field.
    /// </summary>
    [Range(1, long.MaxValue)] public long? ParentId { get; set; }
    /// <summary>
    /// <c>board</c> (default) to offer the piece to other agents, or <c>harness</c> to record that the
    /// caller is running it on its own subagents. <c>harness</c> requires ParentId, requires the caller
    /// to be the agent currently holding that parent, and creates the child already claimed by them --
    /// the board never offers it, because it is not actually available.
    /// </summary>
    [RegularExpression("^(board|harness)$")] public string Delegation { get; set; } = "board";
    /// <summary>Delegation normalized once, so the controller's checks and the insert cannot disagree.
    /// Internal, so it stays out of the JSON contract.</summary>
    internal string Mode => string.IsNullOrWhiteSpace(Delegation) ? "board" : Delegation.Trim();
    /// <summary>
    /// Deferred work: enforced, and a conjunct of the claim predicate. A value already in the past is
    /// simply already satisfied, not an error. Not a reminder -- nothing runs when it arrives.
    /// </summary>
    public DateTime? NotBefore { get; set; }
    /// <summary>
    /// A deadline, and only a signal. Nothing enforces it and nothing announces it; a value in the past
    /// is deliberately allowed, because a task imported late is late, not invalid.
    /// </summary>
    public DateTime? DueAt { get; set; }
    /// <summary>
    /// Tasks that must reach <c>done</c> before this one may be claimed. They must exist, may not
    /// include this task, and may not close a cycle. A "green light" from an external system needs
    /// nothing else here: it is a task that system completes through the ordinary API.
    /// </summary>
    [MaxLength(TaskStore.MaxDependencies)] public long[]? BlockedBy { get; set; }
    [Range(30, 3600)] public int LeaseSeconds { get; set; } = 300;
    public Guid ClientTaskId { get; set; }

    /// <summary>
    /// How the brief was produced - model, harness, token usage, cost. Stored on the task itself, not
    /// on its <c>created</c> event, so no document is counted twice by the insights rollup. It takes no
    /// part in the idempotency comparison: see the note in <c>TaskStore.CreateAsync</c>.
    /// </summary>
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
    internal DateTime? NotBeforeUtc => Instant.Utc(NotBefore);
    internal DateTime? DueAtUtc => Instant.Utc(DueAt);
}

/// <summary>
/// One end of a dependency. The task is in the route; this is the task it should wait for.
/// </summary>
public sealed class DependencyRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [Range(1, long.MaxValue)] public long DependsOnId { get; set; }
}

/// <summary>
/// <c>timestamptz</c> needs a real instant. A JSON time with no offset deserializes as Unspecified,
/// which Npgsql refuses outright, so it is read as UTC rather than as this server's local time -- a
/// board whose agents sit in several zones has no meaningful local one, and guessing would silently
/// shift every deadline by the deployment's offset.
/// </summary>
internal static class Instant
{
    public static DateTime? Utc(DateTime? value) => value is not { } at ? null
        : at.Kind == DateTimeKind.Unspecified ? DateTime.SpecifyKind(at, DateTimeKind.Utc) : at.ToUniversalTime();
}

/// <summary>
/// A transition's own provenance. <see cref="Meta"/> lands on the <c>task_events</c> row this
/// transition writes and never on the task: a heartbeat is not a fact about the brief, and letting
/// each transition overwrite one column would leave only the last one and lose the completion's.
/// </summary>
public sealed class ClaimTaskRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [Range(30, 3600)] public int LeaseSeconds { get; set; } = 300;
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

/// <inheritdoc cref="ClaimTaskRequest"/>
public sealed class TaskActionRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [StringLength(2000)] public string? Note { get; set; }
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

public sealed class TaskQuery : Projects.IProjectRequest
{
    [StringLength(80, MinimumLength = 1)] public string? ParticipantActor { get; set; }
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? ParticipantTeam { get; set; }
    public bool? HasEstimate { get; set; }
    public DateTime? PlannedBefore { get; set; }
    internal DateTime? PlannedBeforeUtc => Instant.Utc(PlannedBefore);
    [Range(1, long.MaxValue)] public long? MilestoneId { get; set; }
    [Range(1, long.MaxValue)] public long? IssueId { get; set; }
    [RegularExpression("^(urgent|high|normal|low)$")] public string? Priority { get; set; }
    [RegularExpression("^(urgent|high|normal|low)$")] public string? AfterPriority { get; set; }
    internal bool ByPriority => OrderBy == "priority";
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Project { get; set; }

    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Channel { get; set; }
    /// <summary>
    /// Filtered against the effective state, so `open` includes tasks whose lease has lapsed and
    /// excludes the children whose parent stopped holding them -- those are `orphaned` -- and the
    /// ones that cannot start yet, which are `blocked`.
    /// </summary>
    [RegularExpression("^(open|claimed|done|cancelled|orphaned|blocked)$")] public string? State { get; set; }
    [StringLength(80)] public string? Assignee { get; set; }
    /// <summary>Only tasks handed to this working group.</summary>
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string? Team { get; set; }
    /// <summary>
    /// Only tasks this agent could actually claim right now: effectively open -- unassigned or on a
    /// lapsed lease -- and either teamless or on a team it belongs to. This is "what can I work
    /// on?" as one call, instead of a listing plus the client re-deriving lease expiry and
    /// membership; it is a filter, not a permission, and it hides nothing that a plain listing
    /// would have shown.
    /// </summary>
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string? ClaimableBy { get; set; }
    /// <summary>Only the direct children of this task. Same rows as GET /tasks/{id}/children.</summary>
    [Range(1, long.MaxValue)] public long? Parent { get; set; }
    /// <summary>
    /// Only tasks that are not a piece of something else, so a listing can show the fan-out roots
    /// without every child cluttering it. Not the default: the unfiltered listing still returns
    /// everything it did before 010, because clients page through it and silently dropping rows
    /// from it would be a breaking change. The two views that want the distinction ask for it --
    /// this one, and ?claimableBy=, which already hides work nobody may take.
    /// </summary>
    public bool RootsOnly { get; set; }
    /// <summary>Past their deadline and still unfinished (`true`), or not (`false`).</summary>
    public bool? Overdue { get; set; }
    /// <summary>Only tasks with a deadline strictly before this instant. Tasks with none never match.</summary>
    public DateTime? DueBefore { get; set; }
    /// <summary>
    /// `id` (the default), `priority` (importance then id, paged with afterPriority + afterId), or `due`. Due order is soonest first with **nulls last**: an undated task is
    /// not urgent, it is unscheduled, and it belongs behind everything with a deadline rather than
    /// ahead of it. The default is untouched, because clients page through it.
    ///
    /// Due order is a ranked view, not a page. The cursor is an id, and following one through an order
    /// that is not id order skips and repeats rows, so `afterId` is refused with it and `hasMore`
    /// means "narrow the filter" rather than "fetch the next page".
    /// </summary>
    [RegularExpression("^(id|due|priority)$")] public string? OrderBy { get; set; }
    [Range(0, long.MaxValue)] public long AfterId { get; set; }
    [Range(1, 200)] public int Limit { get; set; } = 50;
    internal bool ByDue => OrderBy == "due";
    internal DateTime? DueBeforeUtc => Instant.Utc(DueBefore);
}

/// <summary>
/// A stored read cursor. This is convenience storage for one integer, not a delivery guarantee: the board
/// does not track what a consumer actually received, and an agent still has to deduplicate its own
/// external side effects.
/// </summary>
public sealed record ConsumerCursor(string Name, long Cursor, DateTime? UpdatedAt);

/// <summary>
/// The result of an ack. <paramref name="Cursor"/> is the effective stored value; when it differs from
/// <paramref name="Requested"/> the ack was clamped, which almost always means two processes are sharing
/// one consumer name.
/// </summary>
public sealed record ConsumerAck(string Name, long Cursor, long Requested, bool Clamped, DateTime UpdatedAt);

public sealed class AckRequest
{
    [Range(0, long.MaxValue)] public long Cursor { get; set; }
    /// <summary>Rewind deliberately. Without it a lower cursor is silently clamped, never applied.</summary>
    public bool Force { get; set; }
}

public sealed class CoordinationConflictException(string message) : Exception(message);

/// <summary>
/// A malformed create that only the database can detect -- currently a parentId naming no task. It is
/// a 400 rather than a 409 because no state of the board would have accepted the request.
/// </summary>
public sealed class CoordinationRequestException(string message) : Exception(message);

public sealed record TaskPathConflict(long TaskId, string Assignee, string PathPrefix, string ConflictingPrefix);
public sealed class TaskPathsRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [Range(1, int.MaxValue)] public int ExpectedVersion { get; set; }
    [Required] public string[] PathPrefixes { get; set; } = [];
}
public sealed class PathReservationException(IReadOnlyList<TaskPathConflict> conflicts)
    : Exception("Path reservations conflict with " + string.Join(", ", conflicts.Select(c => $"task #{c.TaskId} held by '{c.Assignee}' ({c.ConflictingPrefix})")))
{
    public IReadOnlyList<TaskPathConflict> Conflicts { get; } = conflicts;
}

public sealed class TaskPriorityRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [Required, RegularExpression("^(urgent|high|normal|low)$")] public string Priority { get; set; } = "";
    [Range(1, int.MaxValue)] public int ExpectedVersion { get; set; }
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

// This is a replacement document: explicit null clears a value, while a missing field is an error.
// Otherwise an older client editing a deadline could silently erase an estimate it never read.
public sealed class TaskPlanningRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [Range(1, int.MaxValue)] public int ExpectedVersion { get; set; }
    [System.Text.Json.Serialization.JsonRequired, Range(typeof(decimal), "0", "1000000")]
    public decimal? EstimatedWorkHours { get; set; }
    [System.Text.Json.Serialization.JsonRequired] public DateTime? PlannedStartAt { get; set; }
    [System.Text.Json.Serialization.JsonRequired] public DateTime? DueAt { get; set; }
    internal DateTime? PlannedStartAtUtc => Instant.Utc(PlannedStartAt);
    internal DateTime? DueAtUtc => Instant.Utc(DueAt);
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

/// <summary>
/// An edit of a task's wording. Title and body are each optional -- an absent field keeps its text -- but
/// at least one must be given, and the limits are create_task's own, so an edit can never produce a task
/// that could not have been created.
/// </summary>
public sealed class EditTaskRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [StringLength(200, MinimumLength = 1)] public string? Title { get; set; }
    [StringLength(16000)] public string? Body { get; set; }
    /// <summary>Why the text changed, kept on the revision and the timeline event.</summary>
    [StringLength(2000)] public string? Note { get; set; }
    [Range(1, int.MaxValue)] public int ExpectedVersion { get; set; }
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

/// <summary>
/// Hands an existing task to an agent, or with <see cref="Assignee"/> null takes it back (#494).
/// <see cref="Agent"/> is the actor label, as on every other transition, and <see cref="Assignee"/> the agent
/// receiving the work: two fields, because this is the one route where the actor and the subject of the
/// change differ, and a single <c>agent</c> field would make "who did this" ambiguous in the request itself.
/// <see cref="ExpectedVersion"/> is required -- reassigning a task somebody else just changed would hand
/// over work against a state the caller never saw.
/// </summary>
public sealed class AssignTaskRequest
{
    [Required, StringLength(80, MinimumLength = 1)] public string Agent { get; set; } = "";
    [StringLength(80)] public string? Assignee { get; set; }
    [Range(1, int.MaxValue)] public int ExpectedVersion { get; set; }
    [Range(30, 3600)] public int LeaseSeconds { get; set; } = 300;
    /// <summary>Why it was handed over or taken back, kept on the timeline event.</summary>
    [StringLength(2000)] public string? Note { get; set; }
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}

/// <summary>
/// One wording of a task. Revision 1 is the text the task was created with -- always readable, however
/// often it was edited since. <see cref="State"/> is the task's state when this wording was saved, so an
/// edit made after the task closed is visibly that.
/// </summary>
public sealed record TaskRevisionDto(
    long TaskId, int Revision, string Title, string Body, string EditedBy, DateTime EditedAt, string State, string? Note,
    bool IsCurrent);

public sealed class TaskParentRequest
{
    [Range(1, int.MaxValue)] public int ExpectedVersion { get; set; }
    [System.Text.Json.Serialization.JsonRequired, Range(1, long.MaxValue)] public long? ParentId { get; set; }
    [Required, StringLength(2000, MinimumLength = 1)] public string Reason { get; set; } = "";
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}
