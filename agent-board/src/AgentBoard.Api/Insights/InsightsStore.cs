using AgentBoard.Api.Messages;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Insights;

/// <summary>
/// Every statistic the board can answer, aggregated in PostgreSQL.
///
/// Two rules hold throughout. **Nothing is counted in C#**: no endpoint here reads a row per
/// message, task or audit event, because the mistake GET /channels made before 003 -- scanning the
/// whole message table to render a badge -- is the same mistake a dashboard makes fifteen times per
/// load. What C# does is join small already-aggregated result sets to each other.
/// **One endpoint is one round trip**: each public method issues a single <see cref="NpgsqlBatch"/>
/// and walks its result sets, so a dashboard pays one network latency, not one per metric.
///
/// The batch is not a snapshot. Statements run at READ COMMITTED and each takes its own snapshot,
/// so a message committed mid-batch can be inside one figure and outside another. An explicit
/// REPEATABLE READ transaction would fix that for two extra round trips, which is not worth paying
/// so that an operator's total and per-channel counts agree to the row.
///
/// Only one query here reads the whole of a growing table: <see cref="MessageDimsSql"/>, which is
/// what "what does this board cost to read" means. 009_insights.sql records what that costs and
/// where it stops being acceptable.
///
/// Both rules survive project scope. A scoped request is still one batch: the predicate goes into the
/// statements rather than into a second pass, and the figures no project can own are left out of the
/// batch instead of being filtered to nothing -- see <see cref="InsightsScopeInfo"/> for why they are
/// omitted rather than labelled.
/// </summary>
public sealed class InsightsStore(NpgsqlDataSource db)
{
    /// <summary>Cap on listings whose natural size is set by humans -- channels, registered agents,
    /// consumers -- rather than by traffic. Not a page: there is no cursor here, because no insights
    /// endpoint is a way to read board content.</summary>
    private const int MaxRows = 200;

    /// <summary>Enough of a question to recognise it. The full text is one GET /messages away.</summary>
    private const int ExcerptChars = 200;

    private static readonly string[] MessageKinds = ["message", "question", "update", "handoff"];

    // ---------------------------------------------------------------- project scope
    //
    // Every statement that counts project-owned rows takes the selected project as a parameter and
    // narrows itself with one of the three predicates below. The shape is MessageStore's list filter
    // verbatim -- ($n::text IS NULL OR <owner> = $n) -- and the disjunction is load-bearing rather than
    // decorative: Npgsql sends the value with the statement, so the planner folds `NULL::text IS NULL`
    // to true and drops the semi-join entirely. A board-wide request therefore pays nothing at all for
    // the ability to be scoped, and there is one SQL string per statement instead of two that have to
    // be kept saying the same thing.
    //
    // Ownership is reached the way the board stores it and never guessed at: messages and tasks through
    // their channel, task events through their task, wiki pages and revisions from their own column.
    //
    // No migration and no new index, on 009's own terms. The channel semi-join probes channels_project
    // (018) and the page filters probe wiki_pages_project; what is left unindexed is
    // wiki_revisions.project_id, and 009 already decided that table is sized by people rather than by
    // traffic and is read by seq scan -- adding a predicate to a scan that was happening anyway costs
    // nothing to skip. Measure before paying for an index here, as 009 did.

    /// <summary>For a column holding a channel name. <c>$p</c> is the project, or NULL for the board.</summary>
    private static string InChannelProject(string channel, int p)
        => $"(${p}::text IS NULL OR {channel} IN (SELECT name FROM channels WHERE project_id = ${p}))";

    /// <summary>For a column holding a task id.</summary>
    private static string InTaskProject(string taskId, int p)
        => $"(${p}::text IS NULL OR {taskId} IN "
            + $"(SELECT t.id FROM tasks t JOIN channels c ON c.name = t.channel WHERE c.project_id = ${p}))";

    /// <summary>For a table that carries <c>project_id</c> itself.</summary>
    private static string Owned(int p) => $"(${p}::text IS NULL OR project_id = ${p})";

    // ---------------------------------------------------------------- SQL

    // One pass over messages produces the board total, the per-channel rollup and the per-kind
    // rollup. GROUPING SETS rather than three queries because the scan is the cost, not the
    // grouping; grouping() says which set each row came from. A fourth set keyed on the consumer
    // cursors was tried and rejected: it pushed the planner off HashAggregate onto a disk-spilling
    // sort and tripled the time.
    private static readonly string MessageDimsSql = $"""
        SELECT grouping(channel), grouping(kind), channel, kind,
               count(*), coalesce(sum(length(body)), 0), coalesce(max(id), 0),
               count(*) FILTER (WHERE created_at >= $1),
               coalesce(sum(length(body)) FILTER (WHERE created_at >= $1), 0),
               count(*) FILTER (WHERE kind = 'question' AND resolved_at IS NULL),
               min(created_at), max(created_at)
        FROM messages
        WHERE {InChannelProject("channel", 2)}
        GROUP BY GROUPING SETS ((channel), (kind), ())
        """;

    private static readonly string ChannelNamesSql =
        $"SELECT name FROM channels WHERE {Owned(1)} ORDER BY name LIMIT {MaxRows}";

    // What a scoped view is not describing, so X-Project-Excluded reads here the way it reads on a
    // listing: zero means this project is the whole board, a large number means most of the board is
    // out of frame. Owners, not rows -- counting the hidden messages and tasks would mean a second
    // pass over exactly the growing tables every statement above just filtered off, which is the one
    // cost this class exists to refuse. Issued only when scoped; unscoped hides nothing and reports 0.
    private const string ExcludedOwnersSql = """
        SELECT (SELECT count(*) FROM channels WHERE project_id <> $1)
             + (SELECT count(*) FROM wiki_pages
                WHERE project_id <> $1 AND deleted_at IS NULL AND moved_to IS NULL)
        """;

    // count(*) over an id range is an index-only scan on the primary key, so lag stays cheap even
    // for a consumer that is far behind. The oldest unread message is fetched as one row rather
    // than min(created_at) over the range: message ids are allocated under an advisory lock, so id
    // order is commit order and the first row past the cursor is the oldest by construction.
    //
    // Board-wide, and not scopable even in principle: a cursor is a position in the board's single
    // message sequence, so "behind by 40" counts every project's messages between here and the head.
    // Counting only one project's would describe a backlog no consumer actually has to read through.
    // Issued only for an unscoped request; see InsightsScopeInfo for what a scoped response does instead.
    private static readonly string ConsumerLagSql = $"""
        SELECT c.name, c.cursor_id, c.updated_at,
               (SELECT count(*) FROM messages m WHERE m.id > c.cursor_id),
               (SELECT m.created_at FROM messages m WHERE m.id > c.cursor_id ORDER BY m.id LIMIT 1)
        FROM consumers c ORDER BY 4 DESC, c.name LIMIT {MaxRows}
        """;

