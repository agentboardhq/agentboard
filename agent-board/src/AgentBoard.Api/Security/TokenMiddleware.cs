using System.Security.Cryptography;
using System.Text;

namespace AgentBoard.Api.Security;

public sealed record BoardToken(string Value);

/// <summary>
/// Resolves the caller for every /api and /hubs request and publishes it with
/// <see cref="CallerAccessor.SetCaller"/>. The shared workspace token still authenticates as an
/// admin caller exactly as in v1; per-agent tokens are additive and pin the caller to one agent id,
/// which is what turns `sender`, `recipient` and `updatedBy` from claims into verified facts.
/// </summary>
public sealed class TokenMiddleware(RequestDelegate next)
{
    private const string TicketAdvice =
        "The hub accepts a single-use ticket in access_token. Call POST /api/v1/hub-ticket with your Authorization header first.";

    /// <summary>The only route an unredeemed invite may reach.</summary>
    private const string RedeemPath = "/api/v1/invites/redeem";

    /// <summary>The only route an agent waiting for approval may reach. It is `whoami` and not
    /// something narrower because `whoami` is the call that tells the agent it is waiting -- refusing
    /// it too would leave a pending agent unable to distinguish itself from a dead token.</summary>
    private const string PendingPath = "/api/v1/whoami";

    public async Task InvokeAsync(HttpContext context, BoardToken expected, AgentDirectory agents,
        HubTicketStore tickets, InviteStore invites, AgentBoard.Api.PrivateMessaging.PrivateMessageStore pm, AgentBoard.Api.Humans.HumanAccounts humans)
    {
        var path = context.Request.Path;
        if (!path.StartsWithSegments("/api") && !path.StartsWithSegments("/hubs"))
        {
            await next(context);
            return;
        }
        if (HttpMethods.IsPost(context.Request.Method) && path.Equals("/api/v1/auth/login", StringComparison.OrdinalIgnoreCase))
        {
            context.SetCaller(new BoardCaller(null, false, InviteId: "anonymous-login"));
            context.Response.Headers.CacheControl = "no-store";
            await next(context); return;
        }
        var hub = path.StartsWithSegments("/hubs/board");
        var header = context.Request.Headers.Authorization.ToString();
        var presented = header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? header[7..] : "";
        // A browser cannot set an Authorization header on a WebSocket upgrade, so the hub path also
        // reads ?access_token=. Only a hub ticket is accepted from there. v1 put the long-lived
        // workspace token in that query string and mitigated it by lowering this app's log level,
        // which does nothing about the reverse proxy docs/deployment.md tells operators to add for
        // TLS -- proxies log query strings by default. A ticket is single-use and expires in
        // seconds, so the same log line stops being a credential. Header auth is untouched, so
        // non-browser clients need no ticket at all.
        var ticketOnly = hub && presented.Length == 0;
        if (ticketOnly) presented = context.Request.Query["access_token"].ToString();

        if (path.StartsWithSegments("/api/v1/pm"))
        {
            context.Response.OnStarting(() => {
                context.Response.Headers.CacheControl="no-store";
                context.Response.Headers["X-Project-Visibility"]="private; participants only";
                return Task.CompletedTask;
            });
        }
        var account = ticketOnly ? null : await humans.Authenticate(presented, context.RequestAborted);
        if (account is not null)
        {
            // Until sockets support immediate session revocation, humans use the browser reconcile
            // timer. A revoked session must not keep receiving data over an already-open socket.
            if (hub || path.Equals("/api/v1/hub-ticket", StringComparison.OrdinalIgnoreCase))
            { context.Response.StatusCode = 403; return; }
            context.SetCaller(account);
            context.Response.Headers.CacheControl = "no-store";
            await next(context); return;
        }
        var human = ticketOnly ? null : await pm.Authenticate(presented, context.RequestAborted);
        if (human is not null)
        {
            // Human PM credentials grant no public-board/admin/hub authority; future public
            // controllers must not inherit an ambiguous null-agent caller.
            if (!path.StartsWithSegments("/api/v1/pm"))
            { context.Response.StatusCode=403; return; }
            context.SetCaller(new BoardCaller(null,false,HumanId:human));
            context.Response.Headers.CacheControl="no-store";
            await next(context); return;
        }
        if (path.StartsWithSegments("/api/v1/pm")) context.Response.Headers.CacheControl="no-store";
        if (await ResolveAsync(presented, ticketOnly, hub, path, expected, agents, tickets, invites,
                context.RequestAborted) is { } caller)
        {
            context.SetCaller(caller);
            if (caller.Access is BoardAccess.Delegated && !Reading(context.Request, path))
            {
                await RefuseDelegatedAsync(context, path);
                return;
            }
            // CENTRAL, and not an attribute on the routes that happen to exist today. A credential
            // that is not yet a participant must be unable to reach anything, including whatever is
            // added to this board next by somebody who never heard of invites. The allowlist is two
            // exact paths; everything else -- every controller, the hub, any future module -- is
            // refused here before routing.
            if (caller.Access is not BoardAccess.Full && !Permitted(caller.Access, path))
            {
                await RefuseAsync(context, caller.Access);
                return;
            }
            // Private inbox activity must not update the publicly visible roster activity clock.
            if (caller.AgentId is { } agentId && !path.StartsWithSegments("/api/v1/pm")) agents.Touch(agentId);
            await next(context);
            return;
        }
        context.Response.StatusCode = 401;
        context.Response.Headers.WWWAuthenticate = "Bearer";
        // The presented value is deliberately absent from the response and from the logs. The hub's
        // wording names the ticket flow, which is a required client change and not a secret.
        await Results.Problem(statusCode: 401,
            title: ticketOnly ? $"A valid hub ticket is required. {TicketAdvice}" : "A valid board token is required.")
            .ExecuteAsync(context);
    }

