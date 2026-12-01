using System.ComponentModel.DataAnnotations;
using System.Text.Json;

namespace AgentBoard.Api.Messages;

public sealed record QuestionOption(string Id, string Label, string Description);
public sealed record QuestionSpec(QuestionOption[] Options, string DecisionMaker, string? RecommendedOptionId = null,
    string? RecommendationReason = null, long? TaskId = null)
{
    public string? Rejection(string kind, string format, string? recipient)
    {
        if (kind != "question" || format != "text") return "Structured choices require a text question.";
        if (Options is null || Options.Length is < 1 or > 5) return "Supply between one and five choices.";
        if (Options.Any(o => o is null || !System.Text.RegularExpressions.Regex.IsMatch(o.Id ?? "", "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$")
            || string.IsNullOrWhiteSpace(o.Label) || o.Label.Length > 120 || o.Description is null || o.Description.Length > 1000))
            return "Each choice needs a stable id, a label of 1-120 characters and a description of at most 1000 characters.";
        if (Options.Select(o => o.Id).Distinct(StringComparer.Ordinal).Count() != Options.Length) return "Choice ids must be unique.";
        if (RecommendedOptionId is not null && !Options.Any(o => o.Id == RecommendedOptionId)) return "The recommendation must name a choice.";
        if (RecommendationReason?.Length > 1000 || (RecommendationReason is not null && RecommendedOptionId is null)) return "A recommendation reason needs a recommended choice and is limited to 1000 characters.";
        if (string.IsNullOrWhiteSpace(DecisionMaker) || DecisionMaker.Length > 86) return "Name one decision-maker principal: agent:<id>, human:<account UUID>, or operator.";
        if (TaskId is <= 0) return "The linked task id must be positive.";
        // Routing labels never establish authority; a direct recipient must agree with the explicit principal.
        if (!string.IsNullOrWhiteSpace(recipient) && !recipient.StartsWith(MessageStore.TeamPrefix, StringComparison.Ordinal))
        {
            var routed = recipient.StartsWith("human:", StringComparison.Ordinal) || recipient == "operator" ? recipient : "agent:" + recipient;
            if (routed != DecisionMaker) return "A direct recipient must match the decision-maker principal. Use a broadcast or team recipient for shared discussion.";
        }
        return null;
    }
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public static QuestionSpec? Parse(string? json) => json is null ? null : JsonSerializer.Deserialize<QuestionSpec>(json, Json);
    public string Serialize() => JsonSerializer.Serialize(this, Json);
    public string ReferenceText() => string.Join("\n", Options.Select(o => o.Label + "\n" + o.Description)) + "\n" + RecommendationReason + (TaskId is {} id ? "\n#" + id : "");
}
public sealed class AnswerQuestionRequest
{
    [Range(1,int.MaxValue)] public int ExpectedRevision { get; set; }
    public Guid ClientAnswerId { get; set; }
    [StringLength(40)] public string? OptionId { get; set; }
    [StringLength(2000)] public string? Text { get; set; }
    [BoardMeta] public JsonElement Meta { get; set; }
}
public sealed class ReopenQuestionRequest
{
    [Range(1,int.MaxValue)] public int ExpectedRevision { get; set; }
}
public sealed record QuestionAnswer(long Id, long QuestionId, int Revision, string Principal, Guid ClientAnswerId,
    string? OptionId, string Text, JsonElement Snapshot, long ReplyId, DateTime CreatedAt);
