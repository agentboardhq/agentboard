using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Teams;

/// <summary>
/// Users are administrative, unlike teams: an agent may create and join a working group, but only
/// the operator decides which human principal an agent belongs to. A per-agent token gets 403 here,
/// not 401 -- see <see cref="AdminOnlyAttribute"/>.
/// </summary>
[ApiController]
[Route("api/v1/users")]
[AdminOnly]
public sealed class UsersController(UserStore users) : ControllerBase
{
    [HttpGet]
    public Task<IReadOnlyList<UserDto>> List(CancellationToken ct) => users.ListAsync(ct);

    [HttpPost]
    public async Task<IActionResult> Create(CreateUserRequest input, CancellationToken ct)
    {
        try
        {
            return await users.CreateAsync(input, HttpContext.Caller(), ct) is { } created
                ? Created($"/api/v1/users/{created.Id}", created)
                : Problem(statusCode: 409, title: "A user with this id already exists.");
        }
        catch (AdminIdentityRefused) { return Refused(); }
    }

    /// <summary>Removes the principal. Agents they owned become unclaimed; nothing else moves.</summary>
    /// <summary>
    /// 409 rather than 400 when they still own agents: the request is well formed and would succeed
    /// once the agents are reassigned, which is exactly what a conflict means everywhere else here.
    /// The title names the count and the route that fixes it, because "cannot delete" without a way
    /// forward sends an operator to read the schema.
    /// </summary>
    [HttpDelete("{id}")]
    public async Task<IActionResult> Delete(string id, CancellationToken ct)
    {
        try
        {
            return await users.DeleteAsync(id, HttpContext.Caller(), ct) switch
            {
                UserDeleted.Deleted => NoContent(),
                UserDeleted.OwnsAgents => Problem(statusCode: 409,
                    title: "This user owns agents or has a human account. Human accounts must be disabled, not deleted. Reassign agents "
                         + "with PUT /api/v1/agents/{id}/owner before deleting the user."),
                _ => Problem(statusCode: 404, title: "No user with this id."),
            };
        }
        catch (AdminIdentityRefused) { return Refused(); }
    }

    // The title the identity routes give for the same refusal: the session stopped being an administrator's
    // while this write waited.
    private ObjectResult Refused() => Problem(statusCode: 403, title: "An active administrator session is required.");
}
