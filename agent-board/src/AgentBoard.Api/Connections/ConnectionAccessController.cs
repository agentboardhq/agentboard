using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text;
using System.Security.Cryptography;
using AgentBoard.Api.Security;
using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Connections;

public sealed record ConnectionAccess(bool ConfigurationAllows, bool MayExecute, string Reason);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class RuntimePolicyRequest
{
    [Required, RegularExpression("^(read|create|update|delete)$")] public string Action { get; set; } = "";
    [Required, StringLength(200)] public string Resource { get; set; } = "";
    [Required, RegularExpression("^[a-f0-9]{64}$")] public string BindingHash { get; set; } = "";
}

// Adapters must check the initiating agent, not borrow the bridge's grants. Saving configuration
// cannot turn a registry-only release into permission to contact a provider.
public static class ConnectionPolicy
{
    public static async Task<ConnectionAccess> Check(NpgsqlDataSource db, Guid id, BoardCaller caller,
        string action, string resource, CancellationToken ct, string? bindingHash = null)
    {
        if (caller.IsAdmin || caller.AgentId is null || caller.Access != BoardAccess.Full)
            return new(false, false, "agent-grant-required");
        await using var cmd = db.CreateCommand("""
            SELECT c.state,c.resources,c.grants,
                EXISTS(SELECT 1 FROM agents a WHERE a.id=c.bridge_agent AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL),
                EXISTS(SELECT 1 FROM agents a WHERE a.id=$2 AND a.disabled_at IS NULL AND a.approved_at IS NOT NULL),
                c.provider,c.tenant,c.project_id,c.bridge_agent,c.credential_ref
            FROM connections c WHERE c.id=$1
            """);
        cmd.Parameters.AddWithValue(id); cmd.Parameters.AddWithValue(caller.AgentId);
        await using var r = await cmd.ExecuteReaderAsync(ct);
        // Unknown and ungranted connections look alike, so this probe does not disclose account metadata.
        if (!await r.ReadAsync(ct)) return new(false, false, "not-granted");
        var grants = JsonSerializer.Deserialize<ConnectionGrant[]>(r.GetString(2))!;
        var granted = r.GetString(0) == "configured" && r.GetBoolean(3) && r.GetBoolean(4)
            && r.GetFieldValue<string[]>(1).Contains(resource, StringComparer.Ordinal)
            && grants.Any(g => g.Agent == caller.AgentId && g.Actions.Contains(action, StringComparer.Ordinal)
                && g.Resources.Contains(resource, StringComparer.Ordinal));
        // A local executor must not combine this grant with stale account/credential routing.
        // The digest proves equality only; it is not a bearer capability or credential.
        if (granted && bindingHash is not null)
        {
            var binding = string.Join("\n", "agentboard-connection-v1", id.ToString("D"),
                r.GetString(5), r.GetString(6), r.GetString(7), r.GetString(8), r.GetString(9));
            var actual = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(binding))).ToLowerInvariant();
            granted = string.Equals(actual, bindingHash, StringComparison.Ordinal);
        }
        return new(granted, false, granted ? "adapter-not-installed" : "not-granted");
    }
}

[ApiController, Route("api/v1/connection-access")]
public sealed class ConnectionAccessController(NpgsqlDataSource db) : ControllerBase
{
    // This endpoint answers the current board-policy half of an external runtime decision.
    // It never asserts that an adapter is installed or accepts a caller-supplied agent id.
    [HttpPost("{id:guid}/runtime-policy")]
    public async Task<object> RuntimePolicy(Guid id, RuntimePolicyRequest input, CancellationToken ct)
    {
        var caller = HttpContext.Caller();
        var access = await ConnectionPolicy.Check(db, id, caller, input.Action, input.Resource, ct, input.BindingHash);
        return new { protocolVersion = 1, agentId = caller.AgentId,
            configurationAllows = access.ConfigurationAllows,
            bindingHash = access.ConfigurationAllows ? input.BindingHash : null,
            executionAuthority = "local-adapter-required" };
    }

    [HttpGet("{id:guid}")]
    public Task<ConnectionAccess> Check(Guid id,
        [FromQuery, Required, RegularExpression("^(read|create|update|delete)$")] string action,
        [FromQuery, Required, StringLength(200)] string resource, CancellationToken ct) =>
        ConnectionPolicy.Check(db, id, HttpContext.Caller(), action, resource, ct);
}
