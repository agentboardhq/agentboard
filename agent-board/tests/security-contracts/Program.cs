using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging;
using Npgsql;

// Directly exercise the uninitialized boundary: ordinary HTTP tests always traverse authentication,
// so they cannot detect a regression back to an implicit administrator on a future unprotected path.
static void Refuses(Action action, string guarantee)
{
    try { action(); }
    catch (InvalidOperationException)
    {
        Console.WriteLine($"Verified: {guarantee}");
        return;
    }
    throw new Exception($"FAILED: {guarantee}");
}
static void Same(BoardCaller expected, BoardCaller actual, string guarantee)
{
    if (!ReferenceEquals(expected, actual)) throw new Exception($"FAILED: {guarantee}");
    Console.WriteLine($"Verified: {guarantee}");
}

var absent = new DefaultHttpContext();
Refuses(() => absent.Caller(), "missing identity cannot become workspace administrator");
absent.Items["board-caller"] = "not an authenticated caller";
Refuses(() => absent.Caller(), "malformed identity cannot become workspace administrator");
var filterContext = new AuthorizationFilterContext(
    new ActionContext(new DefaultHttpContext(), new RouteData(), new ActionDescriptor()),
    new List<IFilterMetadata>());
Refuses(() => new AdminOnlyAttribute().OnAuthorization(filterContext),
    "admin filter cannot authorize a request whose identity was never established");

var context = new DefaultHttpContext();
foreach (var caller in new[] {
    new BoardCaller("ordinary-agent", false),
    new BoardCaller("pending-agent", false, BoardAccess.Pending),
    new BoardCaller("parent-agent", false, BoardAccess.Delegated, Delegation: "reader"),
    new BoardCaller(null, false, InviteId: "anonymous-login"),
    new BoardCaller(null, true, PublicHumanId: "human-admin"),
    BoardCaller.Workspace })
{
    context.SetCaller(caller);
    Same(caller, context.Caller(), $"explicit {caller.AuditActor}/{caller.Access} identity retains its authority");
}
context.Items.Clear();
Refuses(() => context.Caller(), "cleared context cannot retain prior administrator authority");

// Leave the background consumer stopped so saturation is deterministic and needs no database outage.
// Exercise the real writer: a separate channel test would miss a wrong full-mode choice in production.
await using var auditDb = NpgsqlDataSource.Create("Host=127.0.0.1;Port=1;Database=unused;Username=unused;Password=unused");
var auditLog = new AuditLog();
using var audit = new AuditWriter(auditDb, auditLog);
var enqueues = Task.Run(() =>
{
    for (var i = 0; i < 4096; i++)
        audit.Enqueue(new(DateTime.UtcNow, "ordinary-agent", false, "POST", $"/api/accepted/{i}", 201, null));
    if (auditLog.Warnings.Count != 0)
        throw new Exception("FAILED: available audit capacity must not report lost requests");
    Console.WriteLine("Verified: available audit capacity does not report lost requests");
    audit.Enqueue(new(DateTime.UtcNow, "overflow-one", false, "PATCH", "/api/overflow/one", 200, null));
    audit.Enqueue(new(DateTime.UtcNow, "overflow-two", false, "DELETE", "/api/overflow/two", 204, null));
});
await enqueues.WaitAsync(TimeSpan.FromSeconds(10));
Console.WriteLine("Verified: audit saturation never waits for the stopped database consumer");
if (auditLog.Warnings.Count != 2
    || !auditLog.Warnings[0].Contains("PATCH /api/overflow/one by overflow-one")
    || !auditLog.Warnings[1].Contains("DELETE /api/overflow/two by overflow-two"))
    throw new Exception("FAILED: each rejected audit entry must warn with its own request and verified actor");
Console.WriteLine("Verified: each rejected audit entry warns with its own request and verified actor");

sealed class AuditLog : ILogger<AuditWriter>
{
    public List<string> Warnings { get; } = [];
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel logLevel) => true;
    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
        Func<TState, Exception?, string> formatter)
    {
        if (logLevel == LogLevel.Warning) Warnings.Add(formatter(state, exception));
    }
}
