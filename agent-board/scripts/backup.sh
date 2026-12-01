#!/bin/sh
# A backup of a running AgentBoard: the database, and the attachment bytes that are not in it.
#
# Usage: sh scripts/backup.sh [--keep N] [--project NAME | --container NAME] [--app NAME]
#                              [--exporter-image IMAGE]
#
# WHY THIS IS TWO FILES. Until attachments, the dump WAS the board: every message, page and task lived
# in PostgreSQL, so one file was the whole durable state and this script could honestly say so. An
# attachment's bytes live in the object store instead, and a dump taken alone now restores a board whose
# rows all survive and whose images are all gone -- which looks like a successful backup right up until
# somebody opens a page. So each run writes a matching pair:
#
#   backups/<target>-<stamp>.dump        the database
#   backups/<target>-<stamp>.blobs.tar   every stored attachment object, one file per object
#
# The .blobs.tar is written by the board itself (`--export-blobs`, #528) through the object store's S3
# API: `attachments/<xx>/<sha256>`, the raw bytes, named by their own hash. It used to be a copy of the
# store's data directory, which tied every backup to one store's private disk layout -- MinIO's -- so
# changing store would have changed what a backup is. This archive reads the same from MinIO, SeaweedFS
# or real S3, restores into any of them with `--import-blobs`, and can be checked byte for byte.
#
# They share a stamp because they are one backup. Copy them together; a .dump moved without its .tar is
# a backup with holes in it and nothing downstream can tell.
#
# WHY THIS TAKES A TARGET. It used to run `docker compose exec` with no project, which resolves to
# compose.yaml and therefore to the `agent-board` project -- the source checkout's deployment. A board
# restored from a transfer package runs under a different project name, so the script reached for a
# deployment that was not running and failed at the one moment somebody actually wanted a backup. It
# failed loudly rather than writing a wrong file, which is the only reassuring thing about it.
#
#   sh scripts/backup.sh                                   # this checkout's compose project
#   sh scripts/backup.sh --project agentboard-desktop      # a restored/renamed deployment
#   sh scripts/backup.sh --container agentboard-desktop-db-1
#
# `--container` bypasses Compose entirely and is the one that always works: it needs no compose file,
# no project labels and no service name, so it survives a deployment whose compose file has been lost.
#
# `--exporter-image IMAGE` is for a board whose running app predates `--export-blobs` -- the backup taken
# BEFORE moving such a board to SeaweedFS (docs/backup.md). The export then runs in a one-off container of
# IMAGE, a #528-or-later build, attached to the running app's network and given only the database and
# object-store settings the export reads. See the comment at the export below.
set -eu
cd "$(dirname "$0")/.."

keep=""
project=""
container=""
app=""
exporter=""
while [ $# -gt 0 ]; do
    case "$1" in
        --exporter-image)
            [ $# -ge 2 ] || { echo "backup: --exporter-image needs an image name" >&2; exit 2; }
            exporter="$2"
            shift 2
            ;;
        --app)
            [ $# -ge 2 ] || { echo "backup: --app needs a container name" >&2; exit 2; }
            app="$2"
            shift 2
            ;;
        --blobs)
            # Refused rather than quietly ignored: a script or runbook still passing it expects the store's
            # directory to be copied, and silently doing something else would be the surprise.
            echo "backup: --blobs is gone (#528). Attachment bytes are exported by the board itself; name its" >&2
            echo "backup: app container with --app NAME instead, or let it be found beside the database." >&2
            exit 2
            ;;
        --keep)
            [ $# -ge 2 ] || { echo "backup: --keep needs a number" >&2; exit 2; }
            keep="$2"
            shift 2
            ;;
        --project)
            [ $# -ge 2 ] || { echo "backup: --project needs a compose project name" >&2; exit 2; }
            project="$2"
            shift 2
            ;;
        --container)
            [ $# -ge 2 ] || { echo "backup: --container needs a container name" >&2; exit 2; }
            container="$2"
            shift 2
            ;;
        *) echo "backup: unknown argument '$1'" >&2; exit 2 ;;
    esac
