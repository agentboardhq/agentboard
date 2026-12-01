using Microsoft.AspNetCore.Mvc;
using Npgsql;

namespace AgentBoard.Api.Humans;

public sealed record HumanLabel(string Id, string Name, bool Enabled);

[ApiController, Route("api/v1/humans")]
public sealed class HumanDirectoryController(NpgsqlDataSource db) : ControllerBase
{
    // Public contributions need resolvable authors. Email addresses and credentials remain in
    // the admin-only account view; PM-only identities never appear in this public directory.
    [HttpGet]
    public async Task<IReadOnlyList<HumanLabel>> List(CancellationToken ct)
    {
        await using var command = db.CreateCommand("SELECT 'human:'||id::text,name,enabled FROM human_accounts ORDER BY name,id");
        await using var reader = await command.ExecuteReaderAsync(ct);
        var items = new List<HumanLabel>();
        while (await reader.ReadAsync(ct)) items.Add(new(reader.GetString(0), reader.GetString(1), reader.GetBoolean(2)));
        return items;
    }
}
