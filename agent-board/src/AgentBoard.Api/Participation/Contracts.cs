using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using AgentBoard.Api.Messages;

namespace AgentBoard.Api.Participation;

// Team membership is resolved when reading. Persisting expanded actors would turn a team
// assignment into a snapshot and leave departed members participating indefinitely.
public sealed record TaskParticipationDto(long TaskId, int Version, string[] ActorIds,
    string[] TeamIds, string? LeadActorId, ParticipationActorDto[] EffectiveActors, bool CanEdit);

public sealed record ParticipationActorDto(string ActorId, string Name, string Kind,
    bool Active, bool Explicit, string[] TeamIds);

public class TaskParticipantSelection : IValidatableObject
{
    [JsonRequired, Required, MaxLength(100)] public string[] ActorIds { get; set; } = [];
    [JsonRequired, Required, MaxLength(100)] public string[] TeamIds { get; set; } = [];
    [JsonRequired, StringLength(80)] public string? LeadActorId { get; set; }

    public IEnumerable<ValidationResult> Validate(ValidationContext context)
    {
        if (ActorIds is null || TeamIds is null) yield break;
        if (ActorIds.Any(x => string.IsNullOrWhiteSpace(x) || x.Length > 80 || x != x.Trim()))
            yield return new("Choose valid actor IDs.", [nameof(ActorIds)]);
        if (TeamIds.Any(x => x is null || !System.Text.RegularExpressions.Regex.IsMatch(x, "^[a-z0-9][a-z0-9-]{0,63}$")))
            yield return new("Choose valid team IDs.", [nameof(TeamIds)]);
        if (ActorIds.Distinct(StringComparer.Ordinal).Count() != ActorIds.Length
            || TeamIds.Distinct(StringComparer.Ordinal).Count() != TeamIds.Length)
            yield return new("Each actor and team may be selected only once.");
        // A lead must survive unrelated team membership edits; select that person explicitly.
        if (LeadActorId is not null && !ActorIds.Contains(LeadActorId, StringComparer.Ordinal))
            yield return new("The accountable lead must be an explicit participant.", [nameof(LeadActorId)]);
    }
}

public sealed class ReplaceTaskParticipationRequest : TaskParticipantSelection
{
    [Range(1, int.MaxValue)] public int ExpectedVersion { get; set; }
    [Required, StringLength(1000)] public string Reason { get; set; } = "";
    [BoardMeta] public JsonElement Meta { get; set; }
    internal JsonElement? SuppliedMeta => Meta.Supplied();
}