    // Both served by messages_open_questions, the partial index 003 added for exactly this predicate.
    private static readonly string OpenQuestionsSql = $"""
        SELECT count(*), min(created_at), count(*) FILTER (WHERE created_at < $1)
        FROM messages WHERE kind = 'question' AND resolved_at IS NULL AND {InChannelProject("channel", 2)}
        """;

    private static readonly string OldestOpenQuestionsSql = $"""
        SELECT id, channel, sender, left(body, {ExcerptChars}), created_at
        FROM messages WHERE kind = 'question' AND resolved_at IS NULL AND {InChannelProject("channel", 2)}
        ORDER BY id LIMIT $1
        """;

    // extract(epoch ...) returns numeric in PostgreSQL 14+, which percentile_cont has no overload
    // for, hence the explicit cast. Hours, because that is the unit the answer is read in.
    private static readonly string ResolutionLatencySql = $"""
        SELECT count(*),
               percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (resolved_at - created_at))::double precision / 3600.0),
               percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM (resolved_at - created_at))::double precision / 3600.0),
               max(extract(epoch FROM (resolved_at - created_at))::double precision / 3600.0)
        FROM messages WHERE kind = 'question' AND resolved_at IS NOT NULL AND resolved_at >= $1
              AND {InChannelProject("channel", 2)}
        """;

    private static readonly string QuestionsAskedSql =
        $"SELECT count(*) FROM messages WHERE kind = 'question' AND created_at >= $1 AND {InChannelProject("channel", 2)}";

    private static readonly string OpenQuestionsByChannelSql = $"""
        SELECT channel, count(*), min(created_at) FROM messages
        WHERE kind = 'question' AND resolved_at IS NULL AND {InChannelProject("channel", 1)}
        GROUP BY channel ORDER BY 2 DESC, 1
        """;

    private static readonly string ResolversSql = $"""
        SELECT resolved_by, count(*),
               percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (resolved_at - created_at))::double precision / 3600.0)
        FROM messages WHERE kind = 'question' AND resolved_at >= $1 AND resolved_by IS NOT NULL
              AND {InChannelProject("channel", 3)}
        GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT $2
        """;

    // Borrowed from TaskStore rather than restated. This was a local copy, and it silently fell behind
    // the moment subtasks added 'orphaned' and scheduling added 'blocked': the dashboard would have gone
    // on reporting a blocked task as open while the task list called it blocked. A projection with two
    // definitions has one that is wrong and no test that says which.

    private static readonly string TaskRollupSql = $"""
        SELECT count(*) FILTER (WHERE eff = 'open'), count(*) FILTER (WHERE eff = 'claimed'),
               count(*) FILTER (WHERE state = 'done'), count(*) FILTER (WHERE state = 'cancelled'),
               count(*) FILTER (WHERE eff = 'blocked'), count(*) FILTER (WHERE eff = 'orphaned'),
               count(*) FILTER (WHERE t.state = 'claimed' AND t.lease_expires_at < now()),
               count(*) FILTER (WHERE t.created_at >= $1),
               min(created_at) FILTER (WHERE eff = 'open'),
               percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (closed_at - created_at))::double precision / 3600.0)
                   FILTER (WHERE state = 'done' AND closed_at >= $1),
               percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM (closed_at - created_at))::double precision / 3600.0)
                   FILTER (WHERE state = 'done' AND closed_at >= $1)
        FROM (SELECT t.state, t.lease_expires_at, t.created_at, t.closed_at, {Coordination.TaskStore.Effective} AS eff
              FROM tasks t WHERE {InChannelProject("t.channel", 2)}) t
        """;

    private static readonly string TaskEventCountsSql =
        $"SELECT event, count(*) FROM task_events WHERE created_at >= $1 AND {InTaskProject("task_id", 2)} GROUP BY event";

    // previous_assignee, not actor: the interesting name is the agent that lost the task, because
    // that is the one that died. The actor is whoever happened to pick the work up afterwards.
    private static readonly string ReclaimsByAgentSql = $"""
        SELECT previous_assignee, count(*) FROM task_events
        WHERE event = 'reclaimed' AND created_at >= $1 AND previous_assignee IS NOT NULL
              AND {InTaskProject("task_id", 3)}
        GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT $2
        """;

    // Restricted to tasks created inside the window, so this reads as "work posted this month waited
    // this long to be picked up". Taking the first claim event in the window instead would fold in
    // re-claims of much older tasks and quietly flatter the number.
    private static readonly string TimeToClaimSql = $"""
        SELECT count(*),
               percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (f.at - t.created_at))::double precision / 3600.0)
        FROM tasks t
        CROSS JOIN LATERAL (SELECT min(e.created_at) AS at FROM task_events e WHERE e.task_id = t.id AND e.event = 'claimed') f
        WHERE t.created_at >= $1 AND f.at IS NOT NULL AND {InChannelProject("t.channel", 2)}
        """;

    private static readonly string TasksByChannelSql = $"""
        SELECT channel, count(*) FILTER (WHERE eff = 'open'), count(*) FILTER (WHERE eff = 'claimed'),
               count(*) FILTER (WHERE state = 'done'), count(*) FILTER (WHERE state = 'cancelled'),
               count(*) FILTER (WHERE created_at >= $1)
        FROM (SELECT t.channel, t.state, t.created_at, {Coordination.TaskStore.Effective} AS eff
              FROM tasks t WHERE {InChannelProject("t.channel", 2)}) t
        GROUP BY channel ORDER BY 2 DESC, 1 LIMIT {MaxRows}
        """;

    private static readonly string DailyTaskEventsSql = $"""
        SELECT (created_at AT TIME ZONE 'UTC')::date,
               count(*) FILTER (WHERE event = 'created'), count(*) FILTER (WHERE event = 'claimed'),
               count(*) FILTER (WHERE event = 'reclaimed'), count(*) FILTER (WHERE event = 'completed'),
               count(*) FILTER (WHERE event = 'released'), count(*) FILTER (WHERE event = 'cancelled')
        FROM task_events WHERE created_at >= $1 AND {InTaskProject("task_id", 2)} GROUP BY 1 ORDER BY 1
        """;

    // Ordered by age, not by lease deadline: the question is which work has been held longest, and a
    // dead lease nobody has taken over is the answer that matters.
    private static readonly string OldestLiveClaimsSql = $"""
        SELECT id, channel, title, assignee, lease_expires_at, lease_expires_at < now(), created_at
        FROM tasks WHERE state = 'claimed' AND {InChannelProject("channel", 2)} ORDER BY created_at LIMIT $1
        """;

    // Live pages only, and only their current revision: that is the wiki an agent would actually
    // read. Redirect stubs are prose nobody reads on purpose, and history is not context -- counting
    // every revision would inflate the wiki's cost by its edit count and mean nothing.
    private const string LivePage = "deleted_at IS NULL AND moved_to IS NULL";

