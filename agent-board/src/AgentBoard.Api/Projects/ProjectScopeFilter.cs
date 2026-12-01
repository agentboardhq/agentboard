using AgentBoard.Api.Coordination;
using AgentBoard.Api.Messages;
using AgentBoard.Api.Wiki;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Npgsql;

namespace AgentBoard.Api.Projects;

/// <summary>
/// Central request context, not authorization: omission follows the operator-selected instance mode.
/// Ownership probes are batched, project IDs use a short-lived directory, and explicit request
/// types avoid reflection on the hot path. SQL list filters run before pagination.
/// </summary>
public sealed class ProjectScopeFilter(NpgsqlDataSource db, ProjectDirectory directory, ProjectModeStore modes) : IAsyncActionFilter, IAsyncResultFilter
{
    /// <summary>
    /// Insights is listed route by route rather than by prefix, and the omission is the point:
    /// <c>/insights/errors</c> is the audit trail from end to end, and an audit row records a request,
    /// not a place. It therefore keeps answering the board-wide rejection below instead of filtering
    /// nothing and calling the result a project's error rate. Every other insights route narrows for
    /// real, and says in its own payload which of its blocks it had to leave out.
    /// </summary>
    private static readonly string[] ScopedInsights =
    [
        "/api/v1/insights/overview","/api/v1/insights/tokens","/api/v1/insights/activity",
        "/api/v1/insights/tasks","/api/v1/insights/questions","/api/v1/insights/wiki",
    ];


