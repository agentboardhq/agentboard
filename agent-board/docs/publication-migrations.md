# Database baseline and future migrations

Fresh PostgreSQL 19 installations execute `001_baseline.sql`, which creates the current schema and minimal system defaults in one transaction. The baseline contains no installation-specific projects, agents, tasks, messages, credentials or wiki prose. The local operator identity is a system principal, not a login credential; setup generates credentials separately. The reviewed Markdown bundle supplies starter wiki pages after schema initialization.

The API validates an already migrated schema using an unprivileged runtime role.
Provision that role and run the matching one-shot migrator with owner credentials
before API startup; see [database permissions](database-permissions.md).

## Preserve an existing pre-release board

The supported transition is a PostgreSQL 17 database with the complete 57-entry pre-release migration ledger through `056_wiki_starter_selection.sql`, including `019a_projects_repair.sql`. The explicit `--migrate` process checks both the exact ledger and a structural schema signature. Reviewed signatures cover the direct-migration, existing pre-release and dump/restore representations of equivalent CHECK constraints. Owners, data values and carriage-return formatting are not part of the signature.

If both checks pass, the migration process records the baseline as applied **without executing its SQL**. All existing projects, accounts, credentials, messages, tasks, wiki revisions, settings, sequence values and historical migration records remain intact. It then applies any later numbered migrations. Adoption and pending migrations share one advisory lock and transaction: a failure rolls everything back.

An incomplete ledger, unknown migrations, an unrecognized schema or existing schema with no history causes migration to stop. Do not delete or fabricate ledger rows to bypass this check. Use the previous matching release to complete an old upgrade, then investigate structural differences and rehearse again. The legacy-adoption guard remains restricted to PostgreSQL 17; this is not a restriction on fresh PostgreSQL 19 boards or restored boards that already record the baseline.

Before the first transition, back up the database and attachments and rehearse against an isolated restore. Deployment remains a separate operator action. This source change does not migrate a running container automatically. Once adopted, do not run an older application against the database; restore the matching pre-transition backup if rollback is required.

## Move an adopted board to PostgreSQL 19

Complete and verify the legacy transition **on PostgreSQL 17 before changing database major**.
Then use the [PostgreSQL upgrade runbook](postgresql-upgrade.md) to freeze writes and restore a
paired logical database/blob backup into a new PostgreSQL 19 volume. Already-adopted boards can
begin with that backup/restore procedure. Do not copy the physical data directory.

The structural signature uses PostgreSQL catalog deparsers whose text can differ between majors.
Removing the major-version guard or accepting a newly observed hash is not a compatibility test.
Direct adoption of an unadopted legacy database on PostgreSQL 19 remains refused. A dump that
already contains the baseline follows the ordinary pending-migration path after restore; it does
not need another legacy-adoption exception.

## After release

Freeze `001_baseline.sql`. `002_project_teams.sql` adds explicit organizational team associations; new projects start with none, and no existing roles or permissions are inferred. Before adding a schema change, inspect `src/AgentBoard.Api/Data/Migrations/` and reserve the next unused three-digit prefix after the highest committed migration. Never rename or edit an applied migration. Each migration must work on both fresh-baseline and adopted databases, preserve existing data deliberately and be tested on populated fixtures.

`schema_versions` is an application ledger, not a release number: fresh and adopted databases legitimately have different row counts. Keep the old records on adopted installations for audit. Do not reset them to make counts match.

The original development repository retains its historical migrations. Historical migration numbers mentioned elsewhere in documentation describe that earlier implementation; those SQL files are not prerequisites for a fresh installation of this release.

## Verification

Run `python tests/schema-baseline.py` from `agent-board/` with .NET 10 and Docker available. It creates a disposable loopback-only PostgreSQL 17 container and removes it afterward. It checks fresh defaults, idempotence, populated legacy preservation, refusal of partial/unknown/drifted schemas, transactional rollback and a subsequent numbered migration. No live connection is accepted. Retain this PostgreSQL 17 fixture when the runtime moves to 19: it verifies the deliberately supported legacy transition.

PostgreSQL 19 acceptance also requires fresh initialization/idempotence, later-migration rollback, refusal of unadopted legacy histories without changes, and a populated PostgreSQL 17 adoption followed by logical restore and startup on 19. The [upgrade runbook](postgresql-upgrade.md) describes the operator path; a copied test with only its image tag changed does not prove that two-engine transition.

The structural signature query and supported legacy ledger are embedded under `Data/Baseline/`. They are compatibility metadata, not another migration chain. Changing an accepted signature requires a reviewed schema comparison and preservation tests; never add a checksum merely to silence an upgrade failure.