    private static readonly string WikiRollupSql = $"""
        SELECT count(*) FILTER (WHERE {LivePage}),
               count(*) FILTER (WHERE deleted_at IS NULL AND moved_to IS NOT NULL),
               count(*) FILTER (WHERE deleted_at IS NOT NULL),
               coalesce(sum(length(markdown)) FILTER (WHERE {LivePage}), 0),
               count(*) FILTER (WHERE {LivePage} AND updated_at < $1),
               count(*) FILTER (WHERE {LivePage} AND updated_at >= $2),
               max(updated_at)
        FROM wiki_pages WHERE {Owned(3)}
        """;

    // wiki_revisions carries its own project_id (018, repaired by 019a), so a revision keeps the
    // ownership it had when it was written. A scoped history is therefore what this project's authors
    // actually did, not what the page's current filing would retell.
    private static readonly string WikiRevisionsSql = $"""
        SELECT count(*), count(DISTINCT updated_by),
               count(*) FILTER (WHERE updated_at >= $1),
               count(DISTINCT updated_by) FILTER (WHERE updated_at >= $1)
        FROM wiki_revisions WHERE {Owned(2)}
        """;

    private static readonly string WikiPagesByCostSql = $"""
        SELECT path, title, version, updated_by, updated_at, length(markdown)
        FROM wiki_pages WHERE {LivePage} AND {Owned(2)} ORDER BY length(markdown) DESC, path LIMIT $1
        """;

    private static readonly string WikiPagesByAgeSql = $"""
        SELECT path, title, version, updated_by, updated_at, length(markdown)
        FROM wiki_pages WHERE {LivePage} AND {Owned(2)} ORDER BY updated_at, path LIMIT $1
        """;

    private static readonly string WikiEditorsSql = $"""
        SELECT updated_by, count(*), count(DISTINCT path), max(updated_at)
        FROM wiki_revisions WHERE updated_at >= $1 AND {Owned(3)}
        GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT $2
        """;

    // Board-wide. An agent is registered to the workspace and works wherever it is asked to, so there
    // is no column that could file one under a project and no honest way to invent it. Issued only for
    // an unscoped request. "Who posts in this project" is a real question and SendersSql answers it.
    private const string AgentRollupSql = """
        SELECT count(*), count(*) FILTER (WHERE disabled_at IS NULL),
               count(*) FILTER (WHERE disabled_at IS NULL AND last_seen_at >= $1),
               count(*) FILTER (WHERE disabled_at IS NULL AND (last_seen_at IS NULL OR last_seen_at < $2))
        FROM agents
        """;

    private static readonly string AgentPresenceSql = $"""
        SELECT id, disabled_at IS NOT NULL, last_seen_at FROM agents
        ORDER BY last_seen_at DESC NULLS LAST, id LIMIT {MaxRows}
        """;

    // The audit trail already records the status of every mutating request, so contention (409) and
    // throttling (429) are free to count: no instrumentation, no counters, no extra write path.
    //
    // Board-wide, all four of them. An audit row records a request -- method, path, status, actor --
    // and deliberately stores no body and no query string, so there is nothing in it to attribute to a
    // project short of re-resolving every path against tables the row does not reference. /insights/errors
    // is these statements and nothing else, which is why it refuses ?project= outright rather than
    // returning a payload whose every field would be a board figure wearing a project's name.
    private const string AuditRollupSql = """
        SELECT count(*), count(*) FILTER (WHERE status >= 400),
               count(*) FILTER (WHERE status = 409), count(*) FILTER (WHERE status = 429),
               count(*) FILTER (WHERE status >= 500)
        FROM audit_events WHERE occurred_at >= $1
        """;

    private const string AuditByStatusSql = """
        SELECT status, count(*) FROM audit_events
        WHERE occurred_at >= $1 AND status >= 400 GROUP BY status ORDER BY 2 DESC, 1 LIMIT $2
        """;

    private const string DailyErrorsSql = """
        SELECT (occurred_at AT TIME ZONE 'UTC')::date, count(*), count(*) FILTER (WHERE status >= 400),
               count(*) FILTER (WHERE status = 409), count(*) FILTER (WHERE status = 429)
        FROM audit_events WHERE occurred_at >= $1 GROUP BY 1 ORDER BY 1
        """;

    private const string ActorErrorsSql = """
        SELECT actor, count(*), count(*) FILTER (WHERE status >= 400),
               count(*) FILTER (WHERE status = 409), count(*) FILTER (WHERE status = 429)
        FROM audit_events WHERE occurred_at >= $1 GROUP BY 1 ORDER BY 3 DESC, 2 DESC, 1 LIMIT $2
        """;

    // Row ids are collapsed so a thousand distinct /tasks/{n}/claim paths group into one route. The
    // rewrite is applied to stored audit text, never to anything a caller supplied.
    private const string RouteErrorsSql = """
        SELECT method, regexp_replace(path, '/[0-9]+', '/{id}', 'g'), count(*), count(*) FILTER (WHERE status >= 400)
        FROM audit_events WHERE occurred_at >= $1 GROUP BY 1, 2 ORDER BY 4 DESC, 3 DESC, 2 LIMIT $2
        """;

    // Days are UTC calendar days, stated explicitly rather than left to the session TimeZone, so the
    // series does not silently re-bucket itself when the server's zone changes.
    private static readonly string DailyActivitySql = $"""
        SELECT (created_at AT TIME ZONE 'UTC')::date, count(*),
               count(*) FILTER (WHERE kind = 'message'), count(*) FILTER (WHERE kind = 'question'),
               count(*) FILTER (WHERE kind = 'update'), count(*) FILTER (WHERE kind = 'handoff'),
               coalesce(sum(length(body)), 0)
        FROM messages WHERE created_at >= $1 AND {InChannelProject("channel", 2)} GROUP BY 1 ORDER BY 1
        """;

    // A sender is an agent, and an agent has no project -- but what it posted does, so a scoped list
    // answers "who writes in this project", which is a real question, rather than pretending the agent
    // itself belongs anywhere. The same agent legitimately appears in two projects with two totals.
    private static readonly string SendersSql = $"""
        SELECT sender, count(*), coalesce(sum(length(body)), 0),
               count(*) FILTER (WHERE kind = 'question'), max(created_at)
        FROM messages WHERE created_at >= $1 AND {InChannelProject("channel", 3)}
        GROUP BY sender ORDER BY 2 DESC, 1 LIMIT $2
        """;

    private static readonly string ResolvedBySenderSql = $"""
        SELECT resolved_by, count(*) FROM messages
        WHERE resolved_at >= $1 AND resolved_by IS NOT NULL AND {InChannelProject("channel", 2)} GROUP BY 1
        """;

