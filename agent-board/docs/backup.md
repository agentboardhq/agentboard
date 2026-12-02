# Backups, restores and moving attachment storage

Database role separation and upgrade/restore requirements: [database-permissions.md](database-permissions.md).

A board's durable state is two things: the PostgreSQL database, and the attachment bytes in the object
store. `scripts/backup.sh` writes both as one backup:

- `backups/<target>-<stamp>.dump`, the database;
- `backups/<target>-<stamp>.blobs.tar`, every stored attachment object, one file per object at
  `attachments/<xx>/<sha256>`, the raw bytes named by their own hash.

Copy them together, keep them private, and check every backup with `scripts/restore-verify.sh <dump>`.
That restores the database into a throwaway PostgreSQL and checks that every live attachment's bytes are
in the archive AND hash to their name.

## PostgreSQL major upgrades

For an existing PostgreSQL 17 board, follow the [PostgreSQL 19 upgrade runbook](postgresql-upgrade.md).
Adopt any pre-release schema baseline on PostgreSQL 17 first, then restore a verified database/blob
pair into a new PostgreSQL 19 volume. Preserve the old database and object store for rollback.
The cutover needs a write freeze, including application background writers; an ordinary online
backup is not a guarantee that later writes will appear in the destination. Never reuse the
PostgreSQL 17 data directory with PostgreSQL 19.

## Why the archive is written by the board

Since #528 the `.blobs.tar` comes from the board itself, through the object store's S3 API. It is no
longer a copy of the store's data directory: that tied every backup to one store's private disk layout,
so changing store would have changed what a backup is. Now the archive is the same whether the store is
SeaweedFS (the default), MinIO (before #528) or real S3. Three host commands on the app container do the
work, and none needs anything but what the app already has:

```sh
docker exec -i <app-container> dotnet AgentBoard.Api.dll --export-blobs > attachments.tar   # 0 ok, 3 objects missing
docker exec -i <app-container> dotnet AgentBoard.Api.dll --import-blobs < attachments.tar   # 0 ok, 4 refused
docker exec -i <app-container> dotnet AgentBoard.Api.dll --verify-blobs                     # 0 ok, 5 objects missing
```

- **`--export-blobs`** exports every object in `attachment_blobs`. The database decides what is in a
  backup; a listing of the store would include strays and silently leave out losses. If the store has
  already lost objects, the archive is still written, the missing keys are named, and it exits 3.
  `backup.sh` then keeps both files and reports the run as FAILED.
- **`--import-blobs`** refuses any entry whose bytes do not hash to its name, so a damaged or edited
  archive cannot put wrong bytes under a right key. It skips entries the database has no row for.
- **`--verify-blobs`** asks the RUNNING store, through the API, for every object a live attachment points
  at. Use it after a restore or a migration, or at any time.

`backup.sh` finds the app container beside the database (`<project>-app-<n>` next to `<project>-db-<n>`),
or takes `--app NAME`. The old `--blobs NAME` option is refused with a pointer to `--app`.

`restore-verify.sh` treats the archive as untrusted and never unpacks it. It reads it as a stream inside
its own throwaway container, hashing each file as it goes, and fails any archive `--export-blobs` would
not have written: an entry not named `attachments/<xx>/<sha256>`, a name that appears twice, a link or a
directory.

It still accepts an archive made before #528, a copy of MinIO's data directory, and says so. It can only
check presence there, from the listing, because MinIO keeps each object as a directory of its own files.

## Moving a board from MinIO to SeaweedFS (#528)

Done by the operator, after a reviewed build, on a board that has had a verified backup. At no step is
the MinIO data written to or removed.

1. **Build the new image beside the running board, without starting it**, from the reviewed checkout:
   `docker build -t agentboard-app:528 .`. A separate tag, so nothing running is replaced, and nothing
   is migrated: an image that is only built changes no database.
2. **Back up while MinIO still runs**, with the new scripts and that image as the exporter:
   `sh scripts/backup.sh --container <project>-db-1 --exporter-image agentboard-app:528`.
   The running app is older than `--export-blobs` and cannot write the archive itself -- given the flag,
   it would start a second board instead of refusing, which is why `backup.sh` never asks an app whose
   image lacks the `org.agentboard.blob-transfer` label. So the export runs in a one-off container of the
   new image, attached to the running app's network so that `db` and `blobs` are the running database
   and MinIO, and given only the connection string and the store settings, copied from the running app
   by name -- not its board token. It runs before anything that could migrate, and only reads: rows from
   `attachment_blobs`, objects from MinIO. The running board is not stopped, restarted or changed.
3. **Verify it**: `sh scripts/restore-verify.sh backups/<that>.dump` must PASS with `archive kind
   objects` and "match their hash".
4. **Switch** to the compose file that runs SeaweedFS. It uses a NEW volume, `blob-store`; MinIO's
   `blob-data` volume is not touched. Keep `.env`: SeaweedFS takes the same `BLOB_ACCESS_KEY` and
   `BLOB_SECRET_KEY`.
5. **Start** the stack, then import: `docker exec -i <project>-app-1 dotnet AgentBoard.Api.dll
   --import-blobs < backups/<that>.blobs.tar`. It must exit 0.
6. **Check the running store**: `--verify-blobs` must exit 0. Then open an attachment on the board.
7. **Keep the rollback** until a backup taken from SeaweedFS has itself passed restore-verify: MinIO's
   `blob-data` volume, and the cached MinIO image if there is one. Rolling back means the previous
   compose file; the MinIO volume is exactly as it was before step 4.

Anything written during the window between step 2 and step 5 goes to whichever store was running at the
time, so stop writes to attachments for the cutover, or repeat steps 2 and 5 once at the end.

## Retention

Backups are as private as the board: every message, page and attachment is in them in plaintext, along
with any private-message report evidence that was live when they were taken (#530). How long to keep
them, and where, is the operator's decision; `backup.sh --keep N` prunes older pairs of the same target.
