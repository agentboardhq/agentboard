using System.ComponentModel.DataAnnotations;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;

namespace AgentBoard.Api.Humans;

public sealed record LoginRequest(
    [Required, EmailAddress, StringLength(254)] string Email,
    [Required, StringLength(256)] string Password);
public sealed record CreateHumanRequest(
    [Required, StringLength(120, MinimumLength = 1)] string Name,
    [Required, EmailAddress, StringLength(254)] string Email,
    [Required, StringLength(256, MinimumLength = 12)] string Password,
    bool IsAdmin = false);
public sealed record UpdateHumanRequest(bool? Enabled,
    [StringLength(256, MinimumLength = 12)] string? Password);
public sealed record ChangePasswordRequest(
    [Required, StringLength(256)] string CurrentPassword,
    [Required, StringLength(256, MinimumLength = 12)] string Password);

[ApiController]
[Route("api/v1/auth")]
public sealed class HumanAccountsController(HumanAccounts accounts) : ControllerBase
{
    [HttpPost("login")]
    public async Task<IActionResult> Login(LoginRequest input, CancellationToken ct)
    {
        Response.Headers.CacheControl = "no-store";
        var session = await accounts.Login(input.Email, input.Password, ct);
        if (session is null) return Problem(statusCode: 401, title: "Unable to sign in. Check your credentials or ask an administrator.");
        HttpContext.SetCaller(new BoardCaller(null, session.User.IsAdmin,
            HumanId: session.User.Id.ToString(), PublicHumanId: session.User.Id.ToString(), HumanName: session.User.Name));
        return Ok(session);
    }

    [HttpPost("logout")]
    public async Task<IActionResult> Logout(CancellationToken ct)
    {
        var header = Request.Headers.Authorization.ToString();
        if (header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            await accounts.Logout(header[7..], ct);
        return NoContent();
    }

    [HttpPost("password")]
    public async Task<IActionResult> ChangePassword(ChangePasswordRequest input, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        if (caller.PublicHumanId is null || caller.LocalAdminToken)
            return Problem(statusCode: 403, title: "Sign in with your email account to change its password.");
        return await accounts.ChangePassword(Guid.Parse(caller.PublicHumanId), input.CurrentPassword, input.Password, ct)
            ? NoContent() : Problem(statusCode: 400, title: "The current password is incorrect.");
    }

    [HttpGet("accounts"), AdminOnly]
    public Task<IReadOnlyList<HumanAccount>> List(CancellationToken ct) => accounts.List(ct);

    [HttpPost("accounts"), AdminOnly]
    public async Task<IActionResult> Create(CreateHumanRequest input, CancellationToken ct)
    {
        try
        {
            return await accounts.Create(input.Name, input.Email, input.Password, input.IsAdmin, HttpContext.Caller(), ct) is { } account
                ? Created("/api/v1/auth/accounts/" + account.Id, account)
                : Problem(statusCode: 409, title: "An account with this email already exists.");
        }
        catch (AccountRefusedException refused) { return Problem(statusCode: refused.Status, title: refused.Message); }
    }

    [HttpPatch("accounts/{id:guid}"), AdminOnly]
    public async Task<IActionResult> Update(Guid id, UpdateHumanRequest input, CancellationToken ct)
    {
        if (input.Enabled is null && input.Password is null)
            return Problem(statusCode: 400, title: "Supply enabled or a new password.");
        try
        {
            return await accounts.Update(id, input.Enabled, input.Password, HttpContext.Caller(), ct) ? NoContent()
                : Problem(statusCode: 404, title: "No editable account with this id. The local administrator token is managed in server configuration.");
        }
        catch (AccountRefusedException refused) { return Problem(statusCode: refused.Status, title: refused.Message); }
    }
}