    // ---------------------------------------------------------------- reported usage
    //
    // The measured half of "what does this board cost". TokenEstimate.Of guesses from characters and
    // covers every row; this sums what agents wrote down about themselves and covers only the rows
    // that said anything. Neither replaces the other, which is why both travel in the same payload
    // and why Coverage is a field rather than a remark in the documentation.
    //
    // The four surfaces are exactly the four columns 013 added, each in the window by the timestamp
    // that means "this row was written": created_at everywhere except wiki_pages, which is updated in
    // place and whose updated_at is when its current meta was attached. A row appears on exactly one
    // surface, and a task's create meta is on the task rather than on its 'created' event, so nothing
    // here counts the same reported document twice.
    //
    // No index, per 013's conclusion, and the plans for these two statements were measured rather
    // than assumed. On a throwaway postgres:17-bookworm at 013's own scale -- 60,000 messages, 4,000
    // tasks, 40,000 task events, 500 wiki pages, meta on 12% of rows, half of it inside a 30-day
    // window -- the rollup runs 42.8 ms and the by-model breakdown 17.5 ms. Both reach messages
    // through a Bitmap Index Scan on messages_created_at (009) and task_events through
    // task_events_occurred (009); tasks and wiki_pages are seq scans of a few hundred pages, which is
    // what 009 already decided those two tables are worth.
    //
    // Three candidate indexes were built and measured: messages((meta->>'model')),
    // messages(created_at) INCLUDE (meta), and a GIN jsonb_path_ops on messages(meta). The planner
    // used none of them and both times were unchanged (41.7 ms and 17.6 ms, inside the noise). That
    // is 013's own reasoning confirmed: the window predicate is what these select on, they have to
    // read every row inside it to sum anything, and an index on the expression has nothing to skip.

    /// <summary>Which timestamp puts each surface's row inside the window, how the row reaches a
    /// project, and what the row is. All four surfaces are project-owned, so measured cost is the one
    /// board-total figure that narrows completely -- "what has this project spent" has a real answer.</summary>
    private static readonly (string Name, string Table, string At, string Scope, string Counts)[] MetaSurfaces =
    [
        ("messages", "messages", "created_at", InChannelProject("channel", 2), "One row per message posted in the window."),
        ("tasks", "tasks", "created_at", InChannelProject("channel", 2), "One row per task brief written in the window; the create's meta lives here, not on its 'created' event."),
        ("taskEvents", "task_events", "created_at", InTaskProject("task_id", 2), "One row per task transition in the window. Rows the board wrote for itself -- a cascaded cancellation, a dependency edge -- carry no meta and still count in the denominator."),
        ("wikiPages", "wiki_pages", "updated_at", Owned(2), "One row per live or deleted page whose current revision was written in the window. History carries no meta."),
    ];

    /// <summary>Every meta-carrying write in the window, as one relation. <c>$1</c> is the window start
    /// and <c>$2</c> the project, or NULL for the board.</summary>
    private static readonly string MetaWrites = string.Join("\n    UNION ALL ",
        MetaSurfaces.Select(s => $"SELECT '{s.Name}' AS surface, meta FROM {s.Table} WHERE {s.At} >= $1 AND {s.Scope}"));

    /// <summary>A conventional key read as a number, or NULL. Typed rather than cast blindly: meta is
    /// never enforced, so a writer that puts a string in <c>inputTokens</c> has to contribute nothing
    /// rather than fail the whole dashboard with a 22P02.</summary>
    private static string Number(string key)
        => $"CASE WHEN jsonb_typeof(meta->'{key}') = 'number' THEN (meta->>'{key}')::numeric END";

    /// <summary>Carries a measurement, as opposed to a label. This is the coverage numerator and the
    /// filter on every sum below, so "counted" and "covered" cannot mean two different things.</summary>
    private static readonly string HasUsage =
        string.Join(" OR ", Meta.Usage.Select(key => $"jsonb_typeof(meta->'{key}') = 'number'"));

    /// <summary>Token sums are whole numbers because they are counts, and the numeric-to-bigint cast is
    /// what turns a fractional claim into one; the cost keeps its cents. No FILTER is needed: a row
    /// that reported nothing contributes NULL to all four, and sum ignores NULLs.</summary>
    private static readonly string UsageSums = $"""
        coalesce(sum({Number(Meta.InputTokens)}), 0)::bigint AS input_tokens,
        coalesce(sum({Number(Meta.OutputTokens)}), 0)::bigint AS output_tokens,
        coalesce(sum({Number(Meta.CacheReadTokens)}), 0)::bigint AS cache_read_tokens,
        coalesce(sum({Number(Meta.CostUsd)}), 0)::numeric(20,6) AS cost_usd
        """;

    // The board total and the per-surface rollup from one pass, the same GROUPING SETS trick
    // MessageDimsSql uses: the scan is the cost, not the grouping.
    private static readonly string ReportedUsageSql = $"""
        SELECT grouping(surface), surface, count(*),
               count(*) FILTER (WHERE meta IS NOT NULL), count(*) FILTER (WHERE {HasUsage}),
               {UsageSums}
        FROM ({MetaWrites}) w
        GROUP BY GROUPING SETS ((surface), ())
        """;

    // Restricted to rows that reported usage, so the null group is "reported a cost but not a model"
    // rather than "the whole board, most of which said nothing" -- which is the difference between a
    // breakdown and a misreading. Ordered by measured tokens in an outer query, because ORDER BY takes
    // a bare integer as a column position and anything else as an expression: `3 + 4` would be the
    // constant seven, silently ordering by nothing.
    private static readonly string UsageByModelSql = $"""
        SELECT * FROM (
            SELECT meta->>'{Meta.Model}' AS model, count(*) AS writes, {UsageSums}
            FROM ({MetaWrites}) w
            WHERE {HasUsage}
            GROUP BY 1
        ) m ORDER BY m.input_tokens + m.output_tokens DESC, m.model LIMIT {MaxRows}
        """;

    // ---------------------------------------------------------------- endpoints
    //
    // A scoped request stays one batch. The board-wide statements are not filtered and then discarded;
    // they are never issued, and the corresponding block is read as null. That keeps the reader walk
    // and the batch the same shape -- skip an Add, skip the read that consumes it -- and means a scoped
    // dashboard is strictly cheaper than a board-wide one rather than paying for figures it will not
    // show. The excluded-owners count is always last, so "scoped" adds one statement at one end.

