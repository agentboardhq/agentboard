using System.ComponentModel.DataAnnotations;

namespace AgentBoard.Api.Teams;

/// <summary>A human principal. Owns agents and nothing else; never recorded as an actor.</summary>
public sealed record UserDto(string Id, string DisplayName, DateTime CreatedAt, int AgentCount);

/// <summary>
/// A working group. <paramref name="ArchivedAt"/> is the whole of its lifecycle: an abandoned team
/// keeps its row so that tasks and messages addressed to it still resolve.
/// </summary>
public sealed record TeamDto(string Id, string Name, string Description, string CreatedBy,
    DateTime CreatedAt, DateTime? ArchivedAt, int MemberCount);

public sealed record TeamMemberDto(string AgentId, string Role, string AddedBy, DateTime AddedAt);

public sealed record TeamDetailDto(TeamDto Team, IReadOnlyList<TeamMemberDto> Members);

/// <summary>Why an add did or did not happen. The controller maps each arm to its own status.</summary>
public enum MemberAdd { NoTeam, NoAgent, Archived, Added, Existing }

public sealed class CreateUserRequest
{
    /// <summary>Same shape and width as an agent id, so the two id spaces read alike.</summary>
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string Id { get; set; } = "";
    [Required, StringLength(120, MinimumLength = 1)] public string DisplayName { get; set; } = "";
}

public sealed class CreateTeamRequest
{
    /// <summary>Channel-name character class, so a team id is also a legal 'team:&lt;id&gt;' recipient.</summary>
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,63}$")] public string Id { get; set; } = "";
    [Required, StringLength(120, MinimumLength = 1)] public string Name { get; set; } = "";
    [StringLength(240)] public string Description { get; set; } = "";
}

public sealed class AddTeamMemberRequest
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string AgentId { get; set; } = "";
    [RegularExpression("^(member|owner)$")] public string Role { get; set; } = "member";
}

public sealed class TeamQuery
{
    /// <summary>Archived teams are excluded by default: they are the abandoned ones.</summary>
    public bool IncludeArchived { get; set; }
    /// <summary>Only teams this agent belongs to. This is how an agent asks what it is part of.</summary>
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string? Agent { get; set; }
}
