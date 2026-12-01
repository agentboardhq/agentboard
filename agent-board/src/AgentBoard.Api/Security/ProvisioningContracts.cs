using System.ComponentModel.DataAnnotations;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentBoard.Api.Security;

// Reject unsupported grants instead of silently accepting a promise the board cannot enforce.
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class ProvisioningPolicy
{
    public bool MayCreateAgents { get; set; }
    [Required, MaxLength(32)] public string[] Projects { get; set; } = [];
    [Required, MaxLength(32)] public string[] Teams { get; set; } = [];
    [Required, MaxLength(32)] public string[] Roles { get; set; } = [];
    [Required, MaxLength(2)] public string[] Modes { get; set; } = ["invite"];
    [Range(1,100)] public int MaxAgents { get; set; } = 3;
    [Range(1,1440)] public int MaxInviteMinutes { get; set; } = 60;
    public DateTimeOffset? ExpiresAt { get; set; }
}
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed class PolicyChange
{
    [Range(0,int.MaxValue)] public int ExpectedVersion { get; set; }
    [Required] public ProvisioningPolicy Policy { get; set; } = new();
}
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public class ProvisionAgentRequest
{
    public Guid RequestId { get; set; }
    [Required, RegularExpression("^[a-z0-9][a-z0-9-]{0,79}$")] public string AgentId { get; set; } = "";
    [Required, StringLength(240)] public string Purpose { get; set; } = "";
    [Required, StringLength(64)] public string Project { get; set; } = "";
    [Required, StringLength(80)] public string Team { get; set; } = "";
    [Required, StringLength(32)] public string Role { get; set; } = "";
    [Required, RegularExpression("^(invite|direct)$")] public string Mode { get; set; } = "invite";
    [Range(1,1440)] public int ExpiresInMinutes { get; set; } = 60;
}
public sealed class ProvisioningDenied(int status, string message) : Exception(message)
{
    public int Status { get; } = status;
}
public static class ProvisioningJson
{
    public static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);
    public static string Write<T>(T value) => JsonSerializer.Serialize(value, Options);
    public static T Read<T>(string value) => JsonSerializer.Deserialize<T>(value, Options)!;
}