done
if [ -n "$keep" ]; then
    case "$keep" in
        ''|*[!0-9]*) echo "backup: --keep must be a whole number" >&2; exit 2 ;;
    esac
    [ "$keep" -ge 1 ] || { echo "backup: --keep must be at least 1" >&2; exit 2; }
fi
[ -z "$project" ] || [ -z "$container" ] || {
    echo "backup: pass --project or --container, not both; they name the same thing two ways" >&2; exit 2; }

# One place decides how to reach the database, so the readiness probe below and the dump itself can
# never disagree about which deployment they are talking to.
if [ -n "$container" ]; then
    label="$container"
    run() { docker exec -i "$container" "$@"; }
elif [ -n "$project" ]; then
    label="$project"
    run() { docker compose -p "$project" exec -T db "$@"; }
else
    label=""
    run() { docker compose exec -T db "$@"; }
fi

# The board's app container exports the bytes, and is found the same way; the guess is only ever a guess
# that is then CHECKED. Compose names containers `<project>-<service>-<n>`, so a db container named
# ...-db-1 sits beside an app container named ...-app-1 -- but a deployment is free to name them anything,
# which is why nothing here proceeds on the strength of the pattern alone. `--app` is the escape hatch,
# and the consequence of coming up empty is decided further down against what the database actually
# holds rather than assumed here.
if [ -z "$app" ]; then
    if [ -n "$container" ]; then
        guess="$(echo "$container" | sed 's/-db-\([0-9]*\)$/-app-\1/')"
        [ "$guess" = "$container" ] || app="$guess"
    elif [ -n "$project" ]; then
        app="$(docker compose -p "$project" ps -q app 2>/dev/null | head -n 1)"
    else
        app="$(docker compose ps -q app 2>/dev/null | head -n 1)"
    fi
fi
if [ -n "$app" ] && ! docker inspect "$app" >/dev/null 2>&1; then
    app=""
fi

# CAN THIS APP EXPORT? Asked of the image's label, never by trying. An app from before #528 has no
# --export-blobs: it takes the flag for an ordinary argument and starts a second board inside the running
# container -- whose log lines would then be written into the archive -- instead of refusing. So an app
# without the label is never asked; with --exporter-image the question is put to that image instead, and
# an exporter that cannot export is refused before anything is written.
label_of() { docker "$@" -f '{{index .Config.Labels "org.agentboard.blob-transfer"}}' 2>/dev/null | tr -d '\r' || true; }
cannot_export=""
if [ -n "$exporter" ]; then
    [ -n "$app" ] || { echo "backup: --exporter-image needs the running app container, to reach its database and store; name it with --app" >&2; exit 2; }
    [ "$(label_of image inspect "$exporter")" = "1" ] || {
        echo "backup: $exporter does not have --export-blobs; build it from a #528-or-later checkout" >&2; exit 2; }
elif [ -n "$app" ] && [ "$(label_of inspect "$app")" != "1" ]; then
    cannot_export="$app"
    app=""
fi

# Probed BEFORE the dump starts, so an unreachable database is one clear sentence rather than a
# truncated .partial and a size-check failure that reads like corruption.
if ! run pg_isready -U agentboard -d agentboard >/dev/null 2>&1; then
    echo "backup: cannot reach a database at that target." >&2
    echo "backup: running AgentBoard database containers:" >&2
    docker ps --filter name=db --format '  --container {{.Names}}   ({{.Status}})' >&2 || true
    exit 1
fi

[ -d backups ] || mkdir backups
# Tightened on EVERY run, not only when this script creates the directory. A backups/ that already
# existed kept whatever mode it was made with -- 755 in this checkout -- so the dumps were world
# readable while the line below claimed they were not. umask only governs files this script creates;
# it does nothing about the directory they sit in.
#
# On Windows this is close to a no-op: Git Bash synthesises a mode over NTFS ACLs, so the directory
# still reads 755 afterwards. It is not theatre -- the board deploys on Linux, where it is the real
# control -- but a Windows operator must not read the 700 here as a promise about their own disk.
chmod 700 backups
# The dump contains every message and wiki revision in plaintext; keep it owner-only.
umask 077

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
# The target goes in the filename. Two deployments backed up into one directory is not hypothetical --
# it is what happens the first time somebody restores a copy to test a migration -- and a directory of
# dumps that cannot say which board each came from is worse than having one of them.
if [ -n "$label" ]; then
    target="backups/$label-$stamp.dump"