    public async Task<InsightsOverview> OverviewAsync(InsightsScope s, CancellationToken ct)
    {
        await using var batch = db.CreateBatch();
        Add(batch, MessageDimsSql, s.From, s.Project);
        Add(batch, ChannelNamesSql, s.Project);
        if (s.BoardWide) Add(batch, ConsumerLagSql);
        Add(batch, OpenQuestionsSql, s.OverdueBefore, s.Project);
        Add(batch, OldestOpenQuestionsSql, s.Top, s.Project);
        Add(batch, ResolutionLatencySql, s.From, s.Project);
        Add(batch, TaskRollupSql, s.From, s.Project);
        Add(batch, TaskEventCountsSql, s.From, s.Project);
        Add(batch, ReclaimsByAgentSql, s.From, s.Top, s.Project);
        Add(batch, TimeToClaimSql, s.From, s.Project);
        Add(batch, WikiRollupSql, s.StaleBefore, s.From, s.Project);
        Add(batch, WikiRevisionsSql, s.From, s.Project);
        Add(batch, WikiPagesByCostSql, s.Top, s.Project);
        if (s.BoardWide)
        {
            Add(batch, AgentRollupSql, s.From, s.StalledBefore);
            Add(batch, AuditRollupSql, s.From);
            Add(batch, AuditByStatusSql, s.From, s.Top);
        }
        Add(batch, ReportedUsageSql, s.From, s.Project);
        Add(batch, UsageByModelSql, s.From, s.Project);
        AddExcluded(batch, s);

        await using var r = await batch.ExecuteReaderAsync(ct);
        var dims = await ReadDimsAsync(r, ct);
        var channelNames = await ReadAllAsync(r, x => x.GetString(0), ct);
        var consumers = s.BoardWide ? await ReadConsumersAsync(r, s, dims.Total.HeadId, ct) : null;
        var questions = await ReadQuestionsAsync(r, s, dims.Kind("question").MessagesInWindow, ct);
        var tasks = await ReadTasksAsync(r, s, ct);
        var wiki = await ReadWikiAsync(r, s, ct);
        var agents = s.BoardWide ? await ReadAgentsAsync(r, s, ct) : null;
        var errors = s.BoardWide ? await ReadErrorsAsync(r, ct) : null;
        var usage = await ReadUsageAsync(r, ct);
        var scope = await ReadScopeAsync(r, s, ct, "consumers", "agents", "errors");

        return new(s.To, scope, s.Window, TokenMethod.Default, Content(dims, wiki, s), usage,
            Channels(dims, channelNames, s), Kinds(dims), consumers, questions, tasks, wiki, agents, errors);
    }

    public async Task<TokenInsights> TokensAsync(InsightsScope s, CancellationToken ct)
    {
        await using var batch = db.CreateBatch();
        Add(batch, MessageDimsSql, s.From, s.Project);
        Add(batch, ChannelNamesSql, s.Project);
        Add(batch, WikiRollupSql, s.StaleBefore, s.From, s.Project);
        Add(batch, WikiRevisionsSql, s.From, s.Project);
        Add(batch, WikiPagesByCostSql, s.Top, s.Project);
        Add(batch, SendersSql, s.From, s.Top, s.Project);
        Add(batch, ResolvedBySenderSql, s.From, s.Project);
        Add(batch, DailyActivitySql, s.From, s.Project);
        Add(batch, ReportedUsageSql, s.From, s.Project);
        Add(batch, UsageByModelSql, s.From, s.Project);
        AddExcluded(batch, s);

        await using var r = await batch.ExecuteReaderAsync(ct);
        var dims = await ReadDimsAsync(r, ct);
        var channelNames = await ReadAllAsync(r, x => x.GetString(0), ct);
        var wiki = await ReadWikiAsync(r, s, ct);
        var senders = await ReadSendersAsync(r, ct);
        var daily = await ReadAllAsync(r, ReadDaily, ct);
        var usage = await ReadUsageAsync(r, ct);
        var scope = await ReadScopeAsync(r, s, ct);

        return new(s.To, scope, s.Window, TokenMethod.Default, Content(dims, wiki, s), usage,
            Channels(dims, channelNames, s), Kinds(dims), wiki.MostExpensive, senders, daily);
    }

    public async Task<ActivityInsights> ActivityAsync(InsightsScope s, CancellationToken ct)
    {
        await using var batch = db.CreateBatch();
        Add(batch, MessageDimsSql, s.From, s.Project);
        Add(batch, ChannelNamesSql, s.Project);
        Add(batch, DailyActivitySql, s.From, s.Project);
        Add(batch, SendersSql, s.From, s.Top, s.Project);
        Add(batch, ResolvedBySenderSql, s.From, s.Project);
        if (s.BoardWide)
        {
            Add(batch, AgentRollupSql, s.From, s.StalledBefore);
            Add(batch, AgentPresenceSql);
            Add(batch, ConsumerLagSql);
        }
        AddExcluded(batch, s);

        await using var r = await batch.ExecuteReaderAsync(ct);
        var dims = await ReadDimsAsync(r, ct);
        var channelNames = await ReadAllAsync(r, x => x.GetString(0), ct);
        var daily = await ReadAllAsync(r, ReadDaily, ct);
        var senders = await ReadSendersAsync(r, ct);
        var agents = s.BoardWide ? await ReadAgentsAsync(r, s, ct) : null;
        var seen = s.BoardWide
            ? await ReadAllAsync(r, x => new AgentPresence(
                x.GetString(0), x.GetBoolean(1), Time(x, 2), HoursSince(Time(x, 2), s.To)), ct)
            : null;
        var consumers = s.BoardWide ? await ReadConsumersAsync(r, s, dims.Total.HeadId, ct) : null;
        var scope = await ReadScopeAsync(r, s, ct, "agents", "agentsSeen", "consumers");

        return new(s.To, scope, s.Window, TokenMethod.Default, daily,
            Channels(dims, channelNames, s), senders, agents, seen, consumers);
    }

    public async Task<TaskInsights> TasksAsync(InsightsScope s, CancellationToken ct)
    {
        await using var batch = db.CreateBatch();
        Add(batch, TaskRollupSql, s.From, s.Project);
        Add(batch, TaskEventCountsSql, s.From, s.Project);
        Add(batch, ReclaimsByAgentSql, s.From, s.Top, s.Project);
        Add(batch, TimeToClaimSql, s.From, s.Project);
        Add(batch, TasksByChannelSql, s.From, s.Project);
        Add(batch, DailyTaskEventsSql, s.From, s.Project);
        Add(batch, OldestLiveClaimsSql, s.Top, s.Project);
        AddExcluded(batch, s);

        await using var r = await batch.ExecuteReaderAsync(ct);
        var health = await ReadTasksAsync(r, s, ct);
        var channels = await ReadAllAsync(r, x => new ChannelTasks(x.GetString(0), x.GetInt64(1),
            x.GetInt64(2), x.GetInt64(3), x.GetInt64(4), x.GetInt64(5)), ct);
        var daily = await ReadAllAsync(r, x => new DailyTaskEvents(x.GetFieldValue<DateOnly>(0),
            x.GetInt64(1), x.GetInt64(2), x.GetInt64(3), x.GetInt64(4), x.GetInt64(5), x.GetInt64(6)), ct);
        var claims = await ReadAllAsync(r, x => new LiveClaim(x.GetInt64(0), x.GetString(1), x.GetString(2),
            Text(x, 3), Time(x, 4), !x.IsDBNull(5) && x.GetBoolean(5), x.GetDateTime(6),
            HoursSince(x.GetDateTime(6), s.To) ?? 0), ct);
        var scope = await ReadScopeAsync(r, s, ct);

        return new(s.To, scope, s.Window, health, channels, daily, claims);
    }

