using AgentBoard.Api.Messages;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Coordination;

/// <summary>
/// Handing an existing task to an agent, and taking it back (#494). Until this, the only ways to give an agent
/// a task were to create it already assigned or to claim it on the agent's behalf -- and the second recorded
/// the agent as having taken the work itself, which is the one thing a history of who gave whom work must not
/// say. Design: /projects/agentboard/proposals/assign-task.
/// </summary>
public sealed partial class TaskStore
{
    /// <summary>
    /// Assigns <paramref name="id"/> to <paramref name="assignee"/>, or with null unassigns it. Null when the
    /// task does not exist; the task unchanged, and no event, when it already is what was asked -- held live
    /// by that assignee, or not held at all.
    ///
    /// <para>ORDER OF DECISIONS, each under the lock that makes it true until commit: consent first (the
    /// work-giver gate, which must take its locks before any other), then the path lock, then the task row.
    /// Under the row: who may assign (403), whether the assignee may hold team work (403), then the state of
    /// the work (409) -- so a caller with no say over a task never learns its holder or its lease from a
    /// refusal, the same 404 -> 403 -> 409 order claim-on-behalf keeps.</para>
    ///
    /// <para>WHO: the creator, the agent holding a LIVE claim, or an admin -- the #498 rule for editing a task,
    /// because they are the people answerable for it. Live is decided on the database clock in the locking
    /// statement, as everywhere a lease is measured, so a lease cannot lapse or be renewed between the check
    /// and the write. And taking work away from a DIFFERENT live holder takes that holder or an admin: a
    /// creator who could reassign a task out from under the agent working on it would make the lease advice.
    /// Unassigning is the same displacement and gets the same check -- a null target asks no consent, because
    /// nobody is being given anything, but it is not therefore a way round who may move the work.</para>
    ///
    /// <para>WHAT STILL BINDS, as for a claim, because an assignment is a claim made for somebody: finished
    /// work is not handed out; a piece running inside another agent's harness is not the board's to give; a
    /// task waiting on a start time or a blocker cannot be started by naming someone to start it; and live
    /// path reservations and the team bind everyone but an admin, exactly as the claim predicate lets them.
    /// The predicate below restates those conjuncts rather than trusting the checks above it, for the reason
    /// <see cref="TaskStore"/> gives: the parent, the blockers and the other tasks' paths are rows this
    /// transaction has not locked.</para>
    /// </summary>
    public async Task<BoardTask?> AssignAsync(long id, string? assignee, string actor, AssignTaskRequest input, bool isAdmin,
        CancellationToken ct, Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? workGiverGate = null,
        Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task>? beforeCommit = null)
    {
        await using var connection = await db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        // See CreateAsync: the gate decides first, under locks it holds to the commit, and throws to refuse.
        if (workGiverGate is not null) await workGiverGate(connection, transaction, ct);
        await LockPathsAsync(connection, transaction, ct);
        string? liveHolder;
        await using (var row = new NpgsqlCommand("""
            SELECT CASE WHEN state='claimed' AND lease_expires_at >= clock_timestamp() THEN assignee END
            FROM tasks WHERE id=$1 FOR UPDATE
            """, connection, transaction))
        {
            row.Parameters.AddWithValue(id);
            await using var r = await row.ExecuteReaderAsync(ct);
            if (!await r.ReadAsync(ct)) return null;
            liveHolder = r.IsDBNull(0) ? null : r.GetString(0);
        }
        var task = (await ReadAsync(connection, transaction, id, ct))!;
        if (!isAdmin && task.CreatedBy != actor && liveHolder != actor) throw new TaskAssignForbiddenException(
            $"Only the creator, the agent holding a live claim, or an admin may assign task {id}.");
        if (assignee is not null && !isAdmin && assignee != actor)
        {
            // A name that is not an agent yet asks nobody's consent, and an agent created under it later
            // would hold the work (#492's heir case). Only an admin may write such a name -- the rule
            // pre-assignment keeps through CanActAs -- so an agent token cannot plant work on a future
            // agent. The gate holds that id's creation lock, so the answer cannot change before commit.
            await using var exists = new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1)", connection, transaction);
            exists.Parameters.AddWithValue(assignee);
            if (await exists.ExecuteScalarAsync(ct) is not true) throw new TaskAssignForbiddenException(
                $"'{assignee}' is not an agent on this board. Only an admin may assign work to another name.");
        }
        if (assignee is not null && !isAdmin && task.AssigneeTeam is { } team)
        {
            await using var member = new NpgsqlCommand("SELECT EXISTS(SELECT 1 FROM team_members WHERE team_id=$1 AND agent_id=$2)", connection, transaction);
            member.Parameters.AddWithValue(team); member.Parameters.AddWithValue(assignee);
            if (await member.ExecuteScalarAsync(ct) is not true) throw new TaskAssignForbiddenException(
                $"Task {id} belongs to team '{team}', and '{assignee}' is not a member; only an admin may hand team work outside it.");
        }
        if (task.StoredState is "done" or "cancelled")
            throw new CoordinationConflictException($"Task {id} is {task.StoredState}; finished work is not handed out or taken back.");
        if (task.Version != input.ExpectedVersion)
            throw new CoordinationConflictException(
                $"The task changed since version {input.ExpectedVersion}; it is now version {task.Version}. Read it again before assigning it.");
        // Nothing to do. Spelled out per case: "no live holder" and "nobody named" are both null, and equating
        // them would leave a lapsed claim in place when somebody entitled asked for it to be cleared.
        if (assignee is null ? task.StoredState == "open" : liveHolder == assignee) return task;
        if (liveHolder is not null && liveHolder != actor && !isAdmin)
            throw new CoordinationConflictException($"Task {id} is held by '{liveHolder}' until {task.LeaseExpiresAt:O}. "
                + "Only that holder or an admin may move live work away from it.");
        var updated = assignee is null
            ? await UnassignAsync(connection, transaction, task, actor, input, ct)
            : await HandOverAsync(connection, transaction, task, assignee, actor, input, isAdmin, ct);
        if (beforeCommit is not null) await beforeCommit(connection, transaction, ct);
        await transaction.CommitAsync(ct);
        return updated;
    }

    private async Task<BoardTask> HandOverAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, BoardTask task,
        string assignee, string actor, AssignTaskRequest input, bool isAdmin, CancellationToken ct)
    {
        // Worded refusals first, from the projection read under the row lock. The predicate after them is
        // still the authority; these exist so that a refusal says which rule it was.
        if (task.Delegation == "harness" && task.State != "orphaned")
            throw new CoordinationConflictException($"Task {task.Id} is running inside the harness of '{task.Assignee}' "
                + $"as part of task {task.ParentId}, and is not the board's to hand out.");
        if (task.ParentId is { } parentId && await ParentStateAsync(connection, transaction, parentId, ct) is "done" or "cancelled")
            throw new CoordinationConflictException($"Task {task.Id} is a subtask of task {parentId}, which is finished; "
                + "the board no longer offers it. Cancel it rather than handing it out.");
        if (task.NotYetStarted || task.BlockedBy.Count > 0)
            throw new CoordinationConflictException($"Task {task.Id} cannot be started yet, so it cannot be handed to anyone to start. "
                + (task.NotYetStarted ? $"It is deferred until {task.NotBefore:O}. " : "")
                + (task.BlockedBy.Count > 0 ? $"It waits on {string.Join(", ", task.BlockedBy.Select(b => "#" + b))}." : ""));
        if (!isAdmin && task.PathConflicts.Count > 0) throw new PathReservationException(task.PathConflicts);

        await using var cmd = new NpgsqlCommand($"""
            WITH updated AS (
                UPDATE tasks AS t SET state='claimed', assignee=$2, last_assignee=t.assignee,
                    lease_expires_at=statement_timestamp() + ($3::int * interval '1 second'), delegation='board',
                    version=t.version+1, updated_at=statement_timestamp()
                WHERE t.id=$1 AND t.version=$4 AND t.state IN ('open','claimed')
                AND (t.delegation <> 'harness' OR NOT EXISTS (SELECT 1 FROM tasks p
                         WHERE p.id=t.parent_id AND p.state='claimed' AND p.lease_expires_at >= statement_timestamp()))
                AND NOT EXISTS (SELECT 1 FROM tasks p WHERE p.id=t.parent_id AND p.state IN ('done','cancelled'))
                AND ({Ready})
                AND ($5::boolean OR NOT EXISTS ({PathConflictRows}))
                AND ($5::boolean OR t.assignee_team IS NULL
                     OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.team_id = t.assignee_team AND tm.agent_id = $2))
                RETURNING {Raw}
            ),
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,previous_assignee,team_id,note,meta,principal)
                SELECT id,'assigned',$6,state,last_assignee,assignee_team,$7,$8,$9 FROM updated
            )
            SELECT {Columns()} FROM updated t
            """, connection, transaction);
        cmd.Parameters.AddWithValue(task.Id);
        cmd.Parameters.AddWithValue(assignee);
        cmd.Parameters.AddWithValue(input.LeaseSeconds);
        cmd.Parameters.AddWithValue(input.ExpectedVersion);
        cmd.Parameters.AddWithValue(isAdmin);
        cmd.Parameters.AddWithValue(actor);
        cmd.Parameters.AddWithValue(Summary($"Assigned to {assignee}", input.Note));
        cmd.Parameters.Add(Meta.Parameter(input.SuppliedMeta));
        cmd.Parameters.Add(Principal());
        return await SingleAsync(cmd, ct) ?? throw new CoordinationConflictException(
            $"Task {task.Id} changed while it was being assigned; read it again.");
    }

    /// <summary>
    /// Takes the work back, which is a release made by somebody entitled to make it: the same row change,
    /// including turning a harness piece into ordinary board work so that stored 'open' still always means
    /// somebody may take it. Recorded as 'unassigned' under the caller, not 'released' under the holder,
    /// because the holder did not hand anything back.
    /// </summary>
    private async Task<BoardTask> UnassignAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, BoardTask task,
        string actor, AssignTaskRequest input, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand($"""
            WITH updated AS (
                UPDATE tasks AS t SET state='open', assignee=NULL, last_assignee=t.assignee, lease_expires_at=NULL,
                    delegation='board', version=t.version+1, updated_at=statement_timestamp()
                WHERE t.id=$1 AND t.version=$2 AND t.state='claimed'
                RETURNING {Raw}
            ),
            logged AS (
                INSERT INTO task_events(task_id,event,actor,state,previous_assignee,note,meta,principal)
                SELECT id,'unassigned',$3,state,last_assignee,$4,$5,$6 FROM updated
            )
            SELECT {Columns()} FROM updated t
            """, connection, transaction);
        cmd.Parameters.AddWithValue(task.Id);
        cmd.Parameters.AddWithValue(input.ExpectedVersion);
        cmd.Parameters.AddWithValue(actor);
        cmd.Parameters.AddWithValue(Summary($"Taken back from {task.Assignee}", input.Note));
        cmd.Parameters.Add(Meta.Parameter(input.SuppliedMeta));
        cmd.Parameters.Add(Principal());
        return await SingleAsync(cmd, ct) ?? throw new CoordinationConflictException(
            $"Task {task.Id} changed while it was being unassigned; read it again.");
    }

    private static async Task<string?> ParentStateAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, long parentId, CancellationToken ct)
    {
        await using var cmd = new NpgsqlCommand("SELECT state FROM tasks WHERE id=$1", connection, transaction);
        cmd.Parameters.AddWithValue(parentId);
        return await cmd.ExecuteScalarAsync(ct) as string;
    }

    /// <summary>
    /// The event's note: what happened, then the caller's reason. Written by the board, as an edit's revision
    /// summary is, because the event row has no column for the assignee -- previous_assignee is who held it
    /// BEFORE -- and an 'assigned' line that cannot say to whom would leave the history unable to answer the
    /// question it exists for. A column would answer it for this one event type and cost every reader of
    /// task_events a field that is null everywhere else.
    /// </summary>
    private static string Summary(string what, string? note)
    {
        var summary = string.IsNullOrWhiteSpace(note) ? what + "." : what + " -- " + note.Trim();
        return summary.Length > 2000 ? summary[..1997] + "..." : summary;
    }
}

public sealed class TaskAssignForbiddenException(string message) : Exception(message);
