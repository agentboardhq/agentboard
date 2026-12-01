using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Projects;

/// <summary>
/// Project roles: who is responsible for what inside one project. The same agent may coordinate here
/// and implement there, which is why a role hangs off the pair and not off the agent.
///
/// <para><b>No route below consults a role to decide anything.</b> The one permission question this
/// controller asks is "is the subject of this write the caller itself?", and that question has the
/// same answer whether the caller holds <c>coordinator</c>, <c>auditor</c> or nothing at all. There is
/// no arm where a role widens or narrows what happens -- searching this file for a role name finds
/// only the payload it returns. That is the accepted proposal's constraint, made structural: "a role
/// label grants no permission by itself; access and action authority are separate, explicit and
/// revocable."</para>
///
/// <para><b>Why self-or-admin, and not the team rule.</b> Teams let any member add anybody, on the
/// argument that a working group hides nothing so requiring a permission request to add a collaborator
/// would be friction with no safety benefit. Roles are a step further out: a role is a claim about
/// what somebody is <em>accountable</em> for, and the obvious alternative -- letting whoever holds
/// <c>coordinator</c> staff the project -- is precisely the design error this feature is under
/// instruction to avoid, because it makes one label the gate on the others. The remaining choices were
/// "anyone may label anyone", which lets a passing agent name a third party as this project's
/// security-reviewer with nobody's agreement, and "self, or the operator", which is what this is. An
/// agent declaring its own responsibilities needs no permission; recording somebody else's is
/// operator work, the same line ownership draws.</para>
///
/// <para>Every listing here returns the same rows to every token. Nothing about a role is hidden, so a
/// project that does not exist answers 404 rather than 403 -- refusing first would only make a typo
/// look like a permission problem.</para>
/// </summary>
[ApiController]
[Route("api/v1")]
public sealed class RolesController(RoleStore roles, ProjectDirectory projects) : ControllerBase
{
    /// <summary>
    /// The closed vocabulary, with what holding each word is understood to mean. Served rather than
    /// left to the docs because an agent choosing a role needs the responsibility, not just the
    /// spelling, and the docs are not on its round trip. Mirrors <c>GET /language</c>, which publishes
    /// the BAL vocabulary for the same reason.
    /// </summary>
    [HttpGet("roles")]
    public RoleVocabularyDto Vocabulary() => new(ProjectRoles.All, ProjectRoles.Authority, ProjectRoles.Notice);

    /// <summary>
    /// Who holds which role in this project. <c>?role=</c> is the answer to "who holds role X in
    /// project Y"; <c>?agent=</c> is the same listing read from the other end.
    /// </summary>
    [HttpGet("projects/{project}/roles")]
    public async Task<IActionResult> List(string project, [FromQuery] ProjectRoleQuery query, CancellationToken ct)
    {
        if (!await projects.ContainsAsync(project, ct)) return Problem(statusCode: 404, title: "No project with this id.");
        return Ok(new ProjectRoleListDto(project, await roles.ListAsync(project, query, ct),
            ProjectRoles.Authority, ProjectRoles.Notice));
    }

    /// <summary>
    /// Records that an agent holds a role here. Idempotent: re-declaring a role already held answers
    /// 200 rather than 409, because an agent restating its responsibilities at session start is the
    /// expected traffic and a retried declaration must be safe.
    /// </summary>
    [HttpPost("projects/{project}/roles")]
    public async Task<IActionResult> Assign(string project, AssignProjectRoleRequest input, CancellationToken ct)
    {
        if (Refuse(input.AgentId, "assign a role to") is { } refusal) return refusal;
        try
        {
            var result = await roles.AssignAsync(project, input.AgentId, input.Role, HttpContext.Caller(), ct);
            return result switch
            {
                RoleStore.RoleAssign.NoProject => Problem(statusCode: 404, title: "No project with this id."),
                RoleStore.RoleAssign.NoAgent => Problem(statusCode: 404, title: $"No agent '{input.AgentId}'."),
                RoleStore.RoleAssign.Existing => Ok(await ListedAsync(project, ct)),
                _ => Created($"/api/v1/projects/{project}/roles", await ListedAsync(project, ct)),
            };
        }
        catch (AdminIdentityRefused) { return RefusedAdmin(); }
    }

    /// <summary>Withdrawing a role needs nothing from anybody when it is your own. Unknown assignment
    /// → 404: there is nothing to remove, and saying so is more useful than a silent 204.</summary>
    [HttpDelete("projects/{project}/roles/{agentId}/{role}")]
    public async Task<IActionResult> Remove(string project, string agentId, string role, CancellationToken ct)
    {
        if (Refuse(agentId, "remove a role from") is { } refusal) return refusal;
        try
        {
            return await roles.RemoveAsync(project, agentId, role, HttpContext.Caller(), ct)
                ? NoContent()
                : Problem(statusCode: 404, title: $"Agent '{agentId}' does not hold role '{role}' in project '{project}'.");
        }
        catch (AdminIdentityRefused) { return RefusedAdmin(); }
    }

    /// <summary>
    /// The early permission test is deliberately blind to roles; the store rechecks administrators
    /// inside the mutation transaction after waits. The caller
    /// must be the agent being labelled, or the operator. Which role is being assigned, and which
    /// roles the caller already holds, are not read -- neither here nor anywhere else.
    /// </summary>
    private IActionResult? Refuse(string subject, string verb)
    {
        var caller = HttpContext.Caller();
        if (caller.IsAdmin || string.Equals(caller.AgentId, subject.Trim(), StringComparison.OrdinalIgnoreCase))
            return null;
        return Problem(statusCode: 403,
            title: $"Only agent '{subject}' or an admin caller may {verb} it. A role you already hold grants nothing here.");
    }

    private ObjectResult RefusedAdmin() => Problem(statusCode: 403, title: "An active administrator session is required.");

    private async Task<ProjectRoleListDto> ListedAsync(string project, CancellationToken ct)
        => new(project, await roles.ListAsync(project, new(), ct), ProjectRoles.Authority, ProjectRoles.Notice);
}