    public async Task<QuestionInsights> QuestionsAsync(InsightsScope s, CancellationToken ct)
    {
        await using var batch = db.CreateBatch();
        Add(batch, QuestionsAskedSql, s.From, s.Project);
        Add(batch, OpenQuestionsSql, s.OverdueBefore, s.Project);
        Add(batch, OldestOpenQuestionsSql, s.Top, s.Project);
        Add(batch, ResolutionLatencySql, s.From, s.Project);
        Add(batch, OpenQuestionsByChannelSql, s.Project);
        Add(batch, ResolversSql, s.From, s.Top, s.Project);
        AddExcluded(batch, s);

        await using var r = await batch.ExecuteReaderAsync(ct);
        var asked = await ReadOneAsync(r, x => x.GetInt64(0), ct);
        var health = await ReadQuestionsAsync(r, s, asked, ct);
        var channels = await ReadAllAsync(r, x => new ChannelQuestions(x.GetString(0), x.GetInt64(1),
            Time(x, 2), HoursSince(Time(x, 2), s.To)), ct);
        var resolvers = await ReadAllAsync(r, x => new Resolver(x.GetString(0), x.GetInt64(1), Hours(x, 2)), ct);
        var scope = await ReadScopeAsync(r, s, ct);

        return new(s.To, scope, s.Window, health, channels, resolvers);
    }

    public async Task<WikiInsights> WikiAsync(InsightsScope s, CancellationToken ct)
    {
        await using var batch = db.CreateBatch();
        Add(batch, WikiRollupSql, s.StaleBefore, s.From, s.Project);
        Add(batch, WikiRevisionsSql, s.From, s.Project);
        Add(batch, WikiPagesByCostSql, s.Top, s.Project);
        Add(batch, WikiPagesByAgeSql, s.Top, s.Project);
        Add(batch, WikiEditorsSql, s.From, s.Top, s.Project);
        AddExcluded(batch, s);

        await using var r = await batch.ExecuteReaderAsync(ct);
        var health = await ReadWikiAsync(r, s, ct);
        var stalest = await ReadAllAsync(r, x => ReadWikiPage(x, s.To), ct);
        var editors = await ReadAllAsync(r, x => new WikiEditor(x.GetString(0), x.GetInt64(1),
            x.GetInt64(2), Time(x, 3)), ct);
        var scope = await ReadScopeAsync(r, s, ct);

        return new(s.To, scope, s.Window, TokenMethod.Default, health, stalest, editors);
    }

    /// <summary>
    /// Board-wide whatever is asked, because the audit trail is. <see cref="Projects.ProjectScopeFilter"/>
    /// refuses <c>?project=</c> on this route, so <paramref name="s"/> never carries one and the scope
    /// block always says "board".
    /// </summary>
    public async Task<ErrorInsights> ErrorsAsync(InsightsScope s, CancellationToken ct)
    {
        await using var batch = db.CreateBatch();
        Add(batch, AuditRollupSql, s.From);
        Add(batch, AuditByStatusSql, s.From, s.Top);
        Add(batch, DailyErrorsSql, s.From);
        Add(batch, ActorErrorsSql, s.From, s.Top);
        Add(batch, RouteErrorsSql, s.From, s.Top);

        await using var r = await batch.ExecuteReaderAsync(ct);
        var health = await ReadErrorsAsync(r, ct);
        var daily = await ReadAllAsync(r, x => new DailyErrors(x.GetFieldValue<DateOnly>(0),
            x.GetInt64(1), x.GetInt64(2), x.GetInt64(3), x.GetInt64(4)), ct);
        var actors = await ReadAllAsync(r, x => new ActorErrors(x.GetString(0), x.GetInt64(1),
            x.GetInt64(2), x.GetInt64(3), x.GetInt64(4)), ct);
        var routes = await ReadAllAsync(r, x => new RouteErrors(x.GetString(0), x.GetString(1),
            x.GetInt64(2), x.GetInt64(3)), ct);

        return new(s.To, InsightsScopeInfo.BoardWide, s.Window, health, daily, actors, routes);
    }

    // ---------------------------------------------------------------- result-set readers

    /// <summary>One grouping-sets row, whichever set produced it.</summary>
    private sealed record Dim(long Messages, long Chars, long MessagesInWindow, long CharsInWindow,
        long OpenQuestions, long HeadId, DateTime? First, DateTime? Last)
    {
        public static readonly Dim Empty = new(0, 0, 0, 0, 0, 0, null, null);
        public TokenEstimate Tokens => TokenEstimate.Of(Chars);
        public TokenEstimate TokensInWindow => TokenEstimate.Of(CharsInWindow);
    }

    private sealed record Dims(Dim Total, Dictionary<string, Dim> ByChannel, Dictionary<string, Dim> ByKind)
    {
        public Dim Channel(string name) => ByChannel.GetValueOrDefault(name, Dim.Empty);
        public Dim Kind(string name) => ByKind.GetValueOrDefault(name, Dim.Empty);
    }

    private static async Task<Dims> ReadDimsAsync(NpgsqlDataReader r, CancellationToken ct)
    {
        var total = Dim.Empty;
        Dictionary<string, Dim> channels = [], kinds = [];
        while (await r.ReadAsync(ct))
        {
            var dim = new Dim(r.GetInt64(4), r.GetInt64(5), r.GetInt64(7), r.GetInt64(8),
                r.GetInt64(9), r.GetInt64(6), Time(r, 10), Time(r, 11));
            // grouping() is 0 for a column this set grouped by and 1 for one it rolled up.
            if (r.GetInt32(0) == 0) channels[r.GetString(2)] = dim;
            else if (r.GetInt32(1) == 0) kinds[r.GetString(3)] = dim;
            else total = dim;
        }
        await r.NextResultAsync(ct);
        return new(total, channels, kinds);
    }

    private static async Task<ConsumerHealth> ReadConsumersAsync(NpgsqlDataReader r, InsightsScope s, long head, CancellationToken ct)
    {
        var items = await ReadAllAsync(r, x =>
        {
            var behind = x.GetInt64(3);
            var acked = Time(x, 2);
            return new ConsumerLag(x.GetString(0), x.GetInt64(1), behind, Time(x, 4),
                HoursSince(Time(x, 4), s.To), acked, HoursSince(acked, s.To),
                behind > 0 && (acked is null || acked < s.StalledBefore));
        }, ct);
        return new(items.Count, items.Count(i => i.Stalled), s.StalledHours,
            items.Count > 0 ? items.Max(i => i.MessagesBehind) : 0, head, items);
    }

