#!/bin/sh
# Prove a dump actually restores. An untested backup is a hypothesis, not a backup.
#
# This NEVER touches the live `db` service or its volume: it starts its own
# throwaway patched PostgreSQL 19 container on a random name with no published
# port and its own volume, restores into that, asks it a few questions, and
# destroys both on the way out (including when something fails).
#
# Usage: sh scripts/restore-verify.sh backups/agentboard-<stamp>.dump
set -eu
cd "$(dirname "$0")/.."

dump="${1:-}"
if [ -z "$dump" ]; then
    echo "usage: sh scripts/restore-verify.sh <path-to-dump>" >&2
    exit 2
fi
if [ ! -r "$dump" ]; then
    echo "restore-verify: cannot read '$dump'" >&2
    exit 2
fi

suffix="$(openssl rand -hex 4)"
name="agentboard-restore-verify-$suffix"
volume="$name-data"
image="$name:local"

cleanup() {
    docker rm -f "$name" >/dev/null 2>&1 || true
    docker volume rm "$volume" >/dev/null 2>&1 || true
    docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# A verification from another checkout must not replace the retained candidate tag.
docker build -t "$image" deployment/postgres
docker volume create "$volume" >/dev/null
# No -p: nothing outside Docker can reach this instance. The password only
# matters for host connections, which do not exist here.
docker run -d --network none --name "$name" \
    --security-opt no-new-privileges:true --cap-drop ALL \
    --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETGID --cap-add SETUID \
    --memory "${BOARD_DB_MEMORY_LIMIT:-1024m}" --pids-limit "${BOARD_DB_PIDS_LIMIT:-256}" \
    -v "$volume:/var/lib/postgresql" \
    -e POSTGRES_DB=agentboard \
    -e POSTGRES_USER=agentboard \
    -e "POSTGRES_PASSWORD=$(openssl rand -hex 16)" \
    "$image" >/dev/null
echo "restore-verify: started scratch instance $name"

ready=0
i=0
while [ "$i" -lt 60 ]; do
    if docker exec "$name" pg_isready -h 127.0.0.1 -U agentboard -d agentboard >/dev/null 2>&1; then
        ready=1
        break
    fi
    i=$((i + 1))
    sleep 1
done
if [ "$ready" -ne 1 ]; then
    echo "restore-verify: FAIL - scratch database never became ready" >&2
    docker logs "$name" 2>&1 | tail -n 20 >&2
    exit 1
fi

# Scratch verification owns its restored objects. Deployment grants are rebuilt by
# the explicit migration command, not copied from potentially stale dump ACLs.
echo "restore-verify: restoring $dump"
if ! docker exec -i "$name" pg_restore -U agentboard -d agentboard --no-owner --no-acl --exit-on-error < "$dump"; then
    echo "restore-verify: FAIL - pg_restore reported errors" >&2
    exit 1
fi

query() {
    docker exec "$name" psql -U agentboard -d agentboard -Atq -c "$1"
}

# Every table that has existed since before attachments. A dump that silently lost a
# table added later would have passed the old check, because the old check did not know to ask.
echo "restore-verify: row counts"
for table in agents audit_events board_covenant channels consumers digest_schedules projects \
             task_dependencies task_events tasks team_members teams users wiki_pages \
             wiki_revisions wiki_tags messages; do
    if ! count="$(query "SELECT count(*) FROM $table")"; then
        echo "restore-verify: FAIL - table '$table' is not queryable in the restored database" >&2
        exit 1
    fi
    printf '  %-18s %s\n' "$table" "$count"
done

# Row counts prove the rows arrived. They do not prove the rows still MEAN anything: a restore that
# dropped a constraint, or reloaded tables in an order that quietly broke a reference, counts exactly
# the same. So ask the questions a corrupted restore would answer differently -- each of these is an
# invariant the running board relies on, and each must be zero.
echo "restore-verify: referential integrity"
orphans=0
check_none() {
    found="$(query "$2")"
    printf '  %-42s %s\n' "$1" "${found:-0}"
    [ "${found:-0}" = "0" ] || orphans=1
}
check_none "agents with an owner that does not exist" \
    "SELECT count(*) FROM agents a LEFT JOIN users u ON u.id=a.owner WHERE u.id IS NULL"
check_none "channels in a project that does not exist" \
    "SELECT count(*) FROM channels c LEFT JOIN projects p ON p.id=c.project_id WHERE p.id IS NULL"
check_none "wiki pages in a project that does not exist" \
    "SELECT count(*) FROM wiki_pages w LEFT JOIN projects p ON p.id=w.project_id WHERE p.id IS NULL"
check_none "tasks in a channel that does not exist" \
    "SELECT count(*) FROM tasks t LEFT JOIN channels c ON c.name=t.channel WHERE c.name IS NULL"
check_none "messages in a channel that does not exist" \
    "SELECT count(*) FROM messages m LEFT JOIN channels c ON c.name=m.channel WHERE c.name IS NULL"
check_none "revisions whose page is gone" \
    "SELECT count(*) FROM wiki_revisions r LEFT JOIN wiki_pages w ON w.path=r.path WHERE w.path IS NULL"
check_none "team members naming a missing team or agent" \
    "SELECT count(*) FROM team_members tm LEFT JOIN teams t ON t.id=tm.team_id LEFT JOIN agents a ON a.id=tm.agent_id WHERE t.id IS NULL OR a.id IS NULL"
if [ "$orphans" -ne 0 ]; then
    echo "restore-verify: FAIL - the data restored but its references did not survive" >&2
    exit 1
fi

# The covenant is the one piece of text on this board that no token can change, and that promise is
# kept by a DATABASE TRIGGER rather than by application code. A dump carrying the row but not the
# trigger restores a board that looks identical and has quietly lost the guarantee -- exactly the kind
# of failure a backup test exists to catch, because nothing at runtime would ever report it.
echo "restore-verify: covenant protection"
guard="$(query "SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgrelid='board_covenant'::regclass")"
printf '  %-42s %s\n' "immutability triggers on board_covenant" "${guard:-0}"
if [ "${guard:-0}" = "0" ]; then
    echo "restore-verify: FAIL - board_covenant restored without the trigger that makes it immutable" >&2
    exit 1
fi
if query "UPDATE board_covenant SET text='tampered'" >/dev/null 2>&1; then
    echo "restore-verify: FAIL - the restored covenant accepted an UPDATE" >&2
    exit 1
fi
echo "  a restored covenant still refuses to be rewritten"

# THE BYTES. Everything above this point asks the database about itself, and an attachment is the one
# thing on this board the database cannot answer for: the row can restore perfectly while the file it
# names is not in the backup at all. Nothing at runtime reports that -- the board serves a 500 the first
# time somebody opens the image, months later -- so it is checked here or it is not checked.
#
# WHAT THIS PROVES. For an archive written by the board's --export-blobs (#528) -- one file per object,
# `attachments/<xx>/<sha256>` -- it proves every live attachment's bytes are PRESENT and INTACT: each file
# is hashed and must equal its own name, the name the board would ask the store for. That is the check a
# restore needs, and it needs no store, no credentials and no network, so it works on a backup somebody
# found on a disk.
#
# An OLDER archive, a copy of MinIO's data directory, can only be checked for presence: MinIO keeps an
# object as a directory of its own metadata and parts, so the bytes are not readable from the tar without
# MinIO. Those are still accepted, and the output says which check was made, so a PASS never claims more
# than it earned.
echo "restore-verify: attachment bytes"
blobtar="${dump%.dump}.blobs.tar"
if [ "$(query "SELECT count(*) FROM pg_class WHERE relname='attachments' AND relkind='r'")" = "0" ]; then
    echo "  this dump predates attachments; there are no bytes outside the database"
elif [ "$(query "SELECT count(*) FROM attachments WHERE deleted_at IS NULL")" = "0" ]; then
    echo "  no live attachments in this dump"
else
    live="$(query "SELECT count(*) FROM attachments WHERE deleted_at IS NULL")"
    if [ ! -r "$blobtar" ]; then
        echo "restore-verify: FAIL - $live live attachment(s), and no object store archive beside this dump." >&2
        echo "restore-verify: expected $blobtar -- it is half of this backup and was not copied with it." >&2
        exit 1
    fi
    # The keys come from the restored rows, never from the archive's own listing: a listing can only say
    # what is there, and the question is what is missing.
    #
    # THE ARCHIVE IS UNTRUSTED INPUT, and it is never unpacked. This script is run on a backup somebody
    # found, handed over or downloaded, and an extracted tar decides for itself what lands where: `..` and
    # absolute names, a symlink followed by a file written through it, a hard link to a file outside, two
    # entries under one name where the second silently wins. So the archive is only ever READ, as a stream,
    # inside the scratch container this script already owns -- the tar there is always GNU tar, whatever
    # the host has, and nothing it does reaches the host's disk. Each regular file's bytes go straight into
    # sha256sum (`--to-command`) and nothing is written anywhere.
    #
    # That reader only reports regular files: a link or a directory is skipped without a word. So before
    # hashing, the LISTING is held to exactly what --export-blobs writes -- every entry named
    # attachments/<xx>/<sha256>, each name once -- and after hashing, every listed entry must have come back
    # as a regular file. Anything else fails the backup rather than being checked around: an archive the
    # board did not write is not one this script can vouch for.
    listing="$(mktemp)"
    docker exec -i "$name" tar -tf - < "$blobtar" > "$listing" 2>/dev/null || {
        echo "restore-verify: FAIL - $blobtar is not readable as a tar archive" >&2
        rm -f "$listing"; exit 1; }
    tr -d '\r' < "$listing" > "$listing.clean" && mv "$listing.clean" "$listing"
    if grep -q 'xl\.meta' "$listing"; then kind="minio-directory"; else kind="objects"; fi
    query "SELECT DISTINCT substring(encode(sha256,'hex') from 1 for 2) || '/' || encode(sha256,'hex')
           FROM attachments WHERE deleted_at IS NULL" | tr -d '\r' > "$listing.keys"
    if [ "$kind" = "objects" ]; then
        unexpected="$(grep -cvxE 'attachments/[0-9a-f]{2}/[0-9a-f]{64}' "$listing" || true)"
        repeated="$(sort "$listing" | uniq -d | wc -l | tr -d ' ')"
        if [ "${unexpected:-0}" != "0" ] || [ "$repeated" != "0" ]; then
            echo "restore-verify: FAIL - $blobtar is not an archive --export-blobs wrote:" >&2
            [ "${unexpected:-0}" = "0" ] || { echo "  $unexpected entry/entries not named attachments/<xx>/<sha256>, e.g.:" >&2
                grep -vxE 'attachments/[0-9a-f]{2}/[0-9a-f]{64}' "$listing" | head -n 5 | sed 's/^/    /' >&2; }
            [ "$repeated" = "0" ] || echo "  $repeated name(s) appear more than once; a restore would keep whichever came last" >&2
            rm -f "$listing" "$listing.keys"; exit 1
        fi
    fi
    while IFS= read -r key; do
        [ -n "$key" ] || continue
        if [ "$kind" = "objects" ]; then grep -qx "attachments/$key" "$listing" || echo "$key"
        else grep -q "/attachments/$key/" "$listing" || echo "$key"; fi
    done < "$listing.keys" > "$listing.missing"
    missing="$(wc -l < "$listing.missing" | tr -d ' ')"
    corrupt=0
    if [ "$kind" = "objects" ] && [ "$missing" = "0" ]; then
        # Integrity, not only presence: one streaming pass hashes every regular file, and each must equal
        # its own name. The helper is written into the container first so the archive can have stdin.
        printf '%s\n' 'printf "%s %s %s\n" "$TAR_FILETYPE" "$(sha256sum | cut -c1-64)" "$TAR_FILENAME"' |
            docker exec -i "$name" sh -c 'cat > /tmp/hash-entry.sh'
        if ! docker exec -i "$name" sh -c 'd="$(mktemp -d)" && cd "$d" && tar -xf - --to-command="sh /tmp/hash-entry.sh"' \
                < "$blobtar" | tr -d '\r' > "$listing.hashes"; then
            echo "restore-verify: FAIL - $blobtar could not be read through to the end" >&2
            rm -f "$listing" "$listing.keys" "$listing.missing" "$listing.hashes"; exit 1
        fi
        if [ "$(grep -c '^f ' "$listing.hashes" || true)" != "$(wc -l < "$listing" | tr -d ' ')" ]; then
            echo "restore-verify: FAIL - $blobtar has entries that are not regular files (links or directories)" >&2
            rm -f "$listing" "$listing.keys" "$listing.missing" "$listing.hashes"; exit 1
        fi
        while IFS= read -r key; do
            [ -n "$key" ] || continue
            grep -qx "f ${key#*/} attachments/$key" "$listing.hashes" || echo "$key"
        done < "$listing.keys" > "$listing.corrupt"
        corrupt="$(wc -l < "$listing.corrupt" | tr -d ' ')"
        rm -f "$listing.hashes"
    fi
    printf '  %-42s %s\n' "archive kind" "$kind"
    printf '  %-42s %s\n' "live attachments in the database" "$live"
    printf '  %-42s %s\n' "objects missing from $blobtar" "$missing"
    [ "$kind" = "objects" ] && printf '  %-42s %s\n' "objects whose bytes do not match their hash" "$corrupt"
    if [ "$missing" != "0" ]; then
        echo "restore-verify: FAIL - these attachments restored as rows with no bytes behind them:" >&2
        sed 's/^/  /' "$listing.missing" >&2
        rm -f "$listing" "$listing.keys" "$listing.missing" "$listing.corrupt"
        exit 1
    fi
    if [ "$corrupt" != "0" ]; then
        echo "restore-verify: FAIL - these attachments are in the archive but their bytes are damaged:" >&2
        sed 's/^/  /' "$listing.corrupt" >&2
        rm -f "$listing" "$listing.keys" "$listing.missing" "$listing.corrupt"
        exit 1
    fi
    rm -f "$listing" "$listing.keys" "$listing.missing" "$listing.corrupt"
    if [ "$kind" = "objects" ]; then
        echo "  every live attachment's bytes are present in the archive and match their hash"
    else
        echo "  every live attachment is present in this MinIO directory archive (presence only; bytes not checked)"
    fi
fi

echo "restore-verify: schema_versions"
versions="$(query "SELECT version || '  ' || applied_at FROM schema_versions ORDER BY version")"
if [ -z "$versions" ]; then
    echo "restore-verify: FAIL - schema_versions is empty, so this dump has no applied migrations" >&2
    exit 1
fi
echo "$versions" | sed 's/^/  /'

echo "restore-verify: PASS - $dump restored cleanly into a fresh patched PostgreSQL 19 instance"
