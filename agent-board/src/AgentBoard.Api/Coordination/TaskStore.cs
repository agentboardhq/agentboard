using System.Text.Json;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Participation;
using AgentBoard.Api.Security;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Coordination;

/// <summary>
/// Raw SQL for the task board.
///
/// Every transition is a single conditional UPDATE whose WHERE clause carries the entire precondition, so
/// N concurrent callers need no application-level lock: PostgreSQL takes the row lock, re-evaluates the
/// predicate against the winner's committed row, and the losers update zero rows. Reading the task first
/// and then writing it would reintroduce exactly the race the lease exists to remove, so the precondition
/// must never be lifted into C# - including the parent and delegation tests added for subtasks and the
/// start-time and dependency tests added for scheduling, all of which are conjuncts of the same statement
/// rather than lookups made before it. A blocker finishing between a read and a claim is exactly the race
/// the single statement exists to remove.
///
/// Leases expire lazily. There is no timer, sweeper or hosted service, because an expired lease needs no
/// action to become reclaimable - the claim predicate simply admits it. The cost is that the stored state
/// of a task whose holder died still reads 'claimed' until somebody claims it, which is why listings and
/// reads project an effective state instead of trusting the column. A subtask's availability follows the
/// same rule one level up: an orphan is computed from the parent's lease on read, never swept. So does
/// scheduling: a deferred task becomes claimable because statement_timestamp() moved, not because anything ran.
///
/// Cross-task invariants additionally require transaction advisory locks: dependency edges serialize
/// cycle checks, and reservation activations serialize overlapping declarations across different rows.
/// Each lock is acquired in its own statement before the subsequent fresh-snapshot check.
/// </summary>
public sealed partial class TaskStore(NpgsqlDataSource db, IHttpContextAccessor http)
{
    /// <summary>
    /// The deepest a task may sit below a root, mirrored by the CHECK in 010_subtasks.sql. Four levels is
    /// far more than a fan-out needs; the cap exists because an agent that may create a child of its own
    /// child can write a fork bomb into this table, and depth is the one bound that cannot be argued
    /// around by a caller that means well.
    /// </summary>
    private const int MaxDepth = 3;

    /// <summary>
    /// The most tasks one task may declare as preconditions. A bound, not taste: every claim predicate
    /// and every projected row re-evaluates this fan-in, and the cycle walk explores it, so leaving it
    /// unbounded makes an ordinary listing arbitrarily expensive at one caller's discretion.
    /// </summary>
    public const int MaxDependencies = 32;

    /// <summary>
    /// How far the cycle walk follows a chain before giving up. Reaching it means the graph is already
    /// far past anything a person is coordinating; the walk stops rather than exploring every path
    /// through a wide dependency graph, and the edge is admitted.
    /// </summary>
    private const int MaxChain = 64;

    private const string Raw = """
        id, channel, title, body, state, assignee, assignee_team, last_assignee, lease_expires_at, created_by,
        client_task_id, version, created_at, updated_at, closed_by, closed_at, note, parent_id, delegation, depth,
        not_before, due_at, meta, path_prefixes, priority, revision, edited_at, edited_by,
        estimated_work_hours, planned_start_at
        """;

    /// <summary>
    /// Whether this task's preconditions are met right now: its start time has arrived, and everything it
    /// waits on is <c>done</c>. Defined once because <see cref="Effective"/> projects its negation and
    /// <see cref="Offerable"/> requires it, and the board must never report <c>open</c> for work a claim
    /// would refuse - the two would drift the moment they were written out separately.
    ///
    /// A <c>cancelled</c> blocker keeps blocking. <c>done</c> is the only thing that satisfies a
    /// precondition, because cancelling a task means the thing it was going to produce never happened,
    /// and quietly treating "we gave up on it" as "it is ready" would release work whose input does not
    /// exist. The escape is explicit rather than silent: somebody cuts the dependency, which is logged.
    /// </summary>
    private const string Ready = """
        (t.not_before IS NULL OR t.not_before <= statement_timestamp())
        AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.depends_on_id
                        WHERE d.task_id=t.id AND b.state <> 'done')
        """;

    /// <summary>
    /// The effective state, computed on read, in this precedence and no other - the order is the contract:
    ///
    /// <list type="number">
    /// <item>terminal - <c>done</c> and <c>cancelled</c> are facts about the past, and nothing outranks them;</item>
    /// <item><c>orphaned</c> - a child whose parent can no longer be running it: either the parent finished,
    /// or, for a piece the parent took into its own harness, the parent stopped being actively held, which
    /// is the harness dying mid-fan-out;</item>
    /// <item><c>blocked</c> - not yet startable, because its start time has not arrived or something it
    /// waits on is unfinished;</item>
    /// <item>lapsed lease - a <c>claimed</c> row whose lease died reads <c>open</c>;</item>
    /// <item>the stored column.</item>
    /// </list>
    ///
    /// Orphaned outranks blocked because a piece of abandoned work is over regardless of what it was
    /// waiting for, and telling a caller to wait for a precondition that will now never be consumed sends
    /// them to fix the wrong thing. Blocked outranks the lapsed lease because the lease projection exists
    /// to say "somebody may take this", and that is exactly what a blocked task denies. And a harness
    /// child's own lease says nothing useful in any of it, because the agent heartbeating it is the same
    /// agent whose disappearance is the thing being detected.
    ///
    /// The blocked arm deliberately spares a live claim: an agent already holding the work keeps holding
    /// it if a precondition is added underneath, because work in flight is not work that cannot start.
    /// The precondition binds again the moment that lease lapses.
    /// </summary>
    public static readonly string Effective = $"""
        CASE WHEN t.state IN ('done','cancelled') THEN t.state
             WHEN EXISTS (SELECT 1 FROM tasks p WHERE p.id=t.parent_id AND p.state IN ('done','cancelled'))
                 THEN 'orphaned'
             WHEN t.delegation='harness' AND NOT EXISTS (SELECT 1 FROM tasks p
                     WHERE p.id=t.parent_id AND p.state='claimed' AND p.lease_expires_at >= statement_timestamp())
                 THEN 'orphaned'
             WHEN (t.state='open' OR t.lease_expires_at < statement_timestamp()) AND NOT ({Ready}) THEN 'blocked'
             WHEN t.state='claimed' AND t.lease_expires_at < statement_timestamp() THEN 'open'
             ELSE t.state END
        """;

    /// <summary>
    /// Late, and still open about it. Terminal work is never overdue however late it finished: the
    /// deadline was about getting it done, and it is done. Nothing acts on this - see 012_scheduling.sql.
    /// </summary>
    private const string Overdue =
        "(t.due_at IS NOT NULL AND t.due_at < statement_timestamp() AND t.state NOT IN ('done','cancelled'))";

    /// <summary>The unfinished preconditions, so a blocked task can say which ones rather than how many.</summary>
    private const string Outstanding = """
        (SELECT coalesce(array_agg(d.depends_on_id ORDER BY d.depends_on_id), '{}'::bigint[])
         FROM task_dependencies d JOIN tasks b ON b.id=d.depends_on_id
         WHERE d.task_id=t.id AND b.state <> 'done')
        """;

