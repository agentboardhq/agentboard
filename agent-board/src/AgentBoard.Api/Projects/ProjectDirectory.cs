using Npgsql;

namespace AgentBoard.Api.Projects;

/// <summary>Five-second snapshot, invalidated by project creation. Same pattern as AgentDirectory.</summary>
public sealed class ProjectDirectory(NpgsqlDataSource db)
{
    private sealed record Snapshot(HashSet<string> Ids, long Stamp);
    private volatile Snapshot? cache;
    private readonly SemaphoreSlim load = new(1,1);
    public void Invalidate() => cache = null;
    public async Task<bool> ContainsAsync(string id, CancellationToken ct)
    {
        if (cache is { } fresh && Environment.TickCount64-fresh.Stamp <= 5000) return fresh.Ids.Contains(id);
        await load.WaitAsync(ct);
        try
        {
            if (cache is { } current && Environment.TickCount64-current.Stamp <= 5000) return current.Ids.Contains(id);
            await using var cmd=db.CreateCommand("SELECT id FROM projects");
            var ids=new HashSet<string>(StringComparer.Ordinal);
            await using var reader=await cmd.ExecuteReaderAsync(ct);
            while(await reader.ReadAsync(ct)) ids.Add(reader.GetString(0));
            cache=new(ids,Environment.TickCount64);
            return ids.Contains(id);
        }
        finally { load.Release(); }
    }
}

public interface IProjectRequest { string? Project { get; set; } }
