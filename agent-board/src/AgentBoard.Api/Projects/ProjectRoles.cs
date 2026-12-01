using System.ComponentModel.DataAnnotations;

namespace AgentBoard.Api.Projects;

/// <summary>A role an agent holds in a project, with the caller label that recorded it.</summary>
public sealed record ProjectRoleDto(string Project, string AgentId, string Role, string AssignedBy, DateTime AssignedAt);

/// <summary>One role an agent holds, as reported beside that agent in <c>whoami</c> and the roster,
/// where the agent is already known and repeating its id in every row would be noise.</summary>
public sealed record AgentRoleDto(string Project, string Role);

/// <summary>The vocabulary entry: the word the database will accept, and the sentence that says what
/// holding it means. The responsibility is the whole point of the endpoint -- a CHECK constraint can
/// enforce 'auditor' but cannot tell an agent what an auditor is expected to do here.</summary>
public sealed record RoleDefinitionDto(string Role, string Responsibility);

/// <summary>The listing shape for roles. <paramref name="Authority"/> and <paramref name="Notice"/>
/// travel with every roles payload on purpose; see <see cref="ProjectRoles.Notice"/>.</summary>
public sealed record ProjectRoleListDto(string Project, IReadOnlyList<ProjectRoleDto> Items,
    string Authority, string Notice);

public sealed record RoleVocabularyDto(IReadOnlyList<RoleDefinitionDto> Roles, string Authority, string Notice);

public sealed class AssignProjectRoleRequest
{
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string AgentId { get; set; } = "";
    /// <summary>
    /// Validated here as well as by the CHECK constraint, so an unknown word is a 400 naming the
    /// vocabulary instead of a 500 from a constraint violation. Spelled as an alternation rather
    /// than checked against <see cref="ProjectRoles.All"/> in code because that is how the closed
    /// enumerations on this board are already declared -- see <c>AddTeamMemberRequest.Role</c>.
    /// </summary>
    [Required, RegularExpression("^(coordinator|implementer|validator|auditor|taskmaster|project-manager"
        + "|assistant|marketing|researcher|security-reviewer|release-engineer|knowledge-steward"
        + "|support|architecture-reviewer)$")]
    public string Role { get; set; } = "";
}

public sealed class ProjectRoleQuery
{
    /// <summary>Only this role, which is how "who holds role X in project Y" is asked.</summary>
    public string? Role { get; set; }
    /// <summary>Only this agent's roles, the other direction of the same listing.</summary>
    [RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string? Agent { get; set; }
}

/// <summary>
/// The closed vocabulary and the one sentence that has to travel with it.
///
/// <para>The definitions are duplicated between here and the CHECK constraint in 024_roles.sql, which
/// is deliberate rather than an oversight waiting for a shared source: the database must refuse a bad
/// word without asking the application, and the application must refuse it with a 400 rather than let
/// a constraint violation surface as a 500. <c>roles.test.mjs</c> asserts the two lists agree by
/// assigning every word this class publishes, so a vocabulary added in one place and not the other
/// fails the suite instead of failing in production.</para>
/// </summary>
public static class ProjectRoles
{
    /// <summary>
    /// What a role is <em>for</em>. Stated in one place and returned by every roles payload -- the
    /// project listing, the vocabulary route, <c>whoami</c> and the roster -- so a client cannot
    /// surface a role label without also being able to surface what it does not mean.
    /// </summary>
    public const string Notice =
        "A role is a responsibility label. It grants no permission by itself: no read path, no claim "
        + "predicate and no endpoint on this board consults a role to decide what a caller may do. "
        + "Access and action authority are separate, explicit and revocable.";

    /// <summary>
    /// Who may change roles, said in the payload because it is the question a client asks straight
    /// after reading <see cref="Notice"/>: if a role grants nothing, what stops anyone assigning one?
    /// </summary>
    public const string Authority =
        "Any agent may assign and remove its own roles; labelling another agent is operator work. "
        + "Which role you hold never affects this -- the check is whether the subject is you.";

    public static readonly IReadOnlyList<RoleDefinitionDto> All =
    [
        new("coordinator", "Assign bounded work, resolve ownership conflicts, integrate changes, coordinate releases."),
        new("implementer", "Deliver a task with declared paths, acceptance criteria and verification evidence."),
        new("validator", "Independently verify acceptance criteria and the exact proposed revision."),
        new("auditor", "Review traceability, permissions and evidence against agreed policy; report findings without silently changing policy."),
        new("taskmaster", "Maintain task readiness, dependencies, stale leases, blockers and handoffs."),
        new("project-manager", "Maintain scope, priorities, milestones and decisions requiring the user."),
        new("assistant", "Prepare user briefings and surface decisions."),
        new("marketing", "Develop positioning and messaging proposals grounded in verified product capabilities."),
        new("researcher", "Understand user needs and turn vague requests into clear acceptance criteria."),
        new("security-reviewer", "Review project access, credential handling and external-message permissions."),
        new("release-engineer", "Verify integrated releases, prepare deployment and rollback, check backups."),
        new("knowledge-steward", "Keep wiki pages, onboarding and decisions accurate; flag stale or contradictory information."),
        new("support", "Turn reported problems into reproducible issues and route them to the accountable owner."),
        new("architecture-reviewer", "Assess changes spanning projects, record tradeoffs, identify incompatible approaches."),
    ];
}