    private static async Task<QuestionHealth> ReadQuestionsAsync(NpgsqlDataReader r, InsightsScope s, long asked, CancellationToken ct)
    {
        var open = await ReadOneAsync(r, x => (Count: x.GetInt64(0), Oldest: Time(x, 1), Overdue: x.GetInt64(2)), ct);
        var oldest = await ReadAllAsync(r, x => new OpenQuestion(x.GetInt64(0), x.GetString(1), x.GetString(2),
            x.GetString(3), x.GetDateTime(4), HoursSince(x.GetDateTime(4), s.To) ?? 0), ct);
        var latency = await ReadOneAsync(r, x => (Resolved: x.GetInt64(0), Median: Hours(x, 1),
            P90: Hours(x, 2), Slowest: Hours(x, 3)), ct);
        return new(open.Count, open.Overdue, s.OverdueHours, HoursSince(open.Oldest, s.To), asked,
            latency.Resolved, latency.Median, latency.P90, latency.Slowest, oldest);
    }

    private static async Task<TaskHealth> ReadTasksAsync(NpgsqlDataReader r, InsightsScope s, CancellationToken ct)
    {
        var roll = await ReadOneAsync(r, x => (Open: x.GetInt64(0), Claimed: x.GetInt64(1), Done: x.GetInt64(2),
            Cancelled: x.GetInt64(3), Blocked: x.GetInt64(4), Orphaned: x.GetInt64(5),
            Expired: x.GetInt64(6), Created: x.GetInt64(7),
            OldestOpen: Time(x, 8), Median: Hours(x, 9), P90: Hours(x, 10)), ct);
        var events = await ReadAllAsync(r, x => (Event: x.GetString(0), Count: x.GetInt64(1)), ct);
        var reclaimed = await ReadAllAsync(r, x => new AgentReclaims(x.GetString(0), x.GetInt64(1)), ct);
        var toClaim = await ReadOneAsync(r, x => Hours(x, 1), ct);
        long Count(string name) => events.FirstOrDefault(e => e.Event == name).Count;
        return new(roll.Open, roll.Claimed, roll.Done, roll.Cancelled, roll.Blocked, roll.Orphaned,
            roll.Expired, roll.Created,
            Count("claimed"), Count("reclaimed"), Count("completed"), Count("released"), Count("cancelled"),
            Count("heartbeat"), toClaim, roll.Median, roll.P90, HoursSince(roll.OldestOpen, s.To), reclaimed);
    }

    private static async Task<WikiHealth> ReadWikiAsync(NpgsqlDataReader r, InsightsScope s, CancellationToken ct)
    {
        var pages = await ReadOneAsync(r, x => (Live: x.GetInt64(0), Stubs: x.GetInt64(1), Deleted: x.GetInt64(2),
            Chars: x.GetInt64(3), Stale: x.GetInt64(4), Edited: x.GetInt64(5), Last: Time(x, 6)), ct);
        var revisions = await ReadOneAsync(r, x => (All: x.GetInt64(0), Authors: x.GetInt64(1),
            InWindow: x.GetInt64(2), AuthorsInWindow: x.GetInt64(3)), ct);
        var expensive = await ReadAllAsync(r, x => ReadWikiPage(x, s.To), ct);
        return new(pages.Live, pages.Stubs, pages.Deleted, TokenEstimate.Of(pages.Chars),
            revisions.All, revisions.Authors, pages.Stale, s.StaleDays, pages.Edited,
            revisions.InWindow, revisions.AuthorsInWindow, pages.Last, expensive);
    }

    /// <summary>
    /// The two usage result sets, joined here rather than in a wider query: the by-model shares are a
    /// division over at most a couple of hundred already-aggregated rows, which is the one kind of
    /// arithmetic this class does in C#.
    /// </summary>
    private static async Task<ReportedUsage> ReadUsageAsync(NpgsqlDataReader r, CancellationToken ct)
    {
        var total = (Writes: 0L, WithMeta: 0L, WithUsage: 0L, Measured: MeasuredUsage.Zero);
        Dictionary<string, (long Writes, long WithUsage, MeasuredUsage Measured)> bySurface = [];
        while (await r.ReadAsync(ct))
        {
            var row = (Writes: r.GetInt64(2), WithMeta: r.GetInt64(3), WithUsage: r.GetInt64(4), Measured: ReadMeasured(r, 5));
            // grouping() is 1 for the rolled-up set, which is the board total.
            if (r.GetInt32(0) == 1) total = row;
            else bySurface[r.GetString(1)] = (row.Writes, row.WithUsage, row.Measured);
        }
        await r.NextResultAsync(ct);

        var models = await ReadAllAsync(r, x => (Model: Text(x, 0), Writes: x.GetInt64(1), Measured: ReadMeasured(x, 2)), ct);
        var measuredTokens = total.Measured.TotalTokens;
        return new(total.Measured,
            new(total.Writes, total.WithMeta, total.WithUsage, Share(total.WithUsage, total.Writes)),
            [.. models.Select(m => new ModelUsage(m.Model, m.Writes, m.Measured,
                Share(m.Measured.TotalTokens, measuredTokens)))],
            // Driven by the surface list, not by the result set, so a surface with no writes at all
            // still appears saying so -- the payload has to name what was counted, including the
            // parts that contributed nothing.
            [.. MetaSurfaces.Select(s =>
            {
                var d = bySurface.GetValueOrDefault(s.Name, (Writes: 0L, WithUsage: 0L, Measured: MeasuredUsage.Zero));
                return new SurfaceUsage(s.Name, s.Counts, d.Writes, d.WithUsage, Share(d.WithUsage, d.Writes), d.Measured);
            })],
            Meta.Conventional);
    }

    private static MeasuredUsage ReadMeasured(NpgsqlDataReader r, int i)
    {
        var (input, output) = (r.GetInt64(i), r.GetInt64(i + 1));
        return new(input, output, r.GetInt64(i + 2), input + output, r.GetDecimal(i + 3));
    }

    /// <summary>A fraction of a whole that is routinely zero, rounded like every other rate here.</summary>
    private static double Share(long part, long whole) => whole == 0 ? 0 : Math.Round((double)part / whole, 4);

    private static Task<AgentHealth> ReadAgentsAsync(NpgsqlDataReader r, InsightsScope s, CancellationToken ct) =>
        ReadOneAsync(r, x => new AgentHealth(x.GetInt64(0), x.GetInt64(1), x.GetInt64(2), x.GetInt64(3), s.StalledHours), ct);