else
    target="backups/agentboard-$stamp.dump"
fi
partial="$target.partial"

# Write to .partial and rename only after pg_dump succeeds, so an interrupted or
# failed dump can never be mistaken for a usable backup.
trap 'rm -f "$partial"' EXIT
run pg_dump -U agentboard -d agentboard -Fc > "$partial"

size="$(wc -c < "$partial" | tr -d ' ')"
if [ "$size" -lt 4096 ]; then
    echo "backup: FAILED, dump is only $size bytes (expected far more); not keeping it" >&2
    exit 1
fi

mv "$partial" "$target"
trap - EXIT

echo "backup: wrote $target ($size bytes)"

# THE BYTES, SECOND, AND THE ORDER IS THE WHOLE ARGUMENT.
#
# An upload writes the object before it writes the row -- see AttachmentsController.Upload, which cannot
# name a file in a response until the bytes are stored. Dumping the database FIRST and copying the store
# SECOND therefore makes the only possible race harmless: a file uploaded while this script runs either
# missed the dump entirely, in which case its bytes arrive as an object no row mentions, or it made the
# dump, in which case its bytes were written before the dump and are certainly here now. An orphaned
# object costs disk. A row whose bytes are missing costs the thing the backup existed to protect, and
# copying the store first is exactly how you would produce one. (The export lists objects from the
# database it reads at the moment it runs, which is at least everything this dump holds.)
# Unknown is not zero: otherwise a failed query plus an unavailable store announces a
# complete backup whose attachment requirements were never established. Keep the dump
# for recovery, but do not prune older backups or report success after this failure.
if ! count="$(run psql -U agentboard -d agentboard -Atqc \
        'SELECT count(*) FROM attachments WHERE deleted_at IS NULL' 2>/dev/null)"; then
    echo "backup: FAILED - cannot determine attachment requirements; $target is database-only, completeness unverified." >&2
    exit 1
fi
live_attachments="$(printf '%s' "$count" | tr -d '\r')"
case "$live_attachments" in
    ''|*[!0-9]*)
        echo "backup: FAILED - invalid attachment count; $target is database-only, completeness unverified." >&2
        exit 1
        ;;
esac

incomplete=""
if [ -n "$app" ]; then
    blobtarget="${target%.dump}.blobs.tar"
    blobpartial="$blobtarget.partial"
    trap 'rm -f "$blobpartial"' EXIT
    # The board reads its own store through the S3 API it already uses, with the credentials it already
    # has: nothing here needs the store's image, its disk layout or a second set of keys. Exit 3 means
    # the store had already lost objects the database names. The archive is still kept -- everything
    # else in it is real, and refusing to back up a damaged store would leave it with no backup at all --
    # but this run is reported as a failure, and restore-verify will name the missing keys.
    status=0
    if [ -n "$exporter" ]; then
        # The exporter container joins the running app's network namespace, so `db` and the store's host
        # name resolve exactly as they do for the app, and it is given ONLY the settings the export reads:
        # the connection string and Board__Blobs__*. Not the board's API token, which an export never needs.
        # The values pass through this script's environment (`-e NAME`, value taken from here), never on a
        # command line, where every process listing on the host could read them, and never through a file.
        # The export only SELECTs from attachment_blobs and GETs objects: it runs before the app would
        # migrate anything, so an older database is read as it is and left exactly so.
        appenv="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$app" | tr -d '\r')"
        forward=""
        oldifs="$IFS"; IFS='
