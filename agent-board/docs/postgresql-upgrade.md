# PostgreSQL 17 to 19: a separate-volume restore

Fresh boards use PostgreSQL 19 and initialize an empty database. An existing board needs a
logical dump/restore into a new volume; changing the image against its PostgreSQL 17 data
directory is not an upgrade. This runbook is an operator procedure, not authorization to
restart a shared board. Rehearse on an isolated copy before scheduling the cutover.

The candidate builds `agentboard-postgres:19-trixie-security` from
`deployment/postgres/Dockerfile`. The recipe pins the official 19-Trixie image and applies
reviewed Debian security updates. Its scan and regression results belong to the exact built
artifact; a successful restore alone is not security acceptance.

The 6 December security refresh pins the three installed OpenSSL packages to
`3.5.10-1~deb13u1`, preserving the PostgreSQL 19 upstream image and server binary.
See the [refresh verification](releases/postgres-refresh-20261206.md) for the exact
image, same-database scan comparison, regression/restore evidence and residual
limitations. This source update is not an instruction to replace a live image.

## First identify the application schema

Read `schema_versions` on the source database. If it contains
`AgentBoard.Api.Data.Migrations.001_baseline.sql`, baseline adoption has already happened.
If it contains only the historical pre-release ledger, finish the previous release's complete
57-entry chain and [adopt the baseline](publication-migrations.md) **while still on PostgreSQL
17**. Rehearse that application upgrade and take a verified backup before applying it.

The legacy guard intentionally checks PostgreSQL 17 and a reviewed structural signature.
Do not delete ledger rows, add an unreviewed signature, or remove that guard to make a restored
legacy database start on 19. Fresh PostgreSQL 19 databases and restored databases that already
record the baseline follow different initialization paths and do not need that exception.

## Prepare a destination and a rollback

Preserve the source checkout/Compose configuration, private `.env`, exact app/database/blob
image IDs and locally retained rollback tags. Preserve the old `postgres-data` volume and its
object-store volume. Do not prune them or run `docker compose down -v`. Use a **different,
previously unused Compose project name** for the destination so it cannot reuse either source
volume or replace the source project's generated image tags.

The destination uses `postgres19-data:/var/lib/postgresql`, with the image's versioned PGDATA
under that directory. Do not override that mount with `postgres-data` or a PostgreSQL 17 host
directory. New project names also give the destination a separate `blob-store` volume, so
attachment imports cannot alter the rollback store.

The examples below use Bash, which preserves binary input/output. Do not send dumps or tar
archives through PowerShell text pipelines. Run from the **new** checkout's `agent-board/`.
Set these variables to the reviewed installation's actual paths and chosen names; private
environment files stay outside Git and chat:

```sh
old_project=your-existing-project
old_compose=/absolute/path/to/retained-old-checkout/agent-board/compose.yaml
old_env=/absolute/path/to/private-old.env
new_project=your-new-pg19-project
new_env=/absolute/path/to/private-destination.env
old() { docker compose -p "$old_project" --env-file "$old_env" -f "$old_compose" "$@"; }
new() { docker compose -p "$new_project" --env-file "$new_env" -f compose.yaml "$@"; }
```

Include any source-specific Compose override files in `old`, especially pinned rollback images,
networking and volume names. Keep the source configuration intact. Set destination
`BIND_IP=127.0.0.1` and an unused `BOARD_PORT` in its private env file. Preserve the source's
database role password and board/store configuration privately for this restore; rotation is
a separate operation. Check that the selected destination project and its volume names do not
already exist. For a rehearsal, follow [network preflight](testing.md) and add a reviewed
override with the checked subnet to `new`; never use a production network for the rehearsal.

Build without starting the destination, then verify an initial source backup:

```sh
new build db blobs app
sh scripts/backup.sh --container SOURCE_DB_CONTAINER --app SOURCE_APP_CONTAINER
sh scripts/restore-verify.sh backups/EXACT_BACKUP_NAME.dump
```

Use the actual source container names, and the exact backup filename printed by the helper.
Require a zero exit status and the matching `.blobs.tar`; a failed or partial backup is not a
cutover checkpoint. Ensure the source app image supports blob transfer (image label
`org.agentboard.blob-transfer=1`) before using the commands below. The baseline-capable source
release must also be retained under its verified image tag for rollback.

## Freeze writes and take the final pair

Stop agent workers and other writers, prevent users reconnecting, and stop the source app.
Stopping only browser traffic is insufficient: the app has background writers. Keep its database
and object store running for the backup. The one-off exporter below uses the preserved source
app configuration; `--export-blobs` exits before application startup and migrations. Do not
substitute an older image that does not support this command.

```sh
set -eu
old stop app
umask 077
mkdir -p backups
stamp=$(date -u +%Y%m%dT%H%M%SZ)
pair="backups/pg17-cutover-$stamp"
old exec -T db pg_dump -U agentboard -d agentboard -Fc > "$pair.dump.partial"
old run --rm -T --no-deps app --export-blobs > "$pair.blobs.tar.partial"
mv "$pair.dump.partial" "$pair.dump"
mv "$pair.blobs.tar.partial" "$pair.blobs.tar"
sh scripts/restore-verify.sh "$pair.dump"
```

This writes the same paired format as `backup.sh`, but with the app stopped throughout so no
background write can fall between the database snapshot and attachment export. On failure,
keep the source stopped while investigating; do not promote partial files or restore them.
Keep the final pair private and copy it off the host. On Windows, apply restrictive NTFS ACLs;
shell `umask` alone is not a Windows access-control guarantee.

## Restore and validate before admitting users

Start only the new empty database and object store. Do not start the app before the dump is
loaded: application initialization would create tables that conflict with the restored schema.

```sh
new up -d --no-build --wait db blobs
new exec -T db pg_restore -U agentboard -d agentboard --no-owner --no-acl --exit-on-error < "$pair.dump"
new run --rm -T --no-deps db-runtime-role
new run --rm -T --no-deps migrate
new run --rm -T --no-deps app --import-blobs < "$pair.blobs.tar"
new run --rm -T --no-deps app --verify-blobs
new up -d --no-build --wait app
```

Every command must succeed. Inspect the database container's mounts and verify that its volume
is the new project's `postgres19-data`, mounted at `/var/lib/postgresql`. Inspect startup logs
for migration errors. Sign in as an existing named human, read an original task and wiki page,
and download a known attachment to compare its SHA256 with the source. Check sequence-backed
writes and restart persistence in the rehearsal, as well as the full regression suite. Record
the tested commit, exact image IDs, database version and results; do not infer a full pass from
the smaller restore check.

Take and verify a new paired backup from the destination before lifting the write freeze.
Point clients at the accepted destination endpoint, then resume workers deliberately. The old
app remains stopped. Keep the old database and blob volumes, images, configuration and final
backup pair until the operator's rollback retention period has elapsed.

## Rollback is a choice of one history

Before users and workers resume, stop the destination app and restart the retained source app
with its matching PostgreSQL 17 database, blob store and exact previous configuration. Do not
run the old app against the new PostgreSQL 19 volume. Do not delete the destination during
diagnosis.

After destination writes begin, restarting the source loses those newer writes. There is no
automatic merge and this procedure does not promise a PostgreSQL 19-to-17 downgrade. Freeze
writes again, preserve a new destination backup pair, and agree on recovery or explicit data
reconciliation before rollback. Never let both boards accept writes as though they shared one
history.
