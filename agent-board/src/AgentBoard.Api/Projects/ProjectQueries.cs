using Npgsql;

namespace AgentBoard.Api.Projects;

/// <summary>
/// Page and excluded count in one round trip. The count uses the identical non-project filters
/// and cursor window, but no page limit. It counts matches, not hypothetical pages. READ COMMITTED
/// means a concurrent write may fall between these two statements, as with insights batches.
/// </summary>
public static class ProjectQueries
{
    public static NpgsqlBatch Batch(NpgsqlConnection connection, NpgsqlCommand page, string? project,
        int projectParameter, int? limitParameter)
    {
        static NpgsqlBatchCommand Copy(string sql, NpgsqlCommand source)
        {
            var command=new NpgsqlBatchCommand(sql);
            foreach(NpgsqlParameter parameter in source.Parameters)
                command.Parameters.Add((NpgsqlParameter)((ICloneable)parameter).Clone());
            return command;
        }
        var batch=new NpgsqlBatch(connection);
        batch.BatchCommands.Add(Copy(page.CommandText,page));
        if(project is null) batch.BatchCommands.Add(new("SELECT 0::bigint"));
        else
        {
            var parameter="$"+projectParameter;
            var excluded=page.CommandText.Replace(parameter+"::text IS NULL OR",parameter+"::text IS NOT NULL AND")
                .Replace("project_id="+parameter,"project_id<>"+parameter);
            if(limitParameter is { } limit)
                excluded=excluded.Replace("LIMIT $"+limit,"LIMIT CASE WHEN $"+limit+"::int > 0 THEN NULL ELSE 0 END");
            batch.BatchCommands.Add(Copy("SELECT count(*) FROM ("+excluded+") excluded_matches",page));
        }
        return batch;
    }
    public static async Task<long> ExcludedAsync(NpgsqlDataReader reader, CancellationToken ct)
        => await reader.NextResultAsync(ct) && await reader.ReadAsync(ct) ? reader.GetInt64(0) : 0;
}
