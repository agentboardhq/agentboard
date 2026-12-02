using AgentBoard.Api.Data;
using Npgsql;

var connection = Environment.GetEnvironmentVariable("BASELINE_TEST_CONNECTION")
    ?? throw new InvalidOperationException("Supply an isolated test connection.");
if (!(new NpgsqlConnectionStringBuilder(connection).Database?.StartsWith("baseline_", StringComparison.Ordinal) ?? false))
    throw new InvalidOperationException("Refusing a database outside the baseline_ test namespace.");
await using var source = NpgsqlDataSource.Create(connection);
await Database.InitializeAsync(source, "baseline_runtime");
