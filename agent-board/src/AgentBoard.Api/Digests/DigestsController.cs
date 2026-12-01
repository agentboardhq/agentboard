using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Digests;

/// <summary>
/// Digest schedules are operator configuration, not board content, so the whole controller is
/// <see cref="AdminOnlyAttribute"/>: a per-agent token gets 403, because it authenticated correctly and
/// simply is not the operator.
/// </summary>
[ApiController]
[Route("api/v1/digests")]
[AdminOnly]
public sealed class DigestsController(DigestStore store, DigestRunner runner) : ControllerBase
{
    [HttpGet]
    public Task<IReadOnlyList<DigestSchedule>> List(CancellationToken ct) => store.ListAsync(ct);

    [HttpPost]
    public async Task<IActionResult> Create(CreateDigestRequest input, CancellationToken ct)
    {
        var channel = input.Channel.Trim();
        var template = input.PathTemplate.Trim();
        // Validated here rather than only in SQL, so the operator is told which token is missing or what
        // the template expands to instead of reading a constraint name out of a 500.
        if (DigestTemplates.Rejection(template, channel) is { } rejection)
            return Problem(statusCode: 400, title: rejection);
        try
        {
            var schedule = await store.CreateAsync(channel, template, input.EveryHours, input.RequestSummary,
                HttpContext.Caller().Resolve(AuditWriter.WorkspaceActor), HttpContext.Caller(), ct);
            return Created($"/api/v1/digests/{schedule.Id}", schedule);
        }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.ForeignKeyViolation)
        { return Problem(statusCode: 400, title: $"Channel '{channel}' does not exist."); }
        catch (PostgresException ex) when (ex.SqlState == PostgresErrorCodes.UniqueViolation)
        { return Problem(statusCode: 409, title: "A digest is already configured for this channel and path template."); }
        catch (AdminIdentityRefused) { return Refused(); }
    }

    [HttpPatch("{id:int}")]
    public async Task<IActionResult> Update(int id, UpdateDigestRequest input, CancellationToken ct)
    {
        try { return await store.UpdateAsync(id, input, HttpContext.Caller(), ct) is { } schedule ? Ok(schedule) : NotFoundSchedule(); }
        catch (AdminIdentityRefused) { return Refused(); }
    }

    [HttpDelete("{id:int}")]
    public async Task<IActionResult> Delete(int id, CancellationToken ct)
    {
        try { return await store.DeleteAsync(id, HttpContext.Caller(), ct) ? NoContent() : NotFoundSchedule(); }
        catch (AdminIdentityRefused) { return Refused(); }
    }

    // The title the identity routes give for the same refusal: the session stopped being an administrator's
    // while this write waited.
    private ObjectResult Refused() => Problem(statusCode: 403, title: "An active administrator session is required.");

    /// <summary>
    /// Runs now, ignoring <c>next_run_at</c> and <c>enabled</c> - disabling stops the timer, not the
    /// operator. The full result is the response body: which pages were written at which versions, the id
    /// range folded in, and any summary task, because a digest nobody can observe is a digest nobody can
    /// trust. It also reschedules, so a manual run and a timer run leave the schedule in the same state.
    /// </summary>
    [HttpPost("{id:int}/run")]
    public async Task<IActionResult> Run(int id, CancellationToken ct)
    {
        try
        {
            var result = await runner.RunAsync(id, ct, HttpContext.Caller());
            return result.Channel is null ? NotFoundSchedule() : Ok(result);
        }
        // Says what did and did not happen, because a manual run is not all-or-nothing (see RunAsync): pages
        // that committed before the refusal stand, and the watermark did not move.
        catch (AdminIdentityRefused)
        {
            return Problem(statusCode: 403, title: "An active administrator session is required. The run stopped: "
                + "pages saved before your session ended remain, no further page or summary task was written, "
                + "and the schedule's watermark was not advanced.");
        }
    }

    private IActionResult NotFoundSchedule() => Problem(statusCode: 404, title: "No digest schedule with this id.");
}