'; set -f
        for line in $appenv; do
            name="${line%%=*}"
            case "$name" in *[!A-Za-z0-9_]*|'') continue ;; esac
            case "$name" in
                ConnectionStrings__Board|Board__Blobs__*) export "$line"; forward="$forward -e $name" ;;
            esac
        done
        IFS="$oldifs"; set +f
        # shellcheck disable=SC2086
        docker run --rm -i --network "container:$app" $forward "$exporter" --export-blobs > "$blobpartial" || status=$?
    else
        docker exec -i "$app" dotnet AgentBoard.Api.dll --export-blobs > "$blobpartial" || status=$?
    fi
    if [ "$status" != "0" ] && [ "$status" != "3" ]; then
        echo "backup: FAILED, exporting attachment objects from $app exited $status; not keeping the archive" >&2
        exit 1
    fi
    blobsize="$(wc -c < "$blobpartial" | tr -d ' ')"
    if [ "$blobsize" -lt 512 ]; then
        echo "backup: FAILED, the attachment archive is only $blobsize bytes; not keeping it" >&2
        exit 1
    fi
    mv "$blobpartial" "$blobtarget"
    trap - EXIT
    echo "backup: wrote $blobtarget ($blobsize bytes, $live_attachments live attachment(s) in the database)"
    [ "$status" = "0" ] || incomplete="yes"
elif [ "$live_attachments" -gt 0 ]; then
    # Refused rather than warned. A partial backup that announces itself in a line nobody reads is worse
    # than no backup, because it is the one that gets relied on: the dump is present, it restores, every
    # row is there, and the damage only surfaces months later when an image does not load. The .dump
    # already written is left in place -- it is real, and deleting somebody's only copy of the database
    # to make a point about attachments would be its own disaster -- but this run is a failure.
    echo "backup: FAILED - this board has $live_attachments live attachment(s) and their bytes were not captured." >&2
    if [ -n "$cannot_export" ]; then
        echo "backup: $cannot_export predates --export-blobs (#528). Export with a newer build instead, which only" >&2
        echo "backup: reads this board: --exporter-image IMAGE (see docs/backup.md)." >&2
    else
        echo "backup: the board's app container could not be found to export them. Name it with --app NAME:" >&2
        docker ps --filter name=app --format '  --app {{.Names}}   ({{.Status}})' >&2 || true
    fi
    echo "backup: $target holds the database and is fine. It is NOT a complete backup of this board." >&2
    exit 1
else
    # No store and nothing in it to lose. Said out loud, because "no attachments" and "attachments not
    # captured" produce the same directory listing and only one of them is safe.
    if [ -n "$cannot_export" ]; then
        echo "backup: $cannot_export cannot export attachments (it predates #528), and the database has no live attachments; the dump is complete."
    else
        echo "backup: no app container found, and the database has no live attachments; the dump is complete."
    fi
fi
if [ -n "$incomplete" ]; then
    echo "backup: FAILED - the object store is missing attachment objects the database names (listed above)." >&2
    echo "backup: both files are kept and are the best copy there is, but this is NOT a complete backup." >&2
    exit 1
fi

if [ -n "$keep" ]; then
    # Newest first, drop the first N, delete the rest. Pruning is scoped to dumps of the SAME target,
    # so keeping three of one deployment cannot delete the only copy of another that happens to share
    # this directory. These names are generated above and contain no whitespace, so parsing ls output
    # is safe here.
    # shellcheck disable=SC2012
    if [ -n "$label" ]; then pattern="backups/$label-*.dump"; else pattern="backups/agentboard-2*.dump"; fi
    # shellcheck disable=SC2086
    ls -1t $pattern 2>/dev/null | tail -n "+$((keep + 1))" | while IFS= read -r old; do
        # The pair is pruned together. A .blobs.tar left behind by its dump is bytes nothing can
        # interpret, and a .dump left behind by its tar is the half-backup this whole change exists
        # to prevent -- so whichever way round, the leftover would be misleading rather than useful.
        rm -f "$old" "${old%.dump}.blobs.tar"
        echo "backup: pruned $old (and its object store copy, if any)"
    done
fi

echo "backup: verify it with: sh scripts/restore-verify.sh $target"
echo "backup: the .dump and its .blobs.tar are ONE backup. Copy them together, off this host, and keep"
echo "backup: them private: between them they hold every message, page and attachment in plaintext."