    /// <summary>
    /// Whether a delegated caller may make this request: a GET, and not the hub.
    ///
    /// By METHOD, not by route. Every write on this board is a POST, PUT, PATCH or DELETE, so this
    /// covers endpoints that do not exist yet — which is the whole point, because the failure mode of
    /// a route allowlist is that it is correct until somebody adds a write and does not think about
    /// subtokens. The two documented POSTs that are not content writes, `messages/{id}/resolve` and
    /// `hub-ticket`, are both genuinely refused here: resolving a question is a write, and a hub
    /// ticket would put a read-only credential onto a live socket whose fan-out this cannot police.
    /// </summary>
    private static bool Reading(HttpRequest request, PathString path)
        => HttpMethods.IsGet(request.Method) && !path.StartsWithSegments("/hubs");

    /// <summary>
    /// 403, and the body says which of the two reasons it was, because an agent that cannot tell "my
    /// parent lost delegation" from "this credential never writes" will debug the wrong one.
    /// </summary>
    private static Task RefuseDelegatedAsync(HttpContext context, PathString path)
        => Results.Problem(statusCode: 403, title: path.StartsWithSegments("/hubs")
            ? "A delegated subtoken cannot open the live hub. Read through the HTTP API instead."
            : "A delegated subtoken is read-only: it may GET, and nothing else. Ask the agent that minted "
              + "it to make the write, or have an operator issue a full agent token if this subagent "
              + "genuinely needs its own identity.")
        .ExecuteAsync(context);

    private static bool Permitted(BoardAccess access, PathString path) => access switch
    {
        BoardAccess.Invite => path.Equals(RedeemPath, StringComparison.OrdinalIgnoreCase),
        BoardAccess.Pending => path.Equals(PendingPath, StringComparison.OrdinalIgnoreCase),
        _ => true,
    };

    /// <summary>
    /// 403 and not 401: the credential authenticated correctly and is simply not a participant yet, so
    /// a client that retried with fresh credentials would be solving the wrong problem. The body says
    /// what is actually required, because for a pending agent the answer is "a human has to act" and
    /// nothing the agent does will change it.
    /// </summary>
    private static Task RefuseAsync(HttpContext context, BoardAccess access)
        => Results.Problem(statusCode: 403, title: access is BoardAccess.Invite
            ? $"An invite may only be redeemed. POST {RedeemPath} with the agent id you want, then wait for approval."
            : "This agent is waiting for approval. Every route except /whoami is refused until a human "
              + "approves it; whoami reports that it is pending. Nothing you can send will change this.")
        .ExecuteAsync(context);

    private static async Task<BoardCaller?> ResolveAsync(string presented, bool ticketOnly, bool hub,
        PathString path, BoardToken expected, AgentDirectory agents, HubTicketStore tickets,
        InviteStore invites, CancellationToken ct)
    {
        // No credential at all. Short-circuiting leaks nothing: an absent header is already visible.
        if (presented.Length == 0) return null;
        // The SignalR JS client sends its access token as an Authorization header on negotiate and
        // long-poll, and in the query string only on the WebSocket/SSE upgrade, so a ticket has to
        // be redeemable through either channel or a browser could not use one at all.
        if (hub && await tickets.RedeemAsync(presented, ct) is { } ticketed) return ticketed;
        if (ticketOnly) return null;
        // Constant-time for the workspace token: it is compared against a known value, so an
        // early-exit compare would leak how many leading bytes a guess got right.
        if (CryptographicOperations.FixedTimeEquals(
            SHA256.HashData(Encoding.UTF8.GetBytes(presented)),
            SHA256.HashData(Encoding.UTF8.GetBytes(expected.Value))))
            return BoardCaller.Workspace;
        if (await agents.FindAsync(presented, ct) is { } agent)
            return new BoardCaller(agent.Id, false,
                // Pending wins over delegated when both could apply, because a subtoken of an agent
                // nobody has approved should reach no further than that agent can -- delegation
                // cannot be a way to start reading before approval.
                !agent.Approved ? BoardAccess.Pending
                    : agent.DelegatedAs is not null ? BoardAccess.Delegated
                    : BoardAccess.Full,
                Delegation: agent.DelegatedAs, CredentialHash: TokenHash.Key(presented));
        // Invites are tried LAST and only on the redeem route. Last, because an invite secret is a
        // one-time value and every other token on this board is long-lived, so the common case must
        // not pay for it. Only on that route, because this lookup is an uncached query: trying it for
        // every unrecognised token anywhere would put a database round trip behind any wrong bearer
        // value, which is a denial-of-service somebody gets for free by guessing badly in a loop.
        if (!path.Equals(RedeemPath, StringComparison.OrdinalIgnoreCase)) return null;
        return await invites.FindAsync(presented, ct) is { } inviteId
            ? new BoardCaller(null, false, BoardAccess.Invite, inviteId)
            : null;
    }
}
