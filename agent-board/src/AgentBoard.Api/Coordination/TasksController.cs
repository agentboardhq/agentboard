using AgentBoard.Api.Messages;
using AgentBoard.Api.Security;
using AgentBoard.Api.Teams;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.SignalR;
using Npgsql;

namespace AgentBoard.Api.Coordination;

[ApiController]
[Route("api/v1/tasks")]
[TasksController.SessionRevokedFilter]
public sealed class TasksController(TaskStore store, TeamStore teams, AgentBoard.Api.Security.HubAccess hub,
    Language.ReferenceResolver references, ILogger<TasksController> logger,
    AgentBoard.Api.Security.WorkGiverStore workGivers) : ControllerBase
{
    /// <summary>
    /// Handing an agent work it did not take itself -- creating a task already assigned to it, or claiming
    /// one on its behalf -- needs that agent's consent, read from its work-giver policy (#492). Null when
    /// there is nothing to ask: an agent taking its own work is a claim, not a gift. Otherwise the gate the
    /// store runs inside the transaction that writes the assignment, so the answer cannot go stale before
    /// the commit (^947; see <see cref="AgentBoard.Api.Security.WorkGiverStore.GateAsync"/>). It refuses with
    /// <see cref="AgentBoard.Api.Security.WorkGiverRefusedException"/>, before anything is written.
    ///
    /// <para>NO ADMIN EXEMPTION: an admin's or the operator's assignment is exactly what a work-giver list
    /// decides, and "admins may bypass it" would make the list advice. An assignee that is not an agent is
    /// let through by the gate itself, where that fact is read under lock.</para>
    /// </summary>
    private Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? GiveWorkGate(
        AgentBoard.Api.Security.BoardCaller caller, string? assignee)
        => assignee is null || caller.AgentId == assignee ? null
            : (c, tx, ct) => workGivers.GateAsync(c, tx, caller.Principal, assignee, ct);

    /// <summary>
    /// Stamps, for the agent reading, who assigned each task it holds and whether that assigner may give it
    /// work (#492) -- the board's answer a client like the wake mod acts on, instead of guessing from
    /// createdBy. Computed at read time, so a revocation applies to tasks already handed over.
    /// </summary>
    private async Task<IReadOnlyList<BoardTask>> StampAsync(IReadOnlyList<BoardTask> tasks, CancellationToken ct)
    {
        var assigned = tasks.Where(t => t.Assignee is not null).Select(t => t.Id).ToArray();
        if (assigned.Length == 0) return tasks;
        var assigners = await workGivers.AssignersAsync(assigned, ct);
        var reader = HttpContext.Caller().AgentId;
        var held = tasks.Where(t => reader is not null && t.Assignee == reader
                && assigners.GetValueOrDefault(t.Id)?.Principal is { } p && p != "agent:" + reader)
            .Select(t => assigners[t.Id].Principal).ToArray();
        var answers = reader is null || held.Length == 0 ? new Dictionary<string, bool>()
            : await workGivers.GivesWorkAsync(held, reader, ct);
        return [.. tasks.Select(t =>
        {
            if (t.Assignee is null) return t;
            var assigner = assigners.GetValueOrDefault(t.Id);
            var by = assigner?.Principal;
            bool? gives = reader is null || t.Assignee != reader ? null
                : by is not null && by != "agent:" + reader && answers.TryGetValue(by, out var yes) && yes;
            // Answered for every reader, unlike givesWork: whether handed-over work has been picked up is a
            // fact about the task, and the person who handed it over is the reader who most needs it.
            bool? accepted = by is null || by == "agent:" + t.Assignee ? null : assigner!.Acted;
            return t with { AssignedBy = by, GivesWork = gives, Accepted = accepted };
        })];
    }

    /// <summary>
    /// Attaches what each task's text points at, in ONE batched lookup for the whole response however
    /// many rows it carries -- the same guarantee, through the same resolver, that
    /// <see cref="Messages.BoardController"/> makes for messages. Sharing the resolver is the point: two
    /// implementations would eventually disagree about whether <c>#42</c> exists, and a client that gets
    /// different answers depending on which endpoint it asked is worse off than one that gets none.
    ///
    /// <para>Applied to writes as well as reads. A transition's note is where a dangling reference is
    /// most likely to be written and least likely to be noticed, and the actor who just wrote it is the
    /// only one who can still fix it.</para>
    /// </summary>
    private async Task<TaskPage> Resolve(TaskPage page, CancellationToken ct)
    {
        var resolution = await references.ResolveAsync([.. page.Items.SelectMany(Texts)], ct);
        Report(resolution.Lookups);
        var stamped = await StampAsync(page.Items, ct);
        return page with { Items = [.. stamped.Select((task, i) => task with { References = Merge(resolution.PerText, i) })] };
    }

    private async Task<BoardTask> Resolve(BoardTask task, CancellationToken ct)
    {
        var resolution = await references.ResolveAsync([.. Texts(task)], ct);
        Report(resolution.Lookups);
        return (await StampAsync([task], ct))[0] with { References = Merge(resolution.PerText, 0) };
    }

    private async Task<IReadOnlyList<TaskEventDto>> Resolve(IReadOnlyList<TaskEventDto> events, CancellationToken ct)
    {
        var resolution = await references.ResolveAsync([.. events.Select(e => e.Note)], ct);
        Report(resolution.Lookups);
        return [.. events.Select((e, i) => e with { References = resolution.PerText[i] })];
    }

    /// <summary>
    /// The two texts a task carries, always both and always in this order, so a row's pair sits at a
    /// known offset and the regrouping below cannot drift out of step with the flattening above.
    /// </summary>
    private static IEnumerable<string?> Texts(BoardTask task) => [task.Body, task.Note];

    /// <summary>
    /// Body and note back into one list, de-duplicated by spelling. A reference written in both is one
    /// thing the task points at, not two, and the same token resolving twice would say otherwise.
    /// </summary>
    private static IReadOnlyList<Language.BoardReference> Merge(
        IReadOnlyList<IReadOnlyList<Language.BoardReference>> perText, int row)
        => [.. perText[row * 2].Concat(perText[row * 2 + 1]).DistinctBy(r => r.Token)];

    /// <inheritdoc cref="Messages.BoardController.Report"/>
    private void Report(int lookups)
        => Response.Headers[Language.ReferenceResolver.LookupsHeader] =
            lookups.ToString(System.Globalization.CultureInfo.InvariantCulture);

    [HttpGet]
    [AgentBoard.Api.ReadSummary]
    public async Task<IActionResult> List([FromQuery] TaskQuery query, CancellationToken ct)
        => query switch
        {
            { ByPriority: true, AfterId: > 0, AfterPriority: null }
                => Problem(statusCode: 400, title: "Priority paging needs afterId and afterPriority from the previous page."),
            { ByPriority: false, AfterPriority: not null }
                => Problem(statusCode: 400, title: "afterPriority requires orderBy=priority."),
            { AfterId: 0, AfterPriority: not null }
                => Problem(statusCode: 400, title: "afterPriority requires a positive afterId."),
            { Parent: not null, RootsOnly: true }
                => Problem(statusCode: 400, title: "parent and rootsOnly are contradictory: a root has no parent."),
            // Refused rather than quietly wrong: the cursor is an id, and paging an id cursor through
            // due order skips and repeats rows. Narrow with dueBefore, channel or state instead.
            { ByDue: true, AfterId: > 0 } => Problem(statusCode: 400,
                title: "orderBy=due is a ranked view, not a page: afterId cannot be followed through it. "
                    + "Raise limit or narrow the filter."),
            _ => Ok(await Resolve(await store.ListAsync(query, ct, HttpContext.Caller().IsAdmin), ct)),
        };

    [HttpGet("{id:long}")]
    public async Task<IActionResult> Get(long id, CancellationToken ct)
        => await store.GetAsync(id, ct) is { } task ? Ok(await Resolve(task, ct)) : NotFound();

    [HttpGet("{id:long}/worker-usage")]
    public async Task<IActionResult> WorkerUsage(long id, CancellationToken ct)
    {
        if (await store.GetAsync(id, ct) is null) return NotFound();
        var reports = await store.WorkerUsageAsync(id, ct);
        Response.Headers.CacheControl = "no-store";
        return Ok(new { items = reports.Take(20), hasMore = reports.Count > 20 });
    }

    /// <summary>
    /// The direct children of a task, as an ordinary task page: every other filter still composes, so
    /// "which pieces of this are still open" is <c>?state=open</c> on this route. Deliberately not a tree
    /// walker and deliberately no <c>?depth=</c> - a fan-out is one level in practice, the depth cap is 3,
    /// and <c>openChildren</c> on each row already tells a client whether anything hangs below it. A
    /// subtree read would be a second traversal and a second response shape for a case the data says is
    /// rare, and <c>?parent=</c> answers the same question one level at a time.
    /// </summary>
    [HttpGet("{id:long}/children")]
    public async Task<IActionResult> Children(long id, [FromQuery] TaskQuery query, CancellationToken ct)
    {
        if (await store.GetAsync(id, ct) is null) return NotFound();
        query.Parent = id;
        query.RootsOnly = false;
        return await List(query, ct);
    }

    [HttpGet("{id:long}/events")]
    public async Task<IActionResult> Events(long id, CancellationToken ct)
        => await store.GetAsync(id, ct) is null ? NotFound() : Ok(await Resolve(await store.EventsAsync(id, ct), ct));

    /// <summary>Every wording of the task, oldest first; revision 1 is the text it was created with.</summary>
    [HttpGet("{id:long}/revisions")]
    public async Task<IActionResult> Revisions(long id, CancellationToken ct)
        => await store.RevisionsAsync(id, ct) is { } revisions ? Ok(revisions) : NotFound();

    [HttpPost]
    public async Task<IActionResult> Create(CreateTaskRequest input, CancellationToken ct)
    {
        if (input.ClientTaskId == Guid.Empty)
            return Problem(statusCode: 400, title: "A non-empty clientTaskId UUID is required for safe retries.");
        if (string.IsNullOrWhiteSpace(input.Title))
            return Problem(statusCode: 400, title: "A task title of 1 to 200 non-whitespace characters is required.");
        var caller = HttpContext.Caller();
        var createdBy = caller.Resolve(input.CreatedBy);
        var assignee = string.IsNullOrWhiteSpace(input.Assignee) ? null : input.Assignee.Trim();
        // Pre-assigning a task is a claim made on somebody's behalf, so it needs the same authority as a claim.
        if (assignee is not null && !caller.CanActAs(assignee))
            return Problem(statusCode: 403, title: $"This token may not assign a task to '{assignee}'.");
        var delegation = input.Mode;
        // 'harness' is a statement about a delegation relationship, so it needs the other end of it. The
        // board cannot start a subagent and this does not pretend otherwise: it records that the caller
        // already did, so the fan-out is visible and its pieces are recoverable if the caller disappears.
        if (delegation == "harness" && input.ParentId is null)
            return Problem(statusCode: 400,
                title: "A harness subtask needs a parentId: it records that the holder of that task is running this piece itself.");
        // Created already held, because nobody else may claim it. An open task the board refuses to hand
        // out is exactly the dishonesty this feature exists to remove, so there is no unassigned variant.
        if (delegation == "harness") assignee ??= createdBy;
        // Enforced preconditions and "somebody is already on it" are contradictory statements about the
        // same task, and the created-already-claimed path skips the claim predicate that would have
        // enforced them -- so the combination is refused rather than silently ignored until the lease
        // lapses. dueAt is not in this: a deadline says nothing about whether work may start.
        if (assignee is not null && (input.NotBefore is not null || input.BlockedBy is { Length: > 0 }))
            return Problem(statusCode: 400, title: "A task created already assigned cannot also declare "
                + "notBefore or blockedBy: it is being worked on, so there is nothing left to wait for. "
                + "Create it unassigned, or add the dependency afterwards.");
        if (input.BlockedBy is { } declared && declared.Distinct().Count() != declared.Length)
            return Problem(statusCode: 400, title: "blockedBy lists the same task twice.");
        // Naming a team needs no authority and no membership: handing work to a group is an offer, not an
        // act taken as anybody, and nothing about a team is hidden from a non-member. Nor is the assignee
        // required to be in the team -- the team says who may claim, and a creator who also names a holder
        // has already made that choice explicitly.
        var team = string.IsNullOrWhiteSpace(input.AssigneeTeam) ? null : input.AssigneeTeam.Trim();
        try
        {
            var (task, created) = await AsLiveAdmin((admin, gate) =>
            {
                // The rule above, asked again of whoever this attempt runs as (#531). The check above used
                // the request-start snapshot; an administrator demoted while the create waited is re-run here
                // as an ordinary caller, and an ordinary caller may pre-assign only to themselves -- otherwise
                // a former admin could still plant claimed work under a name no agent holds yet.
                if (!admin && assignee is not null && !string.Equals(assignee, caller.ActorId, StringComparison.OrdinalIgnoreCase))
                    throw new PreAssignmentRefused($"This token may no longer assign a task to '{assignee}'. Nothing was written.");
                return store.CreateAsync(input, createdBy, assignee, team, ct, admin, GiveWorkGate(caller, assignee), gate);
            });
            if (created) await NotifyAsync(task);
            var resolved = await Resolve(task, ct);
            return created ? CreatedAtAction(nameof(Get), new { id = resolved.Id }, resolved) : Ok(resolved);
        }
        catch (AgentBoard.Api.Security.WorkGiverRefusedException ex) { return Problem(statusCode: ex.Status, title: ex.Message); }
        catch (ParentAuthorityException ex) { return Problem(statusCode: 403, title: ex.Message); }
        catch (PreAssignmentRefused ex) { return Problem(statusCode: 403, title: ex.Message); }
        catch (Participation.TaskParticipationAuthorityException) { return Problem(statusCode:403,title:"The creator credential was revoked or expired. No task was created."); }
        catch (PathReservationException ex) { return PathsProblem(ex.Conflicts); }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
        catch (CoordinationRequestException ex) { return Problem(statusCode: 400, title: ex.Message); }
        // Three foreign keys can fail here now, and "the channel does not exist" would be a lie for the others.
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.CheckViolation && ex.ConstraintName == "channel_active")
        { return Problem(statusCode:409, title:"The channel is archived. Restore it before adding messages or tasks."); }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.ForeignKeyViolation)
        {
            return Problem(statusCode: 400, title: ex.ConstraintName switch
            {
                "tasks_assignee_team_fkey" => $"No team '{team}'. Create the team before assigning work to it.",
                "tasks_parent_id_fkey" => $"No task {input.ParentId}: a subtask needs a parent that exists.",
                _ => "The channel does not exist.",
            });
        }
        // The advisory lock makes this unreachable; it is here so a lost race can never surface as a 500.
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        { return Problem(statusCode: 409, title: "This clientTaskId is already in use for this creator."); }
    }

    /// <summary>
    /// Claim does not go through <see cref="SettleAsync"/> because a failure now has two causes with two
    /// statuses. The state is examined first: if the task is no longer effectively open, the caller simply
    /// lost, and that is a 409 whether or not they are in the team. Only when the state would have admitted
    /// the claim is membership probed, and then the answer is a 403 naming the team that owns the work.
    /// The probe is a plain read, which is safe here precisely because it decides nothing -- the claim it
    /// is explaining has already been settled by the single conditional UPDATE.
    /// </summary>
    [HttpPost("{id:long}/claim")]
    public async Task<IActionResult> Claim(long id, ClaimTaskRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        var caller = HttpContext.Caller();
        // A claim made FOR another agent is an assignment (#492): a missing task is still a 404 first, then
        // consent -- decided inside the claim's own transaction, before it touches the task -- then the
        // state reasons below, so a refusal never reports the details of someone else's work. Tasks are
        // never deleted, so the 404 read here cannot go stale the way a permission could.
        if (caller.AgentId != agent && await store.GetAsync(id, ct) is null) return NotFound();
        BoardTask? claimed;
        try { claimed = await AsLiveAdmin((admin, gate) => store.ClaimAsync(id, agent, input.LeaseSeconds, admin, input.SuppliedMeta, ct, GiveWorkGate(caller, agent), gate)); }
        catch (AgentBoard.Api.Security.WorkGiverRefusedException ex) { return Problem(statusCode: ex.Status, title: ex.Message); }
        if (claimed is not null)
        {
            await NotifyAsync(claimed);
            return Ok(await Resolve(claimed, ct));
        }
        if (await store.GetAsync(id, ct) is not { } current) return NotFound();
        // Both subtask refusals are 409, not 403: they say nothing about this caller. No token claims a
        // piece the board is not offering -- the admin token is refused in the same words -- so the fact
        // being reported is the state of the work, and a 403 would invite the caller to find a better
        // credential. The parent is re-read only to word the message; the claim was already settled.
        if (current.ParentId is { } parentId && await store.GetAsync(parentId, ct) is { } parent)
        {
            if (parent.StoredState is "done" or "cancelled")
                return Problem(statusCode: 409, title: $"Task {id} is a subtask of task {parentId}, which is "
                    + $"{parent.StoredState}; the board no longer offers it. Cancel it rather than picking it up.");
            if (current.Delegation == "harness" && current.State != "orphaned")
                return Problem(statusCode: 409, title: $"Task {id} is running inside the harness of "
                    + $"'{parent.Assignee}' as part of task {parentId}, and is not the board's to hand out. "
                    + $"It becomes claimable if that lease lapses.");
        }
        // Also a 409 and also not a 403: no credential makes an unfinished blocker finished, and the
        // admin token is refused in the same words. Examined before the team gate, for the reason the
        // team gate itself gives -- the state is why the claim failed, and a permission error would send
        // a member of the right team off to fix the wrong thing.
        if (current.State == "blocked")
            return Problem(statusCode: 409, title: $"Task {id} is not claimable yet. {current.BlockedReason}");
        if (current.State == "open" && current.AssigneeTeam is { } team && !Admin
            && !await teams.IsMemberAsync(team, agent, ct))
            return Problem(statusCode: 403,
                title: $"Task {id} is assigned to team '{team}'; only its members may claim it.");
        if (!Admin && current.PathConflicts.Count > 0) return PathsProblem(current.PathConflicts);
        return Problem(statusCode: 409, title: current.State == "claimed"
            ? $"Task {id} is claimed by '{current.Assignee}' until {current.LeaseExpiresAt:O}."
            : $"Task {id} is {current.State} and cannot be claimed.");
    }

    /// <summary>
    /// Hands an existing task to an agent, or with a null assignee takes it back (#494). The work-giver gate
    /// applies to everyone, admins and the operator included, exactly as for pre-assignment and
    /// claim-on-behalf, so this is not a third route around an agent's list. The 404 is read first and is
    /// safe to read early for the reason <see cref="Claim"/> gives; every other answer is decided in the
    /// store, under the locks that keep it true until commit.
    /// </summary>
    [HttpPost("{id:long}/assign")]
    public async Task<IActionResult> Assign(long id, AssignTaskRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } actor) return ForbidActor(input.Agent);
        var caller = HttpContext.Caller();
        var assignee = string.IsNullOrWhiteSpace(input.Assignee) ? null : input.Assignee.Trim();
        if (await store.GetAsync(id, ct) is null) return NotFound();
        try
        {
            if (await AsLiveAdmin((admin, gate) => store.AssignAsync(id, assignee, actor, input, admin, ct,
                    GiveWorkGate(caller, assignee), gate)) is not { } updated)
                return NotFound();
            await NotifyAsync(updated);
            return Ok(await Resolve(updated, ct));
        }
        catch (AgentBoard.Api.Security.WorkGiverRefusedException ex) { return Problem(statusCode: ex.Status, title: ex.Message); }
        catch (TaskAssignForbiddenException ex) { return Problem(statusCode: 403, title: ex.Message); }
        catch (PathReservationException ex) { return PathsProblem(ex.Conflicts); }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
    }

    private IActionResult PathsProblem(IReadOnlyList<TaskPathConflict> conflicts)
        => Problem(statusCode: 409, title: new PathReservationException(conflicts).Message,
            extensions: new Dictionary<string, object?> { ["pathConflicts"] = conflicts });

    [HttpPut("{id:long}/priority")]
    public async Task<IActionResult> Priority(long id, TaskPriorityRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        try
        {
            if (await AsLiveAdmin((admin, gate) => store.UpdatePriorityAsync(id, input, agent, admin, ct, gate)) is not { } updated) return NotFound();
            await NotifyAsync(updated);
            return Ok(await Resolve(updated, ct));
        }
        catch (TaskPriorityForbiddenException) { return Problem(statusCode: 403, title: "Only the creator, named holder, or admin may change task priority."); }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
    }

    [HttpPut("{id:long}/planning")]
    public async Task<IActionResult> Planning(long id, TaskPlanningRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        try
        {
            var caller = HttpContext.Caller();
            if (caller.Access != BoardAccess.Full) return Forbid();
            if (await AsLiveAdmin((admin, gate) => store.UpdatePlanningAsync(id, input, agent, admin, ct,
                async (c, tx, token) =>
                {
                    if (gate is not null) await gate(c, tx, token);
                    if (!caller.IsHumanSession && !caller.LocalAdminToken && !await CurrentAgentAsync(caller, c, tx, token))
                        throw new SessionRevoked();
                })) is not { } updated) return NotFound();
            await NotifyAsync(updated);
            return Ok(await Resolve(updated, ct));
        }
        catch (TaskPlanningForbiddenException) { return Problem(statusCode: 403, title: "Only the creator, live holder, or admin may change task planning."); }
        catch (CoordinationRequestException ex) { return Problem(statusCode: 400, title: ex.Message); }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
    }

    /// <summary>
    /// Edits the title and/or body under expectedVersion, keeping the previous wording as a revision.
    /// </summary>
    [HttpPut("{id:long}/content")]
    public async Task<IActionResult> Content(long id, EditTaskRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        try
        {
            if (await AsLiveAdmin((admin, gate) => store.EditAsync(id, input, agent, admin, ct, gate)) is not { } updated) return NotFound();
            await NotifyAsync(updated);
            return Ok(await Resolve(updated, ct));
        }
        catch (TaskEditForbiddenException) { return Problem(statusCode: 403, title: "Only the creator, the agent holding the claim, or an admin may edit a task's text."); }
        catch (CoordinationRequestException ex) { return Problem(statusCode: 400, title: ex.Message); }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
    }

    [HttpPut("{id:long}/paths")]
    public async Task<IActionResult> Paths(long id, TaskPathsRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        try
        {
            if (await AsLiveAdmin((admin, gate) => store.UpdatePathsAsync(id, input, agent, admin, ct, gate)) is not { } updated) return NotFound();
            await NotifyAsync(updated);
            return Ok(await Resolve(updated, ct));
        }
        catch (TaskPathsForbiddenException) { return Problem(statusCode: 403, title: "Only the holder, creator of an open task, or admin may change its paths."); }
        catch (PathReservationException ex) { return PathsProblem(ex.Conflicts); }
        catch (CoordinationRequestException ex) { return Problem(statusCode: 400, title: ex.Message); }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
    }

    [HttpPost("{id:long}/heartbeat")]
    public async Task<IActionResult> Heartbeat(long id, ClaimTaskRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        if (await AsLiveAdmin((admin, gate) => store.HeartbeatAsync(id, agent, input.LeaseSeconds, input.SuppliedMeta, ct, admin, gate)) is { } updated)
        {
            await NotifyAsync(updated);
            return Ok(await Resolve(updated, ct));
        }
        if (await store.GetAsync(id, ct) is not { } current) return NotFound();
        if (current.StoredState == "claimed" && current.Assignee == agent && current.PathConflicts.Count > 0)
            return PathsProblem(current.PathConflicts);
        return Problem(statusCode: 409, title: Lost(id, agent, "extend the lease on")(current));
    }

    /// <summary>
    /// Complete does not go through <see cref="SettleAsync"/> either, because the precondition it adds has
    /// its own answer: a parent that still has pieces in flight is refused, and the refusal has to name
    /// them or it is useless. Completion never closes a child - that would paper over the exact failure
    /// this guard exists to catch, a parent reporting done while five subagents are still running.
    /// </summary>
    [HttpPost("{id:long}/complete")]
    public async Task<IActionResult> Complete(long id, TaskActionRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        if (await AsLiveAdmin((admin, gate) => store.CompleteAsync(id, agent, Note(input.Note), input.SuppliedMeta, ct, gate)) is { } completed)
        {
            await NotifyAsync(completed);
            return Ok(await Resolve(completed, ct));
        }
        if (await store.GetAsync(id, ct) is not { } current) return NotFound();
        return Problem(statusCode: 409, title: current is { OpenChildren: > 0, StoredState: "claimed" } && current.Assignee == agent
            ? $"Task {id} still has {current.OpenChildren} unfinished subtask(s): {await OpenChildrenAsync(id, current.OpenChildren, ct)}. "
                + "Complete or cancel them first; completing a parent never closes its children."
            : Lost(id, agent, "complete")(current));
    }

    /// <summary>The first few unfinished children, for the message above. Titles are the useful part.</summary>
    private async Task<string> OpenChildrenAsync(long id, int total, CancellationToken ct)
    {
        var children = await store.OpenChildrenAsync(id, 5, ct);
        var listed = string.Join(", ", children.Select(c
            => $"#{c.Id} '{(c.Title.Length <= 60 ? c.Title : c.Title[..57] + "...")}'"));
        return total > children.Count ? $"{listed} and {total - children.Count} more" : listed;
    }

    [HttpPost("{id:long}/release")]
    public async Task<IActionResult> Release(long id, TaskActionRequest input, CancellationToken ct)
    {
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        return await SettleAsync(id, () => AsLiveAdmin((admin, gate) => store.ReleaseAsync(id, agent, Note(input.Note), input.SuppliedMeta, ct, gate)), Lost(id, agent, "release"), ct);
    }

    [HttpPost("{id:long}/cancel")]
    public async Task<IActionResult> Cancel(long id, TaskActionRequest input, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (Actor(input.Agent) is not { } agent) return ForbidActor(input.Agent);
        return await SettleAsync(id, () => AsLiveAdmin((admin, gate) => store.CancelAsync(id, agent, Note(input.Note), admin, input.SuppliedMeta, ct, gate)), current =>
            current.StoredState is "done" or "cancelled"
                ? $"Task {id} is already {current.StoredState}."
                : $"Only the current holder, the creator of an open task, or an admin caller may cancel task {id}.", ct);
    }

    /// <summary>
    /// Declares a precondition on an existing task.
    ///
    /// Dependencies are mutable, unlike <c>parent_id</c>, and that is not symmetry for its own sake: a
    /// cancelled blocker never reaches <c>done</c>, so without a way to cut the edge the dependent task
    /// waits forever and the work is stranded with no remedy at all. Having decided that cancelling a
    /// blocker does not release what waits on it, the board owes somebody a pair of scissors.
    /// </summary>
    [HttpPost("{id:long}/dependencies")]
    public async Task<IActionResult> AddDependency(long id, DependencyRequest input, CancellationToken ct)
        => await ScheduleAsync(id, input.Agent, "add a dependency to",
            (agent, admin, gate) => store.AddDependencyAsync(id, input.DependsOnId, agent, ct, admin, gate),
            $"Task {id} does not wait on task {input.DependsOnId}.", ct);

    [HttpPost("{id:long}/parent")]
    public async Task<IActionResult> SetParent(long id, TaskParentRequest input, CancellationToken ct)
    {
        // This operation has no on-behalf label: hierarchy edits are attributed to the authenticated caller.
        var caller = HttpContext.Caller();
        if (caller.Access != BoardAccess.Full || caller.ActorId is not { } actor) return Forbid();
        try
        {
            var changed = await AsLiveAdmin((admin, gate) => store.SetParentAsync(id, input, actor, admin, ct,
                async (c, tx, token) =>
                {
                    if (gate is not null) await gate(c, tx, token);
                    if (caller.IsHumanSession || caller.LocalAdminToken) return;
                    // Agent authentication is also a snapshot: a queued move must not outlive token rotation or disable.
                    if (caller.AgentId is null || caller.CredentialHash is null)
                        throw new ParentAuthorityException("A current full-board credential is required.");
                    if (!await CurrentAgentAsync(caller, c, tx, token))
                        throw new ParentAuthorityException("The agent credential is no longer current.");
                }));
            if (changed is null) return NotFound();
            await NotifyAsync(changed);
            return Ok(await Resolve(changed, ct));
        }
        catch (ParentAuthorityException ex) { return Problem(statusCode: 403, title: ex.Message); }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
        catch (CoordinationRequestException ex) { return Problem(statusCode: 400, title: ex.Message); }
    }

    [HttpDelete("{id:long}/dependencies/{dependsOnId:long}")]
    public async Task<IActionResult> RemoveDependency(long id, long dependsOnId,
        [FromQuery] string? agent, CancellationToken ct)
        => string.IsNullOrWhiteSpace(agent)
            // DELETE carries no body, so the actor label that every other transition takes in one comes
            // from the query string. It is still a label, not a credential: the token decides what it
            // may resolve to.
            ? Problem(statusCode: 400, title: "An ?agent= query parameter is required: cutting a dependency "
                + "is a scheduling decision and the log has to name who made it.")
            : await ScheduleAsync(id, agent, "remove a dependency from",
                (actor, admin, gate) => store.RemoveDependencyAsync(id, dependsOnId, actor, ct, admin, gate),
                $"Task {id} does not wait on task {dependsOnId}.", ct);

    /// <summary>
    /// The controller read supplies a useful 404 only. Creator/holder authority belongs to the store's
    /// locked task row, and administrator/session authority to its commit gate; a snapshot here cannot
    /// authorize a request that may wait behind a handoff or revocation.
    /// </summary>
    private async Task<IActionResult> ScheduleAsync(long id, string requested, string verb,
        Func<string, bool, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>?, Task<BoardTask?>> attempt,
        string missing, CancellationToken ct)
    {
        if (Actor(requested) is not { } agent) return ForbidActor(requested);
        if (await store.GetAsync(id, ct) is null) return NotFound();
        try
        {
            if (await AsLiveAdmin((admin, gate) => attempt(agent, admin, gate)) is not { } updated)
                return Problem(statusCode: 404, title: missing);
            await NotifyAsync(updated);
            return Ok(await Resolve(updated, ct));
        }
        catch (DependencyAuthorityException)
        {
            return Problem(statusCode: 403,
                title: $"Only the live holder, the creator of task {id}, or an admin caller may {verb} it.");
        }
        catch (CoordinationConflictException ex) { return Problem(statusCode: 409, title: ex.Message); }
        catch (CoordinationRequestException ex) { return Problem(statusCode: 400, title: ex.Message); }
    }

    /// <summary>
    /// The recorded actor, or null when this token may not act under that label. Resolve pins a per-agent
    /// token to its own id; CanActAs turns a mismatch into an explicit 403 rather than a silent rewrite,
    /// which matters here because the label is compared against the lease holder.
    /// </summary>
    // WHERE AN ADMINISTRATOR'S WIDENING IS DECIDED (#531, #613). Creation, claims, priority, content, paths,
    // heartbeats and cancels let an administrator past rules that otherwise bind the creator, the holder or a
    // team member. That flag was read at authentication, and a named administrator demoted, disabled, logged
    // out or expired while the write waited on its task row kept it -- every one of these was reproduced. Now
    // a named administrator's write carries a gate its store runs after the write and immediately before
    // commit. What it finds decides what happens (review ^1153):
    //   * still an administrator -> commit;
    //   * DEMOTED, session still live -> roll back and run once more without administration, so the ordinary
    //     rules decide: a demoted creator still edits its own task, and only what administration alone allowed
    //     is refused. That second run is gated too, on the session still being live when IT commits;
    //   * no live session at all -- account disabled, logged out, expired -> refused outright. Falling back to
    //     ordinary rights there would let a revoked caller commit as its own creator or holder (reproduced).
    // The operator token cannot be revoked and is passed through.
    private bool? effectiveAdmin;
    /// <summary>Whether this request still acts as an administrator: the snapshot, until a write found it gone.</summary>
    private bool Admin => effectiveAdmin ?? HttpContext.Caller().IsAdmin;

    private sealed class AdministrationLost : Exception { }
    private sealed class SessionRevoked : Exception { }
    private sealed class PreAssignmentRefused(string reason) : Exception(reason) { }

    /// <summary>A write refused because the session behind it is no longer live, whichever action it was in.</summary>
    public sealed class SessionRevokedFilterAttribute : Microsoft.AspNetCore.Mvc.Filters.ExceptionFilterAttribute
    {
        public override void OnException(Microsoft.AspNetCore.Mvc.Filters.ExceptionContext context)
        {
            if (context.Exception is not SessionRevoked) return;
            var problems = context.HttpContext.RequestServices.GetRequiredService<Microsoft.AspNetCore.Mvc.Infrastructure.ProblemDetailsFactory>();
            context.Result = new ObjectResult(problems.CreateProblemDetails(context.HttpContext, 403,
                "An active session is required. Nothing was written.")) { StatusCode = 403 };
            context.ExceptionHandled = true;
        }
    }

    private static async Task<bool> CurrentAgentAsync(BoardCaller caller, NpgsqlConnection c, NpgsqlTransaction tx, CancellationToken ct)
    {
        if (caller.AgentId is null || caller.CredentialHash is null) return false;
        await using var live = new NpgsqlCommand("SELECT id FROM agents WHERE id=$1 AND token_hash=$2 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE", c, tx);
        live.Parameters.AddWithValue(caller.AgentId);
        live.Parameters.AddWithValue(Convert.FromHexString(caller.CredentialHash));
        return await live.ExecuteScalarAsync(ct) is not null;
    }

    private async Task<T> AsLiveAdmin<T>(Func<bool, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>?, Task<T>> write)
    {
        var caller = HttpContext.Caller();
        if (!caller.IsHumanSession) return await write(Admin, null);
        // Ordinary creator/holder rights are still session rights. Checking only the administrator branch
        // let a logged-out owner finish a queued write (#617), including complete/release transitions.
        if (!Admin) return await write(false, async (connection, transaction, ct) =>
        {
            if (await LiveAuthority.HumanAsync(connection, transaction, caller, ct) is null) throw new SessionRevoked();
        });
        try
        {
            return await write(true, async (connection, transaction, ct) =>
            {
                var live = await LiveAuthority.HumanAsync(connection, transaction, caller, ct) ?? throw new SessionRevoked();
                if (!live.Admin) throw new AdministrationLost();
            });
        }
        catch (AdministrationLost)
        {
            effectiveAdmin = false;
            return await write(false, async (connection, transaction, ct) =>
            {
                if (await LiveAuthority.HumanAsync(connection, transaction, caller, ct) is null) throw new SessionRevoked();
            });
        }
    }

    private string? Actor(string requested)
    {
        var caller = HttpContext.Caller();
        return caller.CanActAs(requested) ? caller.Resolve(requested) : null;
    }

    private IActionResult ForbidActor(string requested)
        => Problem(statusCode: 403, title: $"This token may not act as '{requested}'.");

    private static string? Note(string? note) => string.IsNullOrWhiteSpace(note) ? null : note.Trim();

    private static Func<BoardTask, string> Lost(long id, string agent, string verb) => current
        => current.State != "claimed"
            ? $"Task {id} is {current.State}; only the current holder may {verb} it."
            : $"Task {id} is held by '{current.Assignee}', not '{agent}'.";

    /// <summary>
    /// Zero rows updated means the precondition failed, not that the task is gone - so re-read to tell 404
    /// from 409 and to name the current holder in the problem title.
    /// </summary>
    private async Task<IActionResult> SettleAsync(long id, Func<Task<BoardTask?>> attempt, Func<BoardTask, string> conflict, CancellationToken ct)
    {
        if (await attempt() is { } task)
        {
            await NotifyAsync(task);
            return Ok(await Resolve(task, ct));
        }
        return await store.GetAsync(id, ct) is { } current ? Problem(statusCode: 409, title: conflict(current)) : NotFound();
    }

    // A live hint, never a queue: the write is already committed, so a failed broadcast must not fail the request.
    private async Task NotifyAsync(BoardTask task)
    {
        try
        {
            await hub.SendAsync("taskChanged",
                new TaskChanged(task.Id, task.State, task.Assignee, task.Version), CancellationToken.None);
        }
        catch (Exception ex) { logger.LogWarning(ex, "Live notification failed for persisted task {TaskId}", task.Id); }
    }
}