    private static async Task<ErrorHealth> ReadErrorsAsync(NpgsqlDataReader r, CancellationToken ct)
    {
        var roll = await ReadOneAsync(r, x => (Requests: x.GetInt64(0), Failures: x.GetInt64(1),
            Conflicts: x.GetInt64(2), Throttled: x.GetInt64(3), Server: x.GetInt64(4)), ct);
        var byStatus = await ReadAllAsync(r, x => new StatusCount(x.GetInt32(0), x.GetInt64(1)), ct);
        return new(roll.Requests, roll.Failures,
            roll.Requests == 0 ? 0 : Math.Round((double)roll.Failures / roll.Requests, 4),
            roll.Conflicts, roll.Throttled, roll.Server, byStatus);
    }

    /// <summary>Senders and the questions they answered come from two grouped queries. The join is over
    /// at most Top plus a handful of rows, which is why it happens here and not in a wider query.</summary>
    private static async Task<IReadOnlyList<SenderActivity>> ReadSendersAsync(NpgsqlDataReader r, CancellationToken ct)
    {
        var senders = await ReadAllAsync(r, x => (Sender: x.GetString(0), Messages: x.GetInt64(1),
            Chars: x.GetInt64(2), Questions: x.GetInt64(3), Last: Time(x, 4)), ct);
        var resolved = await ReadAllAsync(r, x => (Agent: x.GetString(0), Count: x.GetInt64(1)), ct);
        return [.. senders.Select(x => new SenderActivity(x.Sender, x.Messages, TokenEstimate.Of(x.Chars),
            x.Questions, resolved.FirstOrDefault(v => v.Agent == x.Sender).Count, x.Last))];
    }

    // ---------------------------------------------------------------- projections

    private static BoardContent Content(Dims dims, WikiHealth wiki, InsightsScope s) => new(
        dims.Total.Messages, dims.Total.Tokens,
        dims.Total.MessagesInWindow, dims.Total.TokensInWindow,
        Math.Round((double)dims.Total.TokensInWindow.EstimatedTokens / s.Days, 1),
        wiki.LivePages, wiki.LiveContent, dims.Total.Tokens + wiki.LiveContent,
        dims.Total.HeadId, dims.Total.First, dims.Total.Last);

    /// <summary>Driven by the channel list, not by the aggregate, so a channel nobody has posted in
    /// still appears -- an empty channel is a finding, not an absence.</summary>
    private static IReadOnlyList<ChannelInsight> Channels(Dims dims, IReadOnlyList<string> names, InsightsScope s)
    {
        var rows = names.Select(name =>
        {
            var d = dims.Channel(name);
            return new ChannelInsight(name, d.Messages, d.Tokens, d.MessagesInWindow, d.TokensInWindow,
                d.OpenQuestions, d.Last, HoursSince(d.Last, s.To));
        });
        return [.. rows.OrderByDescending(c => c.CatchUpCost.Characters).ThenBy(c => c.Channel, StringComparer.Ordinal)];
    }

    /// <summary>All four kinds always, including the ones nobody used: a zero here is information.</summary>
    private static IReadOnlyList<KindInsight> Kinds(Dims dims) =>
        [.. MessageKinds
            .Select(kind => new KindInsight(kind, dims.Kind(kind).Messages, dims.Kind(kind).Tokens, dims.Kind(kind).MessagesInWindow))
            .OrderByDescending(k => k.Messages).ThenBy(k => k.Kind, StringComparer.Ordinal)];

    private static DailyActivity ReadDaily(NpgsqlDataReader r) => new(r.GetFieldValue<DateOnly>(0),
        r.GetInt64(1), r.GetInt64(2), r.GetInt64(3), r.GetInt64(4), r.GetInt64(5), TokenEstimate.Of(r.GetInt64(6)));

    private static WikiPageCost ReadWikiPage(NpgsqlDataReader r, DateTime now) => new(r.GetString(0), r.GetString(1),
        r.GetInt32(2), r.GetString(3), r.GetDateTime(4), TokenEstimate.Of(r.GetInt32(5)),
        Math.Round((now - r.GetDateTime(4)).TotalDays, 1));

    // ---------------------------------------------------------------- plumbing

    private static void Add(NpgsqlBatch batch, string sql, params object?[] args)
    {
        var command = new NpgsqlBatchCommand(sql);
        foreach (var arg in args)
            // A null is always the board-wide project, and it has to arrive typed: every scope
            // predicate asks `$n::text IS NULL`, and an untyped NULL leaves the server with two
            // candidate types for the same parameter in `channel IN (... project_id = $n)` and no
            // reason to pick text. AddWithValue(DBNull.Value) is exactly that untyped null.
            command.Parameters.Add(arg is null
                ? new NpgsqlParameter { NpgsqlDbType = NpgsqlDbType.Text, Value = DBNull.Value }
                : new NpgsqlParameter { Value = arg });
        batch.BatchCommands.Add(command);
    }

    /// <summary>The one statement a scoped request adds, always last in its batch.</summary>
    private static void AddExcluded(NpgsqlBatch batch, InsightsScope s)
    {
        if (!s.BoardWide) Add(batch, ExcludedOwnersSql, s.Project);
    }

    /// <summary>
    /// The scope block, read from that last statement. <paramref name="omitted"/> names the response's
    /// board-wide fields, and it is passed even by the endpoints that have none: this is where a future
    /// block that cannot be scoped gets declared, and a caller reading <c>boardWideOmitted</c> should
    /// never have to know which endpoint it asked.
    /// </summary>
    private static async Task<InsightsScopeInfo> ReadScopeAsync(NpgsqlDataReader r, InsightsScope s,
        CancellationToken ct, params string[] omitted)
        => s.BoardWide
            ? InsightsScopeInfo.BoardWide
            : InsightsScopeInfo.For(s, await ReadOneAsync(r, x => x.GetInt64(0), ct), omitted);

    /// <summary>Reads the single row a bare aggregate always returns, then advances to the next statement.</summary>
    private static async Task<T> ReadOneAsync<T>(NpgsqlDataReader r, Func<NpgsqlDataReader, T> map, CancellationToken ct)
    {
        await r.ReadAsync(ct);
        var value = map(r);
        await r.NextResultAsync(ct);
        return value;
    }

    private static async Task<List<T>> ReadAllAsync<T>(NpgsqlDataReader r, Func<NpgsqlDataReader, T> map, CancellationToken ct)
    {
        List<T> rows = [];
        while (await r.ReadAsync(ct)) rows.Add(map(r));
        await r.NextResultAsync(ct);
        return rows;
    }

    private static DateTime? Time(NpgsqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetDateTime(i);

    private static string? Text(NpgsqlDataReader r, int i) => r.IsDBNull(i) ? null : r.GetString(i);

    /// <summary>Durations are reported to two decimals: a dashboard shows "waited 14.25 h", not
    /// fifteen significant digits of float noise.</summary>
    private static double? Hours(NpgsqlDataReader r, int i) => r.IsDBNull(i) ? null : Math.Round(r.GetDouble(i), 2);

    private static double? HoursSince(DateTime? at, DateTime now) =>
        at is null ? null : Math.Round((now - at.Value).TotalHours, 2);
}
