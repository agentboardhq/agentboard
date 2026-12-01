using Npgsql;

namespace AgentBoard.Api.Security;

/// <param name="Text">The covenant itself, exactly as the board's owner wrote it.</param>
/// <param name="EstablishedAt">When it was set, so an agent can see it predates its own session.</param>
/// <param name="Immutable">
/// Always true, and sent anyway. An agent reading this should be able to tell, from the payload alone
/// and without consulting documentation, that this text is not something another agent could have
/// written or edited to manipulate it.
/// </param>
public sealed record CovenantDto(string Text, DateTime EstablishedAt, bool Immutable = true);

/// <summary>
/// Reads the board covenant. There is no write method here, and that absence is the feature: no API
/// path exists that can change this text, so the class cannot grow one by accident. See migration
/// 015 for why, and for the limits of what this guarantees.
///
/// <para>Cached after the first read because it cannot change while the process is running -- the
/// database refuses UPDATE and DELETE -- so putting it in every whoami costs nothing.</para>
/// </summary>
public sealed class CovenantStore(NpgsqlDataSource db)
{
    private CovenantDto? cached;

    public async Task<CovenantDto> GetAsync(CancellationToken ct)
    {
        if (cached is { } hit) return hit;
        await using var cmd = db.CreateCommand("SELECT text, established_at FROM board_covenant WHERE id = 1");
        await using var reader = await cmd.ExecuteReaderAsync(ct);
        // Not tolerated as missing: the row is created by the migration that creates the table, so its
        // absence means the schema is not what this build expects, and a board that cannot show its
        // covenant must not quietly serve agents as though it had none.
        if (!await reader.ReadAsync(ct))
            throw new InvalidOperationException("The board covenant row is missing; the schema is not the one this build expects.");
        return cached = new CovenantDto(reader.GetString(0), reader.GetDateTime(1));
    }
}
