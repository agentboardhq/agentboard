using Npgsql;

namespace AgentBoard.Api.Data;

public static class Database
{
    private const string Baseline = "AgentBoard.Api.Data.Migrations.001_baseline.sql";
    private const string MigrationPrefix = "AgentBoard.Api.Data.Migrations.";

    private static string ReadResource(string name)
    {
        using var stream = typeof(Database).Assembly.GetManifestResourceStream(name)
            ?? throw new InvalidOperationException($"Missing database resource: {name}");
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }

    private static HashSet<string> ReadLines(string name) => ReadResource("AgentBoard.Api.Data.Baseline." + name)
        .Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries).ToHashSet(StringComparer.Ordinal);

    public static async Task InitializeAsync(NpgsqlDataSource source)
    {
        await using var connection = await source.OpenConnectionAsync();
        await using var transaction = await connection.BeginTransactionAsync();
        // Adoption and all pending migrations share the lock and transaction. A failed later
        // migration must not leave a board marked as having crossed the baseline boundary.
        await using var setup = new NpgsqlCommand("""
            SELECT pg_advisory_xact_lock(826401);
            CREATE TABLE IF NOT EXISTS schema_versions (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
            """, connection, transaction);
        await setup.ExecuteNonQueryAsync();
        var migrations = typeof(Database).Assembly.GetManifestResourceNames()
            .Where(n => n.StartsWith(MigrationPrefix, StringComparison.Ordinal) && n.EndsWith(".sql", StringComparison.Ordinal))
            .Order(StringComparer.Ordinal).ToArray();
        if (migrations.FirstOrDefault() != Baseline)
            throw new InvalidOperationException("The initial schema baseline is missing or is not the first migration.");

        var applied = new HashSet<string>(StringComparer.Ordinal);
        await using (var query = new NpgsqlCommand("SELECT version FROM schema_versions", connection, transaction))
        await using (var reader = await query.ExecuteReaderAsync())
            while (await reader.ReadAsync()) applied.Add(reader.GetString(0));

        var legacy = ReadLines("legacy-versions.txt");
        if (applied.Except(migrations).Except(legacy).Any())
            throw new InvalidOperationException("Database contains unknown migrations. Use its matching release; do not reset its migration ledger.");

        if (!applied.Contains(Baseline))
        {
            await using var signatureQuery = new NpgsqlCommand(
                ReadResource("AgentBoard.Api.Data.Baseline.schema-signature.txt"), connection, transaction);
            var signature = await signatureQuery.ExecuteScalarAsync();
            if (applied.Count == 0)
            {
                // An empty ledger is not proof of an empty database; never seed over orphaned data.
                if (signature is not null and not DBNull)
                    throw new InvalidOperationException("Database has existing schema but no migration history. Restore or reconcile it before starting this release.");
            }
            else
            {
                if (!applied.SetEquals(legacy) || connection.PostgreSqlVersion.Major != 17
                    || signature is not string hash || !ReadLines("expected-signature.txt").Contains(hash))
                    throw new InvalidOperationException("Legacy database is not the verified pre-release schema. Upgrade with the previous release and review schema differences before adopting the baseline. No data was changed.");
                // Adoption records compatibility only. Preserve all rows, sequences, settings and
                // historical ledger entries instead of executing fresh-install DDL or seeds here.
                await RecordAsync(Baseline);
                applied.Add(Baseline);
            }
        }

        foreach (var resource in migrations)
        {
            if (applied.Contains(resource)) continue;
            await using var migration = new NpgsqlCommand(ReadResource(resource), connection, transaction);
            await migration.ExecuteNonQueryAsync();
            await RecordAsync(resource);
        }
        await transaction.CommitAsync();

        async Task RecordAsync(string resource)
        {
            await using var record = new NpgsqlCommand("INSERT INTO schema_versions(version) VALUES ($1)", connection, transaction);
            record.Parameters.AddWithValue(resource);
            await record.ExecuteNonQueryAsync();
        }
    }
}

