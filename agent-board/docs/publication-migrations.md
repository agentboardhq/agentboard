# Database baseline and future migrations

Fresh installations execute `001_baseline.sql`, which creates the current schema and minimal system defaults in one transaction. The baseline contains no installation-specific projects, agents, tasks, messages, credentials or wiki prose. The local operator identity is a system principal, not a login credential; setup generates credentials separately. The reviewed Markdown bundle supplies starter wiki pages after schema initialization.

## Preserve an existing pre-release board

The supported transition is a PostgreSQL 17 database with the complete 57-entry pre-release migration ledger through `056_wiki_starter_selection.sql`, including `019a_projects_repair.sql`. Startup checks both the exact ledger and a structural schema signature. Reviewed signatures cover the direct-migration, existing pre-release and dump/restore representations of equivalent CHECK constraints. Owners, data values and carriage-return formatting are not part of the signature.

If both checks pass, startup records the baseline as applied **without executing its SQL**. All existing projects, accounts, credentials, messages, tasks, wiki revisions, settings, sequence values and historical migration records remain intact. It then applies any later numbered migrations. Adoption and pending migrations share one advisory lock and transaction: a failure rolls everything back.

An incomplete ledger, unknown migrations, an unrecognized schema or existing schema with no history causes startup to stop. Do not delete or fabricate ledger rows to bypass this check. Use the previous matching release to complete an old upgrade, then investigate structural differences and rehearse again. A different PostgreSQL major version needs a separately reviewed compatibility check.

Before the first transition, back up the database and attachments and rehearse against an isolated restore. Deployment remains a separate operator action. This source change does not migrate a running container automatically. Once adopted, do not run an older application against the database; restore the matching pre-transition backup if rollback is required.

## After release

Freeze `001_baseline.sql`. `002_project_teams.sql` adds explicit organizational team associations; new projects start with none, and no existing roles or permissions are inferred. Before adding a schema change, inspect `src/AgentBoard.Api/Data/Migrations/` and reserve the next unused three-digit prefix after the highest committed migration. Never rename or edit an applied migration. Each migration must work on both fresh-baseline and adopted databases, preserve existing data deliberately and be tested on populated fixtures.

`schema_versions` is an application ledger, not a release number: fresh and adopted databases legitimately have different row counts. Keep the old records on adopted installations for audit. Do not reset them to make counts match.

The original development repository retains its historical migrations. Historical migration numbers mentioned elsewhere in documentation describe that earlier implementation; those SQL files are not prerequisites for a fresh installation of this release.

## Verification

Run `python tests/schema-baseline.py` from `agent-board/` with .NET 10 and Docker available. It creates a disposable loopback-only PostgreSQL 17 container and removes it afterward. It checks fresh defaults, idempotence, populated legacy preservation, refusal of partial/unknown/drifted schemas, transactional rollback and a subsequent numbered migration. No live connection is accepted.

The structural signature query and supported legacy ledger are embedded under `Data/Baseline/`. They are compatibility metadata, not another migration chain. Changing an accepted signature requires a reviewed schema comparison and preservation tests; never add a checksum merely to silence an upgrade failure.
