using AgentBoard.Api.Attachments;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;
using AgentBoard.Api.Coordination;
using AgentBoard.Api.Data;
using AgentBoard.Api.Digests;
using AgentBoard.Api.Insights;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Security;
using AgentBoard.Api.Teams;
using AgentBoard.Api.Wiki;
using Npgsql;

if (args.Contains("--healthcheck"))
{
    try
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        var response = await client.GetAsync(HealthProbeUrl());
        Environment.Exit(response.IsSuccessStatusCode ? 0 : 1);
    }
    catch { Environment.Exit(1); }
    return;
}

var builder = WebApplication.CreateBuilder(args);

// Migration authority belongs to a short-lived operator process. Keeping its credential
// out of the web process prevents a compromised request handler from acquiring DDL rights.
if (args.Contains("--migrate", StringComparer.Ordinal) || args.Contains("--verify-database", StringComparer.Ordinal))
{
    await using var database = NpgsqlDataSource.Create(builder.Configuration.GetConnectionString("Board")
        ?? throw new InvalidOperationException("ConnectionStrings:Board is required."));
    if (args.Contains("--migrate", StringComparer.Ordinal))
        await Database.InitializeAsync(database, builder.Configuration["Board:Database:RuntimeRole"]
            ?? throw new InvalidOperationException("Board:Database:RuntimeRole is required for migration."));
    else await Database.VerifyRuntimeAsync(database);
    Console.WriteLine("Verified: database " + (args.Contains("--migrate", StringComparer.Ordinal) ? "migration and runtime grants" : "runtime permissions and schema") + ".");
    return;
}

// Host-side recovery when every named admin is locked out (#492): run on the host, where the database is
// already within reach, so it grants nothing the host does not already have. Re-enables one named
// admin and sets its password, read from AGENTBOARD_RECOVERY_PASSWORD rather than an argument, because
// arguments are visible to every process listing on the machine. There is deliberately no HTTP route for
// this: one would be a way back to an account for whoever holds a token, the thing bootstrap closes.
if (args.Length >= 2 && args[0] == "--recover-admin")
{
    var password = Environment.GetEnvironmentVariable("AGENTBOARD_RECOVERY_PASSWORD");
    if (password is null || password.Length < 12)
    {
        Console.Error.WriteLine("Set AGENTBOARD_RECOVERY_PASSWORD to the new password (at least 12 characters).");
        Environment.Exit(2);
    }
    await using var recovery = NpgsqlDataSource.Create(builder.Configuration.GetConnectionString("Board")
        ?? throw new InvalidOperationException("ConnectionStrings:Board is required."));
    var recovered = await AgentBoard.Api.Humans.HumanAccounts.RecoverAdminAsync(recovery, args[1], password, CancellationToken.None);
    Console.WriteLine(recovered
        ? $"Re-enabled named admin {args[1]} with the new password; its sessions were ended."
        : $"No named admin account has the email {args[1]}. Nothing was changed.");
    Environment.Exit(recovered ? 0 : 1);
}
// Attachment bytes in and out of the object store through its S3 API (#528): the blob half of a backup,
// its restore, and a check that the running store holds every live attachment. Host-side and read from
// configuration the app already has, like --recover-admin; stdout carries only the archive.
if (await BlobTransfer.RunAsync(args, builder.Configuration) is { } blobExit) Environment.Exit(blobExit);
builder.Services.AddSingleton<AgentBoard.Api.Projects.ProjectDirectory>();
builder.Services.AddSingleton<AgentBoard.Api.Projects.ProjectModeStore>();
// Registered once, beside the directory it sits next to: RoleStore is injected by its own
// controller, by IdentityController (whoami reports the caller's roles) and by RosterStore, and
// two registrations of a singleton would silently hand one of them a different instance.
builder.Services.AddSingleton<AgentBoard.Api.Projects.RoleStore>();
builder.Services.AddScoped<AgentBoard.Api.Projects.ProjectScopeFilter>();
// Registered here rather than in either feature module, because it belongs to neither: messages and the
// wiki share it precisely so that what counts as a reference cannot differ between them, and a second
// registration under one module's name would invite a third under the other's.
builder.Services.AddSingleton<AgentBoard.Api.Language.ReferenceResolver>();
// Beside the resolver for the same reason it sits apart from the feature modules: search reads
// tasks, wiki pages and messages in one statement, so it belongs to none of the three and naming
// it after any one of them would be the first step towards a second copy under another.
builder.Services.AddSingleton<AgentBoard.Api.Search.SearchStore>();
builder.Services.AddControllers(o => o.Filters.AddService<AgentBoard.Api.Projects.ProjectScopeFilter>());
builder.Services.AddProblemDetails();
builder.Services.AddSignalR();
builder.Services.AddSingleton(_ => NpgsqlDataSource.Create(
    builder.Configuration.GetConnectionString("Board")
    ?? throw new InvalidOperationException("ConnectionStrings:Board is required.")));