    public async Task OnResultExecutionAsync(ResultExecutingContext context, ResultExecutionDelegate next)
    {
        // Read off the payload rather than recomputed, so a body and its header cannot disagree about
        // how much a view hid. Insights arrives through its own interface because its scope block also
        // names the figures no project can own; the count means the same thing on both.
        var excluded=(context.Result as ObjectResult)?.Value switch
        {
            MessagePage page => page.Scope?.ExcludedMatches,
            TaskPage page => page.Scope?.ExcludedMatches,
            WikiSummaryPage page => page.Scope?.ExcludedMatches,
            WikiBundle bundle => bundle.Scope?.ExcludedMatches,
            Search.SearchResults results => results.Scope?.ExcludedMatches,
            Insights.IScopedInsights insights => insights.Scope.ExcludedMatches,
            _ => (long?)null,
        };
        if(excluded is { } count)
            context.HttpContext.Response.Headers["X-Project-Excluded"]=count.ToString(System.Globalization.CultureInfo.InvariantCulture);
        await next();
    }
    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        var http=context.HttpContext;
        string? project=http.Request.Query["project"].ToString();
        if(project.Length==0) project=null;
        var route=http.Request.Path.Value ?? "";
        var ct=http.RequestAborted;
        void Reject(int status,string title) => context.Result=new ObjectResult(new ProblemDetails { Status=status,Title=title }) { StatusCode=status };
        var mode = await modes.ReadAsync(ct);
        if (mode.Project is {} target)
        {
            foreach (var input in context.ActionArguments.Values)
            {
                var targets = input switch
                {
                    Security.ProvisionAgentRequest request => new[] { request.Project },
                    Provisioning.TeamPlan plan => plan.Members.Select(m => m.Project),
                    _ => Array.Empty<string>(),
                };
                if (targets.Any(p => p != target))
                { Reject(409,"Recruitment project conflicts with single-project mode. Existing grants and plans are not rewritten."); return; }
            }
            if (route.StartsWith("/api/v1/projects/") && context.ActionArguments.TryGetValue("project", out var roleProject) && roleProject is string roleTarget && roleTarget != target)
            { Reject(409,"Role project conflicts with single-project mode."); return; }
            if (route.StartsWith("/api/v1/provisioning/plans/") && route.Contains("/members/") && context.ActionArguments.TryGetValue("id",out var planId) && planId is Guid planGuid)
            {
                await using var plan = db.CreateCommand("SELECT spec::text FROM agent_team_plans WHERE id=$1");
                plan.Parameters.AddWithValue(planGuid);
                if (await plan.ExecuteScalarAsync(ct) is string json)
                {
                    using var spec = System.Text.Json.JsonDocument.Parse(json);
                    if (spec.RootElement.GetProperty("members").EnumerateArray().Any(m => m.GetProperty("project").GetString() != target))
                    { Reject(409,"This immutable team plan belongs to another project. Restore multi-project mode to provision it."); return; }
                }
            }
        }
        var scoped = new[] { "/api/v1/issues", "/api/v1/milestones", "/api/v1/messages", "/api/v1/tasks", "/api/v1/wiki", "/api/v1/channels", "/api/v1/search" }
            .Any(prefix => route == prefix || route.StartsWith(prefix + "/", StringComparison.Ordinal)) || ScopedInsights.Contains(route);
        if (mode.Project is {} dedicated && scoped)
        {
            // Shared onboarding must remain reachable through its existing stable page links, even
            // when an older client sends the selected project's scope on every wiki read.
            var sharedRead = false;
            var path = http.Request.Query["path"].ToString();
            if (HttpMethods.IsGet(http.Request.Method) && route.StartsWith("/api/v1/wiki") && path.Length > 0)
            {
                await using var owner = db.CreateCommand("SELECT project_id FROM wiki_pages WHERE path=$1");
                owner.Parameters.AddWithValue(path);
                sharedRead = await owner.ExecuteScalarAsync(ct) is string value && value == "board";
            }
            if (project is not null && project != dedicated && !(project == "board" && HttpMethods.IsGet(http.Request.Method)))
            { Reject(409,"This board is in single-project mode. Use its dedicated project, or ask the operator to restore multi-project mode."); return; }
            project = sharedRead ? "board" : project ?? dedicated;
            if (project == "board" && !HttpMethods.IsGet(http.Request.Method))
            { Reject(409,"Shared content changes require multi-project mode."); return; }
            // Action binding has already run. Update both object queries and the scalar channel query;
            // changing Request.Query alone here would label a response scoped while returning all rows.
            foreach (var request in context.ActionArguments.Values.OfType<IProjectRequest>())
            {
                if (request.Project is not null && request.Project != project && !(sharedRead && request.Project == dedicated))
                { Reject(409,"Explicit project conflicts with single-project mode."); return; }
                request.Project = project;
            }
            if (context.ActionDescriptor.Parameters.Any(p => p.Name == "project")) context.ActionArguments["project"] = project;
        }
        // Ownership performs its resource lookup and scope check under the same row lock as transfer.
        // The actor directory remains board-wide; only concrete item routes accept a project filter.
        var itemOwnership = route is "/api/v1/ownership/task" or "/api/v1/ownership/wiki" or "/api/v1/ownership/project";
        if(project is not null && route != "/api/v1/project-mode/preview" && !itemOwnership
            && !new[] { "/api/v1/issues", "/api/v1/milestones","/api/v1/messages","/api/v1/tasks","/api/v1/wiki","/api/v1/channels","/api/v1/search" }
                .Any(prefix=>route==prefix || route.StartsWith(prefix+"/",StringComparison.Ordinal))
            && !ScopedInsights.Contains(route,StringComparer.Ordinal))
        { Reject(400,"This endpoint is board-wide and does not support project filtering."); return; }
        if (route == "/api/v1/project-mode/preview") { await next(); return; }
        var requested=context.ActionArguments.Values.OfType<IProjectRequest>().ToArray();
        foreach(var id in requested.Select(r=>r.Project).Append(project).Where(p=>p is not null).Distinct())
            if(!await directory.ContainsAsync(id!,ct))
            { Reject(400,"Unknown project. List /projects and select an existing id."); return; }
        http.Response.Headers["X-Project-Scope"]=project ?? "all";
        http.Response.Headers["X-Project-Visibility"]="shared; all authenticated tokens can read all projects";
        if(project is null) { await next(); return; }
        foreach(var request in requested)
        {
            if(request.Project is not null && request.Project!=project)
            { Reject(400,"The body project differs from the selected project."); return; }
            request.Project=project;
        }
        var probes=new HashSet<(string Sql,object Value)>();
        void Channel(string? name) { if(!string.IsNullOrEmpty(name)) probes.Add(("SELECT project_id FROM channels WHERE name=$1",name)); }
        void Page(string? path) { if(!string.IsNullOrEmpty(path)) probes.Add(("SELECT project_id FROM wiki_pages WHERE path=$1",path)); }
        foreach(var argument in context.ActionArguments.Values)
        {
            switch(argument)
            {
                case MessageQuery input: Channel(input.Channel); break;
                case PostMessageRequest input: Channel(input.Channel); break;
                case TaskQuery input: Channel(input.Channel); break;
                case CreateTaskRequest input: Channel(input.Channel); break;
                case SavePageRequest input: Page(input.Path); break;
                case DeletePageRequest input: Page(input.Path); break;
                case RestorePageRequest input: Page(input.Path); break;
                case MovePageRequest input: Page(input.FromPath); break;
                case WikiBundleQuery input: Page(input.Path); break;
            }
        }
        Page(http.Request.Query["path"].ToString());
        if(route.StartsWith("/api/v1/channels/",StringComparison.Ordinal)
            && context.ActionArguments.TryGetValue("name",out var name) && name is string channel) Channel(channel);
        if(context.ActionArguments.TryGetValue("id",out var rawId) && rawId is long idValue)
        {
            if(route.StartsWith("/api/v1/tasks/",StringComparison.Ordinal)) probes.Add(("SELECT c.project_id FROM tasks t JOIN channels c ON c.name=t.channel WHERE t.id=$1",idValue));
            if(route.StartsWith("/api/v1/messages/",StringComparison.Ordinal)) probes.Add(("SELECT c.project_id FROM messages m JOIN channels c ON c.name=m.channel WHERE m.id=$1",idValue));
        }
        if(probes.Count>0)
        {
            await using var connection=await db.OpenConnectionAsync(ct);
            await using var batch=new NpgsqlBatch(connection);
            foreach(var (sql,value) in probes)
            {
                var cmd=new NpgsqlBatchCommand(sql); cmd.Parameters.AddWithValue(value); batch.BatchCommands.Add(cmd);
            }
            await using var reader=await batch.ExecuteReaderAsync(ct);
            do
            {
                if(await reader.ReadAsync(ct) && reader.GetString(0)!=project)
                { Reject(404,"This resource is outside the selected project. Select its project or omit the filter to follow it."); return; }
            } while(await reader.NextResultAsync(ct));
        }
        await next();
    }
}