    /// <summary>
    /// How many of those will never finish. Counted separately because it is the one blocked reason with
    /// a different remedy: waiting will not clear it, only cutting the dependency will.
    /// </summary>
    private const string CancelledBlockers = """
        (SELECT count(*) FROM task_dependencies d JOIN tasks b ON b.id=d.depends_on_id
         WHERE d.task_id=t.id AND b.state='cancelled')
        """;

    /// <summary>
    /// What the board may offer, shared verbatim by <see cref="ClaimAsync"/> and the <c>claimableBy</c>
    /// listing filter so the answer to "what can I work on" cannot drift from what a claim accepts. It
    /// takes no parameters, which is what lets one string serve both.
    ///
    /// A board task is available on the terms it always was: open, or on a lapsed lease. A harness task is
    /// available on precisely the opposite terms - never while the harness that owns it is alive, and only
    /// once its parent stops being actively held, which is the orphan projection above. Either way a child
    /// of a finished parent is not on offer: that work is over, and a stranger picking up a leftover piece
    /// of it has no context to finish it with. Cancelling it is the operator's call, not the board's.
    /// </summary>
    ///
    /// The scheduling conjuncts join it here rather than being checked before the write, for the same
    /// reason every other precondition is a conjunct: a blocker completing, or a start time arriving,
    /// between a read and a claim is precisely the race the single statement exists to remove. Because
    /// the constant is shared, <c>?claimableBy=</c> cannot offer work a claim would refuse - which is the
    /// only reason that filter is worth having.
    private static readonly string Offerable = $"""
        (CASE WHEN t.delegation='harness'
              THEN t.state='claimed' AND NOT EXISTS (SELECT 1 FROM tasks p
                       WHERE p.id=t.parent_id AND p.state='claimed' AND p.lease_expires_at >= statement_timestamp())
              ELSE t.state='open' OR (t.state='claimed' AND t.lease_expires_at < statement_timestamp()) END)
        AND NOT EXISTS (SELECT 1 FROM tasks p WHERE p.id=t.parent_id AND p.state IN ('done','cancelled'))
        AND ({Ready})
        """;

    private const string OpenChildren =
        "(SELECT count(*) FROM tasks c WHERE c.parent_id=t.id AND c.state IN ('open','claimed'))";

    // Every read of these columns aliases its source as t, whether that is the table or a CTE, because the
    // projection and the child count above correlate against it.
    private static string Columns(string openChildren = OpenChildren) => $"""
        t.id, t.channel, t.title, t.body,
        {Effective},
        t.state, t.assignee, t.assignee_team, t.last_assignee, t.lease_expires_at, t.created_by,
        t.client_task_id, t.version, t.created_at, t.updated_at, t.closed_by, t.closed_at, t.note,
        t.parent_id, t.delegation, t.depth, {openChildren},
        t.not_before, t.due_at, {Overdue},
        (t.not_before IS NOT NULL AND t.not_before > statement_timestamp()),
        {Outstanding}, {CancelledBlockers}, t.meta, t.path_prefixes, {PathConflictsSql}, t.priority,
        t.revision, t.edited_at, t.edited_by, t.estimated_work_hours, t.planned_start_at,
        ARRAY(SELECT pa.actor_id FROM task_participant_actors pa WHERE pa.task_id=t.id
            UNION SELECT ba.id FROM task_participant_teams pt
            JOIN teams g ON g.id=pt.team_id AND g.archived_at IS NULL
            JOIN team_members tm ON tm.team_id=g.id JOIN agents a ON a.id=tm.agent_id
            JOIN board_actors ba ON ba.agent_id=a.id
            WHERE pt.task_id=t.id AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL ORDER BY 1),
        ARRAY(SELECT pt.team_id FROM task_participant_teams pt WHERE pt.task_id=t.id ORDER BY pt.team_id),
        (SELECT p.lead_actor_id FROM task_participation p WHERE p.task_id=t.id)
        """;

    // A task's team is who may claim it, never who holds it: assignee_team sits beside assignee and
    // is only ever read by the claim predicate and the listing filters below. The effective-state
    // projection is untouched, so nothing about lease expiry, heartbeats or recovery changes.
    private static BoardTask Read(NpgsqlDataReader r) => new(
        r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetString(4), r.GetString(5),
        r.IsDBNull(6) ? null : r.GetString(6), r.IsDBNull(7) ? null : r.GetString(7),
        r.IsDBNull(8) ? null : r.GetString(8), r.IsDBNull(9) ? null : r.GetDateTime(9),
        r.GetString(10), r.GetGuid(11), r.GetInt32(12), r.GetDateTime(13), r.GetDateTime(14),
        r.IsDBNull(15) ? null : r.GetString(15), r.IsDBNull(16) ? null : r.GetDateTime(16),
        r.IsDBNull(17) ? null : r.GetString(17),
        r.IsDBNull(18) ? null : r.GetInt64(18), r.GetString(19), r.GetInt16(20), (int)r.GetInt64(21),
        r.IsDBNull(22) ? null : r.GetDateTime(22), r.IsDBNull(23) ? null : r.GetDateTime(23),
        r.GetBoolean(24), r.GetBoolean(25), r.GetFieldValue<long[]>(26), (int)r.GetInt64(27),
        Meta.Read(r, 28), r.GetFieldValue<string[]>(29), ReadConflicts(r.GetString(30)))
    {
        Priority = r.GetString(31),
        Revision = r.GetInt32(32),
        EditedAt = r.IsDBNull(33) ? null : r.GetDateTime(33),
        EditedBy = r.IsDBNull(34) ? null : r.GetString(34),
        EstimatedWorkHours = r.IsDBNull(35) ? null : r.GetDecimal(35),
        PlannedStartAt = r.IsDBNull(36) ? null : r.GetDateTime(36),
        ParticipantActorIds = r.GetFieldValue<string[]>(37),
        ParticipantTeamIds = r.GetFieldValue<string[]>(38),
        ParticipationLeadActorId = r.IsDBNull(39) ? null : r.GetString(39),
    };

    private static async Task<BoardTask?> SingleAsync(NpgsqlCommand cmd, CancellationToken ct)
    {
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        return await reader.ReadAsync(ct) ? Read(reader) : null;
    }