builder.Services.AddMessaging();
builder.Services.AddCoordination();
builder.Services.AddWikiModule();
builder.Services.AddDigests();
builder.Services.AddTeams();
builder.Services.AddAttachments(builder.Configuration);
builder.Services.AddInsights();
var token = builder.Configuration["Board:ApiToken"];
if (string.IsNullOrWhiteSpace(token) || token.Length < 24)
    throw new InvalidOperationException("Set Board:ApiToken to a random token of at least 24 characters.");
builder.Services.AddSingleton(new BoardToken(token));
builder.Services.AddBoardSecurity();
builder.Services.AddSingleton<AgentBoard.Api.RateLimits.AdmissionBudget>();

// The board is the shared substrate every agent depends on, and nothing else stops a runaway loop:
// two agents politely acknowledging each other, or one retry loop minting a fresh idempotency key
// each attempt, can write rows all night. Throttling is not a security boundary here -- every caller
// has already authenticated -- it is a blast radius.
var writesPerMinute = builder.Configuration.GetValue("Board:RateLimit:WritesPerMinute", 120);
var readsPerMinute = builder.Configuration.GetValue("Board:RateLimit:ReadsPerMinute", 1200);
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (context, _) =>
    {
        if (context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            context.HttpContext.Response.Headers.RetryAfter =
                ((int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(CultureInfo.InvariantCulture);
        await Results.Problem(statusCode: StatusCodes.Status429TooManyRequests,
            title: "Rate limit reached for this token. Back off and retry; nothing was written.")
            .ExecuteAsync(context.HttpContext);
    };
    // Partitioned by token rather than by address: a looping agent is one token, while several agents
    // behind one VPN peer share an address. Reads are generous because bounded long polls and the
    // browser's reconcile timer are ordinary traffic; writes are what a loop turns into rows. Fixed
    // windows, not concurrency limits, because a 25-second long poll is a healthy request that must
    // not count as saturation.
    options.GlobalLimiter = PartitionedRateLimiter.Create<HttpContext, string>(context =>
    {
        var path = context.Request.Path;
        if (!path.StartsWithSegments("/api") && !path.StartsWithSegments("/hubs"))
            return RateLimitPartition.GetNoLimiter("unmetered");
        if (path.Equals("/api/v1/auth/login", StringComparison.OrdinalIgnoreCase))
            return RateLimitPartition.GetNoLimiter("login-admitted");
        var method = context.Request.Method;
        var write = HttpMethods.IsPost(method) || HttpMethods.IsPut(method)
            || HttpMethods.IsPatch(method) || HttpMethods.IsDelete(method);
        var caller = CallerKey(context);
        return write
            ? RateLimitPartition.GetFixedWindowLimiter("write:" + caller, _ => new FixedWindowRateLimiterOptions
            { PermitLimit = writesPerMinute, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 })
            : RateLimitPartition.GetFixedWindowLimiter("read:" + caller, _ => new FixedWindowRateLimiterOptions
            { PermitLimit = readsPerMinute, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 });
    });
});

var app = builder.Build();
app.UseExceptionHandler();
app.UseMiddleware<BrowserHeadersMiddleware>();
app.UseDefaultFiles();
app.UseStaticFiles();
app.UseMiddleware<AgentBoard.Api.RateLimits.AdmissionMiddleware>();
app.UseMiddleware<TokenMiddleware>();
app.UseRateLimiter();
// After authentication, so every audit row has a resolved actor and an anonymous caller cannot
// grow the table. Failed auth attempts are therefore not audited; that belongs to rate limiting.
app.UseBoardAudit();
var wikiPreview = args.Contains("--wiki-bundle-preview", StringComparer.Ordinal);
if (!wikiPreview) await Database.VerifyRuntimeAsync(app.Services.GetRequiredService<NpgsqlDataSource>());
if (builder.Configuration.GetValue("Board:WikiBundle:Enabled", true) || wikiPreview)
{
    var bundleDirectory = builder.Configuration["Board:WikiBundle:Directory"]
        ?? Path.Combine(AppContext.BaseDirectory, "wiki-bundle");
    if (File.Exists(Path.Combine(bundleDirectory, "manifest.json")))
    {
        var report = await WikiBundleImporter.ImportAsync(app.Services.GetRequiredService<NpgsqlDataSource>(),
            bundleDirectory, wikiPreview || builder.Configuration.GetValue("Board:WikiBundle:Preview", false),
            builder.Configuration.GetSection("Board:WikiBundle:Paths").Get<string[]>());
        if (wikiPreview) Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(report));
        else app.Logger.LogInformation("Wiki bundle import: {Report}", System.Text.Json.JsonSerializer.Serialize(report));
    }
    else throw new InvalidDataException("Wiki bundle manifest not found. Restore the repository bundle or explicitly set Board:WikiBundle:Enabled=false to retain only existing content.");
}
// The operator can inspect an existing database without opening a listener or recording import state.
if (wikiPreview) return;
app.MapControllers();
app.MapHub<BoardHub>("/hubs/board");
app.MapGet("/health/live", () => Results.Ok(new { status = "alive" }));
app.MapGet("/health/ready", async (NpgsqlDataSource db, CancellationToken ct) =>
{
    try
    {
        await using var command = db.CreateCommand("SELECT 1");
        await command.ExecuteScalarAsync(ct);
        return Results.Ok(new { status = "ready" });
    }
    catch { return Results.StatusCode(503); }
});
app.MapFallback("/api/{**path}", () => Results.NotFound());
app.MapFallbackToFile("index.html");
app.Run();

// The container's HEALTHCHECK re-runs this assembly, so the probe has to discover the listening port
// the way Kestrel does. Hardcoding 8080 made the check lie the moment ASPNETCORE_URLS changed: it
// would report a healthy container while nothing was reachable. TLS is terminated at a proxy in every
// documented deployment, so an https listener needs the explicit override rather than a bypassed
// certificate check.
static string HealthProbeUrl()
{
    if (Environment.GetEnvironmentVariable("Board__HealthCheckUrl") is { Length: > 0 } configured)
        return configured;
    var first = (Environment.GetEnvironmentVariable("ASPNETCORE_URLS") ?? "http://+:8080")
        .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
        .FirstOrDefault() ?? "http://+:8080";
    var authority = first.TrimEnd('/');
    var colon = authority.LastIndexOf(':');
    var port = colon > 0 && int.TryParse(authority[(colon + 1)..], out var parsed) ? parsed : 8080;
    return $"http://127.0.0.1:{port}/health/ready";
}

// Only authenticated callers reach this limiter. Identity, not a supplied token or query
// value, owns the budget, so rotation and multiple sessions do not multiply its allowance.
static string CallerKey(HttpContext context) => context.Caller().AuditActor;

public partial class Program;

