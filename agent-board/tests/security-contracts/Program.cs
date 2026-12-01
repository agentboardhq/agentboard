using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Routing;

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