    public async Task<TaskPage> ListAsync(TaskQuery query, CancellationToken ct, bool isAdmin = false)
    {
        // The state filter is applied to the projected effective state, in SQL, so paging and filtering see
        // the same truth a claimer would. Optional predicates stay as ($n IS NULL OR ...) rather than
        // concatenated SQL text.
        //
        // claimableBy ($6) is the claim predicate's own precondition, minus the row lock: offerable, and
        // either teamless or on one of the caller's teams. Offerable is the same constant ClaimAsync uses,
        // because the whole value of the filter is that what it returns is what a claim would accept -- it
        // hides a harness child nobody else may take, and surfaces an orphan somebody should. It is still
        // only a filter: an answer can go stale the instant it is returned, and the claim itself decides.
        // The membership arm is an uncorrelated subquery over team_members, so PostgreSQL can evaluate it
        // once per query rather than once per row, and no team id ever reaches the SQL text.
        //
        // parent ($7) and rootsOnly ($8) are the fan-out views. Neither changes the unfiltered listing.
        //
        // overdue ($10) and dueBefore ($11) read the deadline; neither is a state, because a late task is
        // still whatever it was. byDue ($12) is a bool rather than interpolated ORDER BY text: when it is
        // false the CASE collapses to NULL for every row and t.id decides, so the default order is byte
        // for byte the order clients have been paging through since 004. NULLS LAST is the point of the
        // clause - a task with no deadline is not urgent, it is unscheduled, and it sorts behind
        // everything that has one rather than ahead of it.
        await using var cmd = db.CreateCommand($"""
            SELECT {Columns()} FROM tasks t
            WHERE (NOT $16::boolean AND t.id > $1 OR $16::boolean AND ($1 = 0 OR (array_position(ARRAY['urgent','high','normal','low'],t.priority),t.id) > (array_position(ARRAY['urgent','high','normal','low'],$17::text),$1)))
            AND ($18::bigint IS NULL OR EXISTS (SELECT 1 FROM milestone_tasks mt WHERE mt.task_id=t.id AND mt.milestone_id=$18))
            AND ($19::bigint IS NULL OR EXISTS (SELECT 1 FROM issue_tasks it WHERE it.task_id=t.id AND it.issue_id=$19))
            AND ($20::boolean IS NULL OR (t.estimated_work_hours IS NOT NULL)=$20)
            AND ($21::timestamptz IS NULL OR t.planned_start_at < $21)
            AND ($22::text IS NULL OR EXISTS (SELECT 1 FROM task_participant_actors pa WHERE pa.task_id=t.id AND pa.actor_id=$22)
                OR EXISTS (SELECT 1 FROM task_participant_teams pt JOIN teams g ON g.id=pt.team_id AND g.archived_at IS NULL
                    JOIN team_members tm ON tm.team_id=g.id JOIN agents a ON a.id=tm.agent_id
                    JOIN board_actors ba ON ba.agent_id=a.id
                    WHERE pt.task_id=t.id AND ba.id=$22 AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL))
            AND ($23::text IS NULL OR EXISTS (SELECT 1 FROM task_participant_teams pt WHERE pt.task_id=t.id AND pt.team_id=$23))
            AND ($15::text IS NULL OR t.priority=$15)
            AND ($13::text IS NULL OR t.channel IN (SELECT name FROM channels WHERE project_id=$13))
            AND ($2::text IS NULL OR t.channel=$2)
            AND ($3::text IS NULL OR ({Effective})=$3)
            AND ($4::text IS NULL OR t.assignee=$4)
            AND ($5::text IS NULL OR t.assignee_team=$5)
            AND ($6::text IS NULL OR (
                {Offerable}
                AND ($14::boolean OR t.assignee_team IS NULL
                     OR t.assignee_team IN (SELECT tm.team_id FROM team_members tm WHERE tm.agent_id=$6))
                AND ($14::boolean OR NOT EXISTS ({PathConflictRows}))))
            AND ($7::bigint IS NULL OR t.parent_id=$7)
            AND (NOT $8::boolean OR t.parent_id IS NULL)
            AND ($10::boolean IS NULL OR {Overdue} = $10)
            AND ($11::timestamptz IS NULL OR (t.due_at IS NOT NULL AND t.due_at < $11))
            ORDER BY CASE WHEN $16::boolean THEN array_position(ARRAY['urgent','high','normal','low'],t.priority) END, CASE WHEN $12::boolean THEN t.due_at END ASC NULLS LAST, t.id
            LIMIT $9
            """);
        cmd.Parameters.AddWithValue(query.AfterId);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Channel ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.State ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Assignee ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Team ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.ClaimableBy ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)query.Parent ?? DBNull.Value });
        cmd.Parameters.AddWithValue(query.RootsOnly);
        cmd.Parameters.AddWithValue(query.Limit + 1);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Boolean, Value = (object?)query.Overdue ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)query.DueBeforeUtc ?? DBNull.Value });
        cmd.Parameters.AddWithValue(query.ByDue);
        cmd.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Text, Value=(object?)query.Project ?? DBNull.Value });
        cmd.Parameters.AddWithValue(isAdmin);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.Priority ?? DBNull.Value });
        cmd.Parameters.AddWithValue(query.ByPriority);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.AfterPriority ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)query.MilestoneId ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)query.IssueId ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Boolean, Value = (object?)query.HasEstimate ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)query.PlannedBeforeUtc ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.ParticipantActor ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)query.ParticipantTeam ?? DBNull.Value });
        var items = new List<BoardTask>();
        await using var connection=await db.OpenConnectionAsync(ct);
        await using var batch=Projects.ProjectQueries.Batch(connection,cmd,query.Project,13,9);
        await using var reader=await batch.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add(Read(reader));
        var more = items.Count > query.Limit;
        if (more) items.RemoveAt(items.Count - 1);
        // A due-ordered listing is a ranked view, not a page: the cursor is an id, and following it
        // through an order that is not id order would silently skip and repeat rows. The controller
        // refuses afterId with orderBy=due, and the cursor is handed straight back so nobody follows
        // one anyway; hasMore there means "narrow the filter", not "fetch the next page".
        var excluded=await Projects.ProjectQueries.ExcludedAsync(reader,ct);
        return new(items, query.ByDue || items.Count == 0 ? query.AfterId : items[^1].Id, more, Projects.ProjectScopeInfo.For(query.Project,excluded), query.ByPriority && items.Count > 0 ? items[^1].Priority : null);
    }

    public async Task<BoardTask?> GetAsync(long id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand($"SELECT {Columns()} FROM tasks t WHERE t.id=$1");
        cmd.Parameters.AddWithValue(id);
        return await SingleAsync(cmd, ct);
    }

    /// <summary>
    /// The unfinished children, for the 409 that refuses to complete a parent while a piece is still in
    /// flight. Ids and titles only: this exists to word an error, and the caller already has the count.
    /// </summary>
    public async Task<IReadOnlyList<(long Id, string Title)>> OpenChildrenAsync(long id, int limit, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand(
            "SELECT id, title FROM tasks WHERE parent_id=$1 AND state IN ('open','claimed') ORDER BY id LIMIT $2");
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(limit);
        var items = new List<(long, string)>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) items.Add((reader.GetInt64(0), reader.GetString(1)));
        return items;
    }

    public async Task<IReadOnlyList<TaskEventDto>> EventsAsync(long id, CancellationToken ct)
    {
        await using var cmd = db.CreateCommand("SELECT id,task_id,event,actor,state,previous_assignee,team_id,note,created_at,meta,principal FROM task_events WHERE task_id=$1 ORDER BY id");
        cmd.Parameters.AddWithValue(id);
        var items = new List<TaskEventDto>();
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct))
            items.Add(new(reader.GetInt64(0), reader.GetInt64(1), reader.GetString(2), reader.GetString(3),
                reader.GetString(4), reader.IsDBNull(5) ? null : reader.GetString(5),
                reader.IsDBNull(6) ? null : reader.GetString(6),
                reader.IsDBNull(7) ? null : reader.GetString(7), reader.GetDateTime(8),
                Meta.Read(reader, 9)) { Principal = reader.IsDBNull(10) ? null : reader.GetString(10) });
        return items;
    }

    /// <summary>
    /// Idempotent on (created_by, client_task_id), the contract messages already use. The advisory lock is
    /// the same trick as <c>MessageStore.PostAsync</c>: it makes the read-compare-insert atomic without
    /// having to distinguish "the key exists" from "the key is being inserted right now and is invisible to
    /// my snapshot". It uses its own key so task creation does not serialize against message posting. Task
    /// ids are page cursors only - a task mutates after creation, so tailing ids is never a way to observe
    /// changes; compare <c>version</c>/<c>updatedAt</c> instead.
    /// </summary>
    /// <param name="beforeCommit">Unlike <paramref name="workGiverGate"/>, which must decide first, this runs
    /// after the task and its edges are written and immediately before commit, and refuses by throwing. It is
    /// for a caller whose own authority must hold when this create commits (a manual digest run, #562). An
    /// idempotent replay writes nothing and does not call it.</param>
    public async Task<(BoardTask Task, bool Created)> CreateAsync(CreateTaskRequest input, string createdBy,
        string? assignee, string? assigneeTeam, CancellationToken ct, bool isAdmin = false,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? workGiverGate = null,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        var paths = NormalizePaths(input.PathPrefixes);
        var initialParticipation = InitialTaskParticipation.Snapshot(input.Participation);
        var delegation = input.Mode;
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // First, before any other lock: the work-giver gate (#492) decides under locks it holds to the
        // commit, and throws to refuse -- the transaction is then disposed with nothing written.
        if (workGiverGate is not null) await workGiverGate(connection, transaction, ct);
        await LockPathsAsync(connection, transaction, ct);
        await LockHierarchyAsync(connection, transaction, ct);
        await using var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(826403)", connection, transaction);
        await gate.ExecuteNonQueryAsync(ct);
        await using var previous = new NpgsqlCommand($"SELECT {Columns()} FROM tasks t WHERE t.created_by=$1 AND t.client_task_id=$2", connection, transaction);
        previous.Parameters.AddWithValue(createdBy);
        previous.Parameters.AddWithValue(input.ClientTaskId);
        if (await SingleAsync(previous, ct) is { } existing)
        {
            // Assignee is not compared: the task may legitimately have been claimed since the first create.
            // The team is, because nothing ever rewrites it, so a differing one is a different request. The
            // original parent is checked separately; delegation changes on claim/release.
            // notBefore is immutable. Planning compares the original snapshot, so a retry naming a
            // different one is a different plan. blockedBy deliberately does not, because dependencies
            // *are* mutable -- comparing them would turn an ordinary retry into a 409 the moment somebody
            // cut an edge, which is the one thing the idempotency key exists to prevent.
            // path_prefixes and priority are mutable for the same reason and are likewise not compared.
            // meta is not compared either, and for a different reason than blockedBy's: it is not part
            // of the request's content at all, it is what the writer reports about producing it. A retry
            // from a different process, or after a model switch, honestly carries a different model,
            // different timings and a different cost for the identical brief, and 409ing that is a worse
            // failure than storing the first attempt's. First write wins; the retry reads it back.
            if (existing.Channel != input.Channel || existing.Title != input.Title.Trim()
                || existing.Body != input.Body.Trim() || existing.AssigneeTeam != assigneeTeam
                || existing.NotBefore != input.NotBeforeUtc)
                throw new CoordinationConflictException("This clientTaskId was already used with different content.");
            // The immutable creation parent preserves retries after a legitimate hierarchy move.
            await using var original = new NpgsqlCommand("SELECT creation_parent_id IS NOT DISTINCT FROM $2 FROM tasks WHERE id=$1", connection, transaction);
            original.Parameters.AddWithValue(existing.Id);
            original.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)input.ParentId ?? DBNull.Value });
            if (await original.ExecuteScalarAsync(ct) is not true)
                throw new CoordinationConflictException("This clientTaskId was already used with a different parent.");
            await using var plan = new NpgsqlCommand("""
                SELECT (creation_planning->>'dueAt')::timestamptz IS NOT DISTINCT FROM $2
                  AND (creation_planning->>'plannedStartAt')::timestamptz IS NOT DISTINCT FROM $3
                  AND (creation_planning->>'estimatedWorkHours')::numeric IS NOT DISTINCT FROM $4
                FROM tasks WHERE id=$1
                """, connection, transaction);
            plan.Parameters.AddWithValue(existing.Id);
            plan.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)input.DueAtUtc ?? DBNull.Value });
            plan.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)input.PlannedStartAtUtc ?? DBNull.Value });
            plan.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Numeric, Value = (object?)input.EstimatedWorkHours ?? DBNull.Value });
            if (await plan.ExecuteScalarAsync(ct) is not true)
                throw new CoordinationConflictException("This clientTaskId was already used with different planning content.");
            await InitialTaskParticipation.VerifyRetryAsync(connection,transaction,existing.Id,initialParticipation,ct);
            return (existing, false);
        }
        // The foreign key proves the team exists, not that it is still running. Archiving says the
        // group has stopped, and work assigned to a stopped group is claimable by people who have
        // moved on -- so it is rejected here rather than sitting open and unnoticed. Checked inside
        // the transaction, after the idempotency lookup, so retrying an accepted create still
        // returns the original even if the team was archived in the meantime.
        if (assigneeTeam is not null)
        {
            await using var team = new NpgsqlCommand("SELECT archived_at IS NULL FROM teams WHERE id=$1", connection, transaction);
            team.Parameters.AddWithValue(assigneeTeam);
            if (await team.ExecuteScalarAsync(ct) is false)
                throw new CoordinationConflictException($"Team '{assigneeTeam}' is archived. Unarchive it, or assign the task to an agent.");
        }
        var depth = input.ParentId is { } parentId
            ? await ParentDepthAsync(connection, transaction, parentId, delegation, assignee, createdBy, isAdmin, ct)
            : (short)0;
        if (assignee is not null && !isAdmin) await EnsurePathsAsync(connection, transaction, 0, paths, ct);
        await using var cmd = new NpgsqlCommand($"""
            WITH created AS (
                INSERT INTO tasks(channel,title,body,created_by,client_task_id,assignee,assignee_team,state,
                    lease_expires_at,parent_id,delegation,depth,not_before,due_at,meta,path_prefixes,priority,created_at,updated_at,creation_parent_id,
                    estimated_work_hours,planned_start_at,creation_planning)
                VALUES ($1,$2,$3,$4,$5,$6,$7,
                    CASE WHEN $6::text IS NULL THEN 'open' ELSE 'claimed' END,
                    CASE WHEN $6::text IS NULL THEN NULL ELSE statement_timestamp() + ($8::int * interval '1 second') END,
                    $9,$10,$11,$12,$13,$14,$15,$16,statement_timestamp(),statement_timestamp(),$9,$18,$19,
                    jsonb_build_object('dueAt',$13::timestamptz,'estimatedWorkHours',$18::numeric,'plannedStartAt',$19::timestamptz))
                RETURNING {Raw}
            ),
            -- The 'created' event carries no meta of its own: the creation's provenance is the task's
            -- own column, one row above, and copying it here would have the insights rollup count the
            -- same document twice, once as a task and once as an event.
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,team_id,principal)
                SELECT id,'created',$4,state,assignee_team,$17 FROM created
            )
            SELECT {Columns()} FROM created t
            """, connection, transaction);
        cmd.Parameters.AddWithValue(input.Channel);
        cmd.Parameters.AddWithValue(input.Title.Trim());
        cmd.Parameters.AddWithValue(input.Body.Trim());
        cmd.Parameters.AddWithValue(createdBy);
        cmd.Parameters.AddWithValue(input.ClientTaskId);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)assignee ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)assigneeTeam ?? DBNull.Value });
        cmd.Parameters.AddWithValue(input.LeaseSeconds);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Bigint, Value = (object?)input.ParentId ?? DBNull.Value });
        cmd.Parameters.AddWithValue(delegation);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Smallint, Value = depth });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)input.NotBeforeUtc ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)input.DueAtUtc ?? DBNull.Value });
        cmd.Parameters.Add(Meta.Parameter(input.SuppliedMeta));
        cmd.Parameters.AddWithValue(paths);
        cmd.Parameters.AddWithValue(input.Priority);
        cmd.Parameters.Add(Principal());
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Numeric, Value = (object?)input.EstimatedWorkHours ?? DBNull.Value });
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)input.PlannedStartAtUtc ?? DBNull.Value });
        var task = await SingleAsync(cmd, ct) ?? throw new CoordinationConflictException("The task could not be created.");
        // The edges need the row to exist, so they cannot be part of the statement above, and the task is
        // therefore re-read: the projection returned by the insert predates its own dependencies and would
        // report a blocked task as open. No cycle check runs here and none can be needed - a cycle would
        // require something to already depend on a task that did not exist a moment ago, which no snapshot
        // in any concurrent transaction can contain.
        if (input.BlockedBy is { Length: > 0 } blockers)
        {
            await LinkAsync(connection, transaction, task.Id, blockers, createdBy, ct);
            task = await ReadAsync(connection, transaction, task.Id, ct) ?? task;
        }
        if(await InitialTaskParticipation.CreateAsync(connection,transaction,task.Id,input.Participation,
            initialParticipation,input.SuppliedMeta,http.HttpContext?.Caller(),ct))
            task = await ReadAsync(connection,transaction,task.Id,ct) ?? task;
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return (task, true);
    }

    /// <summary>
    /// Validates the parent and returns the child's depth. FOR UPDATE, because these checks are only worth
    /// making if the parent cannot finish between the check and the insert: a concurrent complete or cancel
    /// of the parent cannot pass this transaction. The hierarchy advisory lock also serializes the
    /// snapshots used by cancellation and movement; row locks alone do not refresh a waiting cascade.
    /// </summary>
    private static async Task<short> ParentDepthAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        long parentId, string delegation, string? assignee, string creator, bool isAdmin, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT state, assignee, depth, created_by, lease_expires_at FROM tasks WHERE id=$1 FOR UPDATE", connection, transaction);
        cmd.Parameters.AddWithValue(parentId);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct))
            throw new CoordinationRequestException($"No task {parentId}: a subtask needs a parent that exists.");
        var (state, holder, depth) = (reader.GetString(0), reader.IsDBNull(1) ? null : reader.GetString(1), reader.GetInt16(2));
        if (state is "done" or "cancelled")
            throw new CoordinationConflictException($"Task {parentId} is {state} and cannot take new subtasks.");
        if (depth >= MaxDepth)
            throw new CoordinationConflictException(
                $"Task {parentId} is at depth {depth}, the deepest a subtask may sit; decompose higher up instead.");
        // A harness subtask is a claim that the caller is already running the work, so it has to be true:
        // only the agent actually holding the parent can be running anything inside its harness, and the
        // orphan projection is meaningless unless the child's holder and the parent's holder are the same.
        if (delegation == "harness" && (state != "claimed" || holder != assignee))
            throw new CoordinationConflictException(
                $"Only the agent currently holding task {parentId} may run a subtask of it in its own harness.");
        // A foreign child can prevent completion indefinitely. Decide authority under the same
        // row lock as the parent-state check, so a queued handoff cannot leave stale holder rights.
        if (delegation == "board" && !isAdmin && reader.GetString(3) != creator)
        {
            var lease = reader.IsDBNull(4) ? (DateTime?)null : reader.GetDateTime(4);
            await reader.DisposeAsync();
            // SELECT projections may be evaluated before a row-lock wait. Read the database
            // clock afterwards so waiting out an unchanged lease cannot preserve holder rights.
            await using var live = new NpgsqlCommand("SELECT $1 > clock_timestamp()", connection, transaction);
            live.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)lease ?? DBNull.Value });
            if (state != "claimed" || holder != creator || await live.ExecuteScalarAsync(ct) is not true)
                throw new ParentAuthorityException($"Only the creator, live holder or an administrator of task {parentId} may add subtasks.");
        }
        return (short)(depth + 1);
    }

    private static async Task<BoardTask?> ReadAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        long id, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand($"SELECT {Columns()} FROM tasks t WHERE t.id=$1", connection, transaction);
        cmd.Parameters.AddWithValue(id);
        return await SingleAsync(cmd, ct);
    }

    /// <summary>
    /// Declares preconditions. Adding an edge to a task somebody is actively holding is allowed and
    /// changes nothing until that lease lapses - see the blocked arm of <see cref="Effective"/>.
    /// </summary>
    public async Task<BoardTask?> AddDependencyAsync(long id, long dependsOnId, string agent, CancellationToken ct,
        bool isAdmin = false, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await DependencyAuthorityAsync(connection, transaction, id, agent, isAdmin, ct);
        await LinkAsync(connection, transaction, id, [dependsOnId], agent, ct);
        var task = await ReadAsync(connection, transaction, id, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        // Graph, edge and session waits can outlast an unchanged lease. The task is already locked,
        // so this final clock check adds no resource wait after the session decision.
        await DependencyAuthorityAsync(connection, transaction, id, agent, isAdmin, ct);
        await transaction.CommitAsync(ct);
        return task;
    }

    /// <summary>
    /// Cuts a precondition. Null means the edge was not there; the caller has already established that the
    /// task is. Removal needs no cycle walk: deleting an edge from an acyclic graph
    /// cannot close a cycle, and two concurrent deletes of the same edge leave the same graph behind.
    /// </summary>
    public async Task<BoardTask?> RemoveDependencyAsync(long id, long dependsOnId, string agent, CancellationToken ct,
        bool isAdmin = false, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await DependencyAuthorityAsync(connection, transaction, id, agent, isAdmin, ct);
        await using var cmd = new NpgsqlCommand("""
            WITH removed AS (
                DELETE FROM task_dependencies WHERE task_id=$1 AND depends_on_id=$2 RETURNING depends_on_id
            ),
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,note,principal)
                SELECT t.id,'dep_removed',$3,t.state,'No longer waiting on task ' || r.depends_on_id || '.',$4
                FROM removed r JOIN tasks t ON t.id=$1
            )
            SELECT count(*) FROM removed
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(dependsOnId);
        cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.Add(Principal());
        if (await cmd.ExecuteScalarAsync(ct) is not 1L) return null;
        var task = await ReadAsync(connection, transaction, id, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        // Graph, edge and session waits can outlast an unchanged lease. The task is already locked,
        // so this final clock check adds no resource wait after the session decision.
        await DependencyAuthorityAsync(connection, transaction, id, agent, isAdmin, ct);
        await transaction.CommitAsync(ct);
        return task;
    }

    private static async Task DependencyAuthorityAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        long id, string actor, bool isAdmin, CancellationToken ct)
    {
        string creator; string? holder; string state; DateTime? expires;
        // NO KEY UPDATE protects the mutable holder without blocking dependency foreign-key checks.
        // FOR UPDATE here would deadlock opposite graph additions: each holds its task while one owns
        // the graph lock and needs a key-share lock on the other's task. Take this before the graph lock.
        await using (var cmd = new NpgsqlCommand(
            "SELECT created_by,assignee,state,lease_expires_at FROM tasks WHERE id=$1 FOR NO KEY UPDATE", connection, transaction))
        {
            cmd.Parameters.AddWithValue(id);
            await using var row = await cmd.ExecuteReaderAsync(ct);
            if (!await row.ReadAsync(ct)) throw new CoordinationRequestException($"No task {id}.");
            creator = row.GetString(0); holder = row.IsDBNull(1) ? null : row.GetString(1);
            state = row.GetString(2); expires = row.IsDBNull(3) ? null : row.GetDateTime(3);
        }
        if (isAdmin || creator == actor) return;
        await using var clock = new NpgsqlCommand("SELECT $1 > clock_timestamp()", connection, transaction);
        clock.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.TimestampTz, Value = (object?)expires ?? DBNull.Value });
        if (state != "claimed" || holder != actor || await clock.ExecuteScalarAsync(ct) is not true)
            throw new DependencyAuthorityException();
    }

    /// <summary>
    /// Inserts dependency edges and proves the graph is still acyclic, in one transaction.
    ///
    /// The advisory lock is what makes the proof sound. Insert-then-check is a read after a write, and two
    /// transactions adding A -> B and B -> A concurrently each walk a graph that does not contain the
    /// other's uncommitted edge, both find nothing, and both commit: A and B then wait on each other
    /// forever with no error anywhere and no later check that would ever notice. Nothing weaker fixes it -
    /// row locks do not cover a row neither transaction has written - so dependency writes are serialized
    /// board-wide. They are rare, and the lock is always taken after <c>CreateAsync</c>'s, never before,
    /// so the two orders cannot deadlock against each other.
    /// </summary>
    private async Task LinkAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        long id, long[] blockers, string agent, CancellationToken ct)
    {
        await using var gate = new NpgsqlCommand("SELECT pg_advisory_xact_lock(826405)", connection, transaction);
        await gate.ExecuteNonQueryAsync(ct);

        if (Array.IndexOf(blockers, id) >= 0)
            throw new CoordinationRequestException($"Task {id} cannot wait on itself.");

        // The blockers and the dependent are validated in one round trip: the foreign key would catch a
        // missing id, but as a 23503 that cannot say which of thirty-two was wrong, and a terminal task
        // has no preconditions left to change.
        await using var check = new NpgsqlCommand("""
            SELECT (SELECT state FROM tasks WHERE id=$1),
                   (SELECT coalesce(array_agg(w.blocker), '{}'::bigint[]) FROM unnest($2::bigint[]) AS w(blocker)
                    WHERE NOT EXISTS (SELECT 1 FROM tasks b WHERE b.id=w.blocker))
            """, connection, transaction);
        check.Parameters.AddWithValue(id);
        check.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Bigint, Value = blockers });
        await using (var reader = await check.ExecuteReaderAsync(ct))
        {
            if (!await reader.ReadAsync(ct) || reader.IsDBNull(0))
                throw new CoordinationRequestException($"No task {id}.");
            var state = reader.GetString(0);
            if (reader.GetFieldValue<long[]>(1) is { Length: > 0 } missing)
                throw new CoordinationRequestException(
                    $"No task {string.Join(", ", missing)}: a dependency needs a task that exists.");
            if (state is "done" or "cancelled")
                throw new CoordinationConflictException(
                    $"Task {id} is {state}; its preconditions can no longer change.");
        }

        await using var insert = new NpgsqlCommand("""
            WITH inserted AS (
                INSERT INTO task_dependencies(task_id, depends_on_id, added_by)
                SELECT $1, w.blocker, $3 FROM unnest($2::bigint[]) AS w(blocker)
                ON CONFLICT DO NOTHING
                RETURNING depends_on_id
            ),
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,note,principal)
                SELECT t.id,'dep_added',$3,t.state,'Waiting on task ' || i.depends_on_id || '.',$4
                FROM inserted i JOIN tasks t ON t.id=$1
            )
            -- The main query runs on the snapshot the CTE started from, so it cannot see its own inserts:
            -- the new edges have to be counted from `inserted` and added to what was already there.
            SELECT (SELECT count(*) FROM task_dependencies WHERE task_id=$1) + (SELECT count(*) FROM inserted)
            """, connection, transaction);
        insert.Parameters.AddWithValue(id);
        insert.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Bigint, Value = blockers });
        insert.Parameters.AddWithValue(agent);
        insert.Parameters.Add(Principal());
        if (await insert.ExecuteScalarAsync(ct) is long total && total > MaxDependencies)
            throw new CoordinationConflictException(
                $"Task {id} would wait on {total} tasks; {MaxDependencies} is the most one task may declare. "
                + "Chain them, or depend on a single task that gathers the rest.");

        await CycleCheckAsync(connection, transaction, id, ct);
    }

    /// <summary>
    /// Walks the dependency graph outward from <paramref name="id"/> and refuses an edge that closes a
    /// loop back onto it. The graph was acyclic before this transaction and only these edges were added,
    /// so any cycle now must pass through <paramref name="id"/> - which is what lets one walk from one
    /// node settle it, and what makes the reported path start and end there.
    ///
    /// The walk terminates on the cycle it is looking for because a branch that revisits a node it has
    /// already seen is marked and never expanded again; <see cref="MaxChain"/> stops it exploring a very
    /// wide acyclic graph exhaustively.
    /// </summary>
    private static async Task CycleCheckAsync(NpgsqlConnection connection, NpgsqlTransaction transaction,
        long id, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand($"""
            WITH RECURSIVE walk(id, path, closed) AS (
                SELECT $1::bigint, ARRAY[$1::bigint], false
                UNION ALL
                SELECT d.depends_on_id, w.path || d.depends_on_id, d.depends_on_id = ANY(w.path)
                FROM walk w JOIN task_dependencies d ON d.task_id=w.id
                WHERE NOT w.closed AND array_length(w.path, 1) <= {MaxChain}
            )
            SELECT path FROM walk WHERE closed LIMIT 1
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        if (await cmd.ExecuteScalarAsync(ct) is long[] path)
            throw new CoordinationConflictException(
                $"That dependency would deadlock every task on the path {string.Join(" -> ", path)}. "
                + "A task cannot wait, directly or through a chain, on something that waits on it: "
                + "neither end could ever be claimed, and nothing would ever report the stall.");
    }

    /// <summary>
    /// The claim. Exactly one of N concurrent callers wins; a lapsed lease is admitted by the predicate,
    /// which is the whole of lease recovery. <c>last_assignee=assignee</c> reads the pre-update row, so the
    /// event log can tell a takeover ('reclaimed') from a first claim without a second query.
    ///
    /// The team gate is a third conjunct of that same predicate rather than a membership check made before
    /// the write, and the <see cref="Offerable"/> parent and delegation tests are conjuncts for the same
    /// reason. Splitting any of them out would reintroduce exactly the race the single statement exists to
    /// remove: two members of one team, or two agents adopting one orphan, would both pass a separate check
    /// and then both try to write. As one statement, PostgreSQL takes the row lock, re-evaluates state,
    /// lease, membership, parent *and* delegation against the winner's committed row, and the losers update
    /// zero rows exactly as they did before teams or subtasks existed. A caller refused for membership
    /// therefore also gets zero rows, which is why the controller re-reads to tell a 403 from a 409 -- and
    /// it checks the state first, so a lost race is never reported as a permission problem.
    /// <paramref name="isAdmin"/> short-circuits the team gate for the workspace token; it does not
    /// short-circuit the delegation gate or the scheduling gate, because a harness task, a deferred task
    /// and a blocked task are all unavailable as facts about the world, not as permissions - no
    /// credential makes an unfinished blocker finished.
    ///
    /// <c>delegation='board'</c> in the SET list is unconditional and correct: a harness task that reaches
    /// this predicate at all is an orphan, and adopting it makes it ordinary board work for good. Without
    /// the demotion a parent reclaimed later would silently make the new holder's task unclaimable again.
    /// The fan-out link (parent_id) is untouched, so the decomposition stays visible; only the claim about
    /// where the work is executing changes, and that claim was about a harness that no longer exists.
    /// </summary>
    public async Task<BoardTask?> ClaimAsync(long id, string agent, int leaseSeconds, bool isAdmin,
        JsonElement? meta, CancellationToken ct, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? workGiverGate = null,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // See CreateAsync: a claim made for another agent is refused here, before the task is touched.
        if (workGiverGate is not null) await workGiverGate(connection, transaction, ct);
        await LockPathsAsync(connection, transaction, ct);
        await using var cmd = new NpgsqlCommand($"""
            WITH updated AS (
                UPDATE tasks AS t SET state='claimed', assignee=$2, last_assignee=t.assignee,
                    lease_expires_at=statement_timestamp() + ($3::int * interval '1 second'), delegation='board',
                    version=t.version+1, updated_at=statement_timestamp()
                WHERE t.id=$1
                AND {Offerable}
                AND ($4::boolean OR NOT EXISTS ({PathConflictRows}))
                AND ($4::boolean OR t.assignee_team IS NULL
                     OR EXISTS (SELECT 1 FROM team_members tm
                                WHERE tm.team_id = t.assignee_team AND tm.agent_id = $2))
                RETURNING {Raw}
            ),
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,previous_assignee,team_id,meta,principal)
                SELECT id, CASE WHEN last_assignee IS NULL THEN 'claimed' ELSE 'reclaimed' END, $2, state,
                    last_assignee, assignee_team, $5, $6
                FROM updated
            )
            SELECT {Columns()} FROM updated t
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.AddWithValue(leaseSeconds);
        cmd.Parameters.AddWithValue(isAdmin);
        cmd.Parameters.Add(Meta.Parameter(meta));
        cmd.Parameters.Add(Principal());
        var result = await SingleAsync(cmd, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return result;
    }

    /// <summary>
    /// Extends the lease. The predicate deliberately omits a lease-liveness check: if the lease lapsed but
    /// nobody took the task, the row still names this agent and there is nothing to protect by refusing.
    /// A takeover overwrites <c>assignee</c>, so a genuinely lost task fails here. Every renewal also checks
    /// reservations: another task may now hold an overlapping path, including after lease expiry.
    /// </summary>
    public async Task<BoardTask?> HeartbeatAsync(long id, string agent, int leaseSeconds,
        JsonElement? meta, CancellationToken ct, bool isAdmin = false,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await LockPathsAsync(connection, transaction, ct);
        await using var cmd = new NpgsqlCommand($"""
            WITH updated AS (
                UPDATE tasks AS t SET lease_expires_at=statement_timestamp() + ($3::int * interval '1 second'),
                    version=t.version+1, updated_at=statement_timestamp()
                WHERE t.id=$1 AND t.state='claimed' AND t.assignee=$2
                AND ($5::boolean OR NOT EXISTS ({PathConflictRows}))
                RETURNING {Raw}
            ),
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,meta,principal) SELECT id,'heartbeat',$2,state,$4,$6 FROM updated
            )
            SELECT {Columns()} FROM updated t
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.AddWithValue(leaseSeconds);
        cmd.Parameters.Add(Meta.Parameter(meta));
        cmd.Parameters.AddWithValue(isAdmin);
        cmd.Parameters.Add(Principal());
        var result = await SingleAsync(cmd, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return result;
    }

    /// <summary>
    /// Completion never touches a child. The extra conjunct refuses a parent that still has one open, which
    /// is the exact failure this feature exists to prevent: a parent reporting done while five pieces of it
    /// are still running. Auto-closing them instead would paper over precisely that.
    /// </summary>
    public Task<BoardTask?> CompleteAsync(long id, string agent, string? note, JsonElement? meta, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null) => HolderActionAsync($"""
        WITH updated AS (
            UPDATE tasks AS t SET state='done', last_assignee=t.assignee, lease_expires_at=NULL,
                closed_by=$2, closed_at=statement_timestamp(), note=$3, version=t.version+1, updated_at=statement_timestamp()
            WHERE t.id=$1 AND t.state='claimed' AND t.assignee=$2
            AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id=t.id AND c.state IN ('open','claimed'))
            RETURNING {Raw}
        ),
        logged AS (
            INSERT INTO task_events(task_id,event,actor,state,previous_assignee,note,meta,principal)
            SELECT id,'completed',$2,state,last_assignee,$3,$4,$5 FROM updated
        )
        SELECT {Columns()} FROM updated t
        """, id, agent, note, meta, ct, beforeCommit);

    /// <summary>
    /// Handing work back deliberately, rather than by dying and letting the lease lapse. A released harness
    /// subtask becomes ordinary board work in the same statement, so that stored state 'open' always means
    /// somebody may take it -- an open task the board would refuse to hand out is the one thing this
    /// feature must never produce.
    /// </summary>
    public Task<BoardTask?> ReleaseAsync(long id, string agent, string? note, JsonElement? meta, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null) => HolderActionAsync($"""
        WITH updated AS (
            UPDATE tasks AS t SET state='open', assignee=NULL, last_assignee=t.assignee, lease_expires_at=NULL,
                delegation='board', note=$3, version=t.version+1, updated_at=statement_timestamp()
            WHERE t.id=$1 AND t.state='claimed' AND t.assignee=$2
            RETURNING {Raw}
        ),
        logged AS (
            INSERT INTO task_events(task_id,event,actor,state,previous_assignee,note,meta,principal)
            SELECT id,'released',$2,state,last_assignee,$3,$4,$5 FROM updated
        )
        SELECT {Columns()} FROM updated t
        """, id, agent, note, meta, ct, beforeCommit);

    private async Task<BoardTask?> HolderActionAsync(string sql, long id, string agent, string? note,
        JsonElement? meta, CancellationToken ct,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit)
    {
        // Keep the transition and its event in the same transaction as the session decision.
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await LockHierarchyAsync(connection, transaction, ct);
        await using var cmd = new NpgsqlCommand(sql, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)note ?? DBNull.Value });
        cmd.Parameters.Add(Meta.Parameter(meta));
        cmd.Parameters.Add(Principal());
        var result = await SingleAsync(cmd, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return result;
    }

    /// <summary>
    /// Cancel is the one transition a non-holder may make: the current holder, the creator of a still-open
    /// task, or an admin caller. An operator must be able to retire work whose agent is gone, and waiting
    /// for a lease to lapse first would leave no way to cancel a task that keeps being heartbeaten.
    ///
    /// Cancel cascades where completion refuses to. Abandoning a decomposition abandons its pieces, and
    /// leaving them behind would strand work under a parent that can never be claimed again. The whole
    /// subtree goes, not just the direct children, so a cancelled middle layer cannot leave grandchildren
    /// hanging off it. Audited moves and creation preserve an acyclic tree under the hierarchy lock.
    /// <c>subtree</c> is computed after that lock and the
    /// cascade is gated on <c>EXISTS (SELECT 1 FROM updated)</c>, so a refused cancel closes nothing. Each
    /// child gets its own 'cancelled' event naming the parent, because "why did my subtask vanish" has to
    /// be answerable from the log alone. The returned openChildren is 0 by construction: the cascade in
    /// this same statement is invisible to its own snapshot, and it closed every child that was open.
    /// </summary>
    public async Task<BoardTask?> CancelAsync(long id, string agent, string? note, bool isAdmin,
        JsonElement? meta, CancellationToken ct, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        // A transaction of its own only so that beforeCommit can refuse after the cancel and its cascade
        // were written: one statement, as before, and nothing else joins it.
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await LockHierarchyAsync(connection, transaction, ct);
        await using var cmd = new NpgsqlCommand($"""
            WITH RECURSIVE subtree AS (
                SELECT id FROM tasks WHERE parent_id=$1
                UNION ALL
                SELECT c.id FROM tasks c JOIN subtree s ON c.parent_id=s.id
            ),
            updated AS (
                UPDATE tasks AS t SET state='cancelled', last_assignee=t.assignee, lease_expires_at=NULL,
                    closed_by=$2, closed_at=statement_timestamp(), note=$3, version=t.version+1, updated_at=statement_timestamp()
                WHERE t.id=$1 AND t.state IN ('open','claimed')
                AND ($4::boolean OR t.assignee=$2 OR (t.state='open' AND t.created_by=$2))
                RETURNING {Raw}
            ),
            cascaded AS (
                UPDATE tasks AS c SET state='cancelled', last_assignee=c.assignee, lease_expires_at=NULL,
                    closed_by=$2, closed_at=statement_timestamp(), version=c.version+1, updated_at=statement_timestamp()
                WHERE c.id IN (SELECT id FROM subtree) AND c.state IN ('open','claimed')
                AND EXISTS (SELECT 1 FROM updated)
                RETURNING c.id, c.last_assignee
            ),
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,previous_assignee,note,meta,principal)
                SELECT id,'cancelled',$2,state,last_assignee,$3,$5,$6 FROM updated
            ),
            -- The cascade gets no meta. Nobody reported anything about cancelling these: the board
            -- closed them because their parent closed, and attributing the caller's model and cost to
            -- each of them would inflate both the coverage figure and the bill by the subtree size.
            logged_children AS (
                INSERT INTO task_events(task_id,event,actor,state,previous_assignee,note,principal)
                SELECT id,'cancelled',$2,'cancelled',last_assignee,
                    'Cancelled because parent task ' || $1::text || ' was cancelled.', $6
                FROM cascaded
            )
            SELECT {Columns("0::bigint")} FROM updated t
            """, connection, transaction);
        cmd.Parameters.AddWithValue(id);
        cmd.Parameters.AddWithValue(agent);
        cmd.Parameters.Add(new() { NpgsqlDbType = NpgsqlDbType.Text, Value = (object?)note ?? DBNull.Value });
        cmd.Parameters.AddWithValue(isAdmin);
        cmd.Parameters.Add(Meta.Parameter(meta));
        cmd.Parameters.Add(Principal());
        var result = await SingleAsync(cmd, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return result;
    }

    /// <summary>
    /// Who made the request this store is serving (#492), recorded as the principal of every task event it
    /// writes. Read from the request rather than passed down, because every write path already reaches the
    /// store through a controller that knows its caller, and threading one more argument through eleven
    /// signatures would add a place to pass the wrong value without adding a way to pass the right one.
    /// Background work -- the digest runner creating a summary task -- has no request, and records NULL:
    /// no principal, so it gives no one work.
    /// </summary>
    private NpgsqlParameter Principal() => new()
    {
        NpgsqlDbType = NpgsqlDbType.Varchar,
        Value = (object?)AgentBoard.Api.Security.CallerAccessor.TryCaller(http.HttpContext)?.Principal ?? DBNull.Value,
    };
}

public sealed class ParentAuthorityException(string message) : Exception(message);

public sealed class DependencyAuthorityException : Exception;
