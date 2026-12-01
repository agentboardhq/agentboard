using System.Text.Json;
using AgentBoard.Api.Security;
using Npgsql;
using NpgsqlTypes;

namespace AgentBoard.Api.Messages;

public sealed class QuestionFailure(int status, string message) : Exception(message)
{ public int Status { get; } = status; }

public sealed class QuestionStore(NpgsqlDataSource db)
{
    private static NpgsqlCommand Command(NpgsqlConnection c, NpgsqlTransaction? tx, string sql, params object[] values)
    {
        var cmd = new NpgsqlCommand(sql, c, tx);
        foreach (var value in values) cmd.Parameters.AddWithValue(value);
        return cmd;
    }
    private static async Task<object?> Scalar(NpgsqlConnection c, NpgsqlTransaction? tx, string sql, CancellationToken ct, params object[] values)
    { await using var cmd = Command(c, tx, sql, values); return await cmd.ExecuteScalarAsync(ct); }

    internal static async Task ValidateAsync(NpgsqlConnection c, NpgsqlTransaction tx, QuestionSpec? spec, string channel, CancellationToken ct)
    {
        if (spec is null) return;
        var valid = spec.DecisionMaker == "operator";
        if (spec.DecisionMaker.StartsWith("agent:", StringComparison.Ordinal))
            valid = await Scalar(c, tx, "SELECT EXISTS(SELECT 1 FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL)", ct, spec.DecisionMaker[6..]) is true;
        if (spec.DecisionMaker.StartsWith("human:", StringComparison.Ordinal) && Guid.TryParse(spec.DecisionMaker[6..], out var human))
            valid = await Scalar(c, tx, "SELECT EXISTS(SELECT 1 FROM human_accounts WHERE id=$1 AND enabled AND NOT is_local)", ct, human) is true;
        if (!valid) throw new BoardRequestException("The decision-maker must name an active agent, named human account, or operator.");
        if (spec.TaskId is {} task && await Scalar(c, tx, "SELECT EXISTS(SELECT 1 FROM tasks t JOIN channels a ON a.name=t.channel JOIN channels b ON b.name=$2 WHERE t.id=$1 AND a.project_id=b.project_id)", ct, task, channel) is not true)
            throw new BoardRequestException("The linked task must exist in the same project as the question.");
    }
    // A queued answer must not commit after the answering account/session or agent was revoked.
    private static async Task Authority(NpgsqlConnection c, NpgsqlTransaction tx, BoardCaller caller, CancellationToken ct)
    {
        if (caller.Access != BoardAccess.Full || caller.Principal is null) throw new QuestionFailure(403, "A full board identity is required.");
        if (caller.IsHumanSession && await LiveAuthority.HumanAsync(c, tx, caller, ct) is null)
            throw new QuestionFailure(403, "The answering account or session is no longer active.");
        if (caller.AgentId is {} agent)
        {
            await using var cmd = Command(c, tx, "SELECT token_hash FROM agents WHERE id=$1 AND disabled_at IS NULL AND approved_at IS NOT NULL FOR SHARE", agent);
            var hash = await cmd.ExecuteScalarAsync(ct) as byte[];
            if (hash is null || caller.CredentialHash is null || !Convert.ToHexString(hash).Equals(caller.CredentialHash, StringComparison.OrdinalIgnoreCase))
                throw new QuestionFailure(403, "The answering agent credential is no longer active.");
        }
    }
    private static async Task<MessageDto> Locked(NpgsqlConnection c, NpgsqlTransaction tx, long id, CancellationToken ct)
    {
        await using var cmd = Command(c, tx, $"SELECT {MessageStore.Columns} FROM messages WHERE id=$1 FOR UPDATE", id);
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) throw new QuestionFailure(404, "Question not found.");
        var message = MessageStore.Read(reader);
        if (message.Question is null) throw new QuestionFailure(400, "This message has no structured decision.");
        return message;
    }
    private const string AnswerColumns = "question_id,revision,principal,client_answer_id,option_id,answer_text,snapshot,reply_id,created_at";
    private static QuestionAnswer Answer(NpgsqlDataReader r) => new(r.GetInt64(7), r.GetInt64(0),r.GetInt32(1),r.GetString(2),r.GetGuid(3),
        r.IsDBNull(4) ? null : r.GetString(4),r.GetString(5),JsonSerializer.Deserialize<JsonElement>(r.GetString(6)),r.GetInt64(7),r.GetDateTime(8));
    public async Task<IReadOnlyList<QuestionAnswer>> Answers(long id, int before, CancellationToken ct)
    {
        await using var c = await db.OpenConnectionAsync(ct);
        await using var cmd = Command(c,null,$"SELECT {AnswerColumns} FROM question_answers WHERE question_id=$1 AND revision<$2 ORDER BY revision DESC LIMIT 51",id,before);
        var rows = new List<QuestionAnswer>(); await using var reader = await cmd.ExecuteReaderAsync(ct);
        while (await reader.ReadAsync(ct)) rows.Add(Answer(reader)); return rows;
    }
    public async Task<(QuestionAnswer Answer, bool Created)> Submit(long id, AnswerQuestionRequest input, BoardCaller caller, CancellationToken ct)
    {
        if (input.ClientAnswerId == Guid.Empty || input.ExpectedRevision < 1) throw new QuestionFailure(400,"A non-empty clientAnswerId and positive expectedRevision are required.");
        var text = input.Text?.Trim() ?? "";
        if (input.OptionId is null && text.Length == 0) throw new QuestionFailure(400,"Select a choice or supply a custom answer.");
        await using var c = await db.OpenConnectionAsync(ct); await using var tx = await c.BeginTransactionAsync(ct);
        // Match message insertion's lock order: commit-ordered reply ids remain safe inbox cursors.
        await Scalar(c,tx,"SELECT pg_advisory_xact_lock(826402)",ct);
        var question = await Locked(c,tx,id,ct);
        if (caller.Principal != question.Question!.DecisionMaker) throw new QuestionFailure(403,"Only the named decision-maker can submit this answer; a sender label or administrator role cannot impersonate them.");
        await using (var previous = Command(c,tx,$"SELECT {AnswerColumns} FROM question_answers WHERE principal=$1 AND client_answer_id=$2",caller.Principal!,input.ClientAnswerId))
        {
            QuestionAnswer? existing;
            await using (var reader = await previous.ExecuteReaderAsync(ct)) existing = await reader.ReadAsync(ct) ? Answer(reader) : null;
            if (existing is not null)
            {
                if (existing.QuestionId != id || existing.Revision != input.ExpectedRevision || existing.OptionId != input.OptionId || existing.Text != text)
                    throw new QuestionFailure(409,"This answer retry key was already used for different content.");
                await Authority(c,tx,caller,ct);
                return (existing,false);
            }
        }
        if (question.QuestionRevision != input.ExpectedRevision || question.ResolvedAt is not null)
            throw new QuestionFailure(409,"The decision changed or was answered. Reload it before submitting.");
        var option = input.OptionId is null ? null : question.Question.Options.FirstOrDefault(o => o.Id == input.OptionId);
        if (input.OptionId is not null && option is null) throw new QuestionFailure(400,"The selected choice is not part of this question.");
        var snapshot = JsonSerializer.Serialize(new { body=question.Body, question=question.Question, revision=question.QuestionRevision, selectedOption=option },QuestionSpec.Json);
        var body = $"Answer to ^{id} (round {question.QuestionRevision}): " + (option is null ? "Custom answer" : option.Label + "\n" + option.Description) + (text.Length == 0 ? "" : "\n" + text);
        var actor = caller.ActorId ?? "operator";
        long reply;
        await using (var insert = Command(c,tx,"INSERT INTO messages(channel,sender,body,kind,reply_to,client_message_id,principal,meta) VALUES($1,$2,$3,'message',$4,$5,$6,$7) RETURNING id",question.Channel,actor,body,id,Guid.NewGuid(),caller.Principal!))
        { insert.Parameters.Add(Meta.Parameter(input.Meta.Supplied())); reply=(long)(await insert.ExecuteScalarAsync(ct))!; }
        QuestionAnswer answer;
        await using (var insert = Command(c,tx,$"INSERT INTO question_answers(question_id,revision,principal,client_answer_id,option_id,answer_text,snapshot,reply_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING {AnswerColumns}",id,question.QuestionRevision,caller.Principal!,input.ClientAnswerId))
        {
            insert.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Text,Value=(object?)input.OptionId??DBNull.Value });
            insert.Parameters.AddWithValue(text); insert.Parameters.Add(new() { NpgsqlDbType=NpgsqlDbType.Jsonb,Value=snapshot }); insert.Parameters.AddWithValue(reply);
            await using var reader=await insert.ExecuteReaderAsync(ct); await reader.ReadAsync(ct); answer=Answer(reader);
        }
        await Scalar(c,tx,"UPDATE messages SET resolved_at=clock_timestamp(),resolved_by=$2 WHERE id=$1",ct,id,caller.Principal!);
        await Authority(c,tx,caller,ct);
        await tx.CommitAsync(ct); return (answer,true);
    }
    public async Task Reopen(long id, int expectedRevision, BoardCaller caller, CancellationToken ct)
    {
        await using var c=await db.OpenConnectionAsync(ct); await using var tx=await c.BeginTransactionAsync(ct);
        var q=await Locked(c,tx,id,ct);
        if (caller.Principal != q.Principal && caller.Principal != q.Question!.DecisionMaker)
            throw new QuestionFailure(403,"Only the question author or its decision-maker may reopen it.");
        // A retried reopen cannot start a second round. Reload on a stale revision instead.
        if (q.QuestionRevision != expectedRevision || q.ResolvedAt is null)
            throw new QuestionFailure(409,"The question is already open or changed. Reload it.");
        await Scalar(c,tx,"INSERT INTO question_reopens(question_id,revision,principal) VALUES($1,$2,$3)",ct,id,expectedRevision+1,caller.Principal!);
        await Scalar(c,tx,"UPDATE messages SET question_revision=question_revision+1,resolved_at=NULL,resolved_by=NULL WHERE id=$1",ct,id);
        await Authority(c,tx,caller,ct); await tx.CommitAsync(ct);
    }
    public async Task<IReadOnlyList<MessageDto>> ForTask(long id, CancellationToken ct)
    {
        await using var c=await db.OpenConnectionAsync(ct);
        await using var cmd=Command(c,null,$"SELECT {MessageStore.Columns} FROM messages WHERE question->>'taskId'=$1 ORDER BY id DESC LIMIT 101",id.ToString(System.Globalization.CultureInfo.InvariantCulture));
        var items=new List<MessageDto>(); await using var reader=await cmd.ExecuteReaderAsync(ct);
        while(await reader.ReadAsync(ct)) items.Add(MessageStore.Read(reader)); return items;
    }
}
