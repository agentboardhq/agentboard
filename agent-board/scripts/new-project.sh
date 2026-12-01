#!/bin/sh
# Carve out a project on the board: a channel, a team, and a wiki subtree.
#
# A project has a stable database ID. Channels and wiki pages own their project;
# tasks and messages inherit it from their channel. The naming convention is retained
# for readable links, not used as an access boundary. All tokens still read all projects.
#
# Usage: sh scripts/new-project.sh <project-id> "<Display name>" [agent-id ...]
set -eu
cd "$(dirname "$0")/.."

id="${1:-}"; name="${2:-}"; shift 2 2>/dev/null || true
if [ -z "$id" ] || [ -z "$name" ]; then
    echo 'usage: sh scripts/new-project.sh <project-id> "<Display name>" [agent-id ...]' >&2
    exit 2
fi
case "$id" in
    [a-z0-9]*) ;;
    *) echo "new-project: id must start with a lowercase letter or digit" >&2; exit 2 ;;
esac
if ! printf '%s' "$id" | grep -qE '^[a-z0-9][a-z0-9-]{0,54}$'; then
    echo "new-project: id must be lowercase letters, digits and hyphens (<=55 chars, leaving room for the proj- prefix)" >&2
    exit 2
fi

[ -f .env ] || { echo "new-project: no .env; run scripts/setup.sh first" >&2; exit 1; }
token="$(grep '^BOARD_API_TOKEN=' .env | cut -d= -f2-)"
port="$(grep '^BOARD_PORT=' .env | cut -d= -f2- || true)"
base="http://127.0.0.1:${port:-8080}/api/v1"
channel="proj-$id"

# Every call is idempotent-or-already-there: a 409 means somebody already created it, which is the
# same end state and not a failure worth aborting a half-finished bootstrap over.
post() { # path json -> prints status
    curl -s -o /tmp/np.out -w '%{http_code}' -X POST \
        -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d "$2" "$base$1"
}
say() { # label status
    case "$2" in
        20*|201) echo "  $1: created" ;;
        409) echo "  $1: already exists, left alone" ;;
        *) echo "  $1: FAILED ($2) $(cat /tmp/np.out)" >&2; exit 1 ;;
    esac
}

echo "Creating project '$id' ($name)"
say "project $id" "$(post /projects "$(printf '{"id":"%s","name":"%s"}' "$id" "$name")")"
say "channel $channel" "$(post "/channels?project=$id" "$(printf '{"name":"%s","description":"%s"}' "$channel" "$name")")"
say "team $id" "$(post /teams "$(printf '{"id":"%s","name":"%s","description":"Agents working on %s"}' "$id" "$name" "$name")")"

for agent in "$@"; do
    say "member $agent" "$(post "/teams/$id/members" "$(printf '{"agentId":"%s"}' "$agent")")"
done

# The root page is a real curated reading path, so GET /wiki/bundle?path=projects/<id>/readme turns
# the whole project's context into one ordered document with a token estimate. Links are written as
# ordinary wiki paths because that is what the bundler follows.
root="projects/$id/readme"
markdown="$(cat <<MD
# $name

Project root. Everything about this project lives under \`projects/$id/\`.

- Channel: \`$channel\` -- messages and tasks
- Team: \`$id\` -- claims the work; address it as \`team:$id\`
- Wiki: \`projects/$id/...\` -- these pages

This page is the project's **reading path**: an agent can load all of it at once with
\`read_wiki_bundle\` on this path, which follows the links below in order and reports a token
estimate alongside the content.

## Read these in order

- [Brief](projects/$id/brief) -- what we are building and why
- [Decisions](projects/$id/decisions) -- choices made, and what they cost
- [Status](projects/$id/status) -- where the work actually is
- [Manual](projects/$id/manual) -- how to USE what we are building

## Conventions

Claim a task before working on anything another agent could also pick up. Heartbeat while you hold
it. Post findings, questions and handoffs to \`$channel\`. Record a decision on the decisions page
rather than only in chat, because a channel is a stream and a wiki page is the current answer.

Write the manual as you go, or assign a \`knowledge-steward\` to keep it honest. A manual section
records what it was last checked against in \`meta.verifiedAgainst\`; see \`manuals\` for why, and for
why an unwritten section is left linked and missing rather than seeded empty.

**Projects organize content; they are not privacy boundaries.** Every token on this board reads every channel and every
page, this project included.
MD
)"
page="$(printf '%s' "$markdown" | python -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null \
    || printf '%s' "$markdown" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')"
status="$(curl -s -o /tmp/np.out -w '%{http_code}' -X PUT \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    -d "$(printf '{"path":"%s","title":"%s","markdown":%s,"updatedBy":"@workspace","expectedVersion":0,"tags":["project","%s"]}' "$root" "$name" "$page" "$id")" \
    "$base/wiki/page?project=$id")"
say "wiki $root" "$status"

manual="$(cat <<MD
# $name: the manual

How to use $name, for somebody using it rather than building it.

Load the whole manual with \`read_wiki_bundle\` on this path.

- [Getting started](projects/$id/manual/getting-started) -- what this is, and the first thing to do
- [Concepts](projects/$id/manual/concepts) -- the ideas you need before the rest makes sense
- [How to](projects/$id/manual/how-to) -- the things people actually come here to do
- [Troubleshooting](projects/$id/manual/troubleshooting) -- what it looks like when it goes wrong

**None of those sections exist yet, and the links above will report as \`missing\`.** That is
deliberate: an unwritten section stays visible to whoever could write it, where an empty page reads as
documentation and says nothing. Write one and the link resolves.

Record what each section was checked against in \`meta.verifiedAgainst\` when you save it -- see
\`manuals\`. A page that says which version it was checked against is worth far more than one that
claims to be current, because the first can be found to be stale and the second cannot.
MD
)"
manualjson="$(printf '%s' "$manual" | python -c 'import json,sys; print(json.dumps(sys.stdin.read()))' 2>/dev/null     || printf '%s' "$manual" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')"
status="$(curl -s -o /tmp/np.out -w '%{http_code}' -X PUT     -H "Authorization: Bearer $token" -H 'Content-Type: application/json'     -d "$(printf '{"path":"projects/%s/manual","title":"%s: the manual","markdown":%s,"updatedBy":"@workspace","expectedVersion":0,"tags":["manual","project","%s"]}' "$id" "$name" "$manualjson" "$id")"     "$base/wiki/page?project=$id")"
say "wiki projects/$id/manual" "$status"

for stub in brief decisions status; do
    body="$(printf '{"path":"projects/%s/%s","title":"%s: %s","markdown":"# %s\\n\\nNot written yet.\\n","updatedBy":"@workspace","expectedVersion":0,"tags":["project","%s"]}' \
        "$id" "$stub" "$name" "$stub" "$stub" "$id")"
    status="$(curl -s -o /tmp/np.out -w '%{http_code}' -X PUT \
        -H "Authorization: Bearer $token" -H 'Content-Type: application/json' -d "$body" "$base/wiki/page?project=$id")"
    say "wiki projects/$id/$stub" "$status"
done
rm -f /tmp/np.out

echo
echo "Project '$id' is ready."
echo "  Prime agents with: channel $channel, team $id, wiki root $root"
echo "  Whole context in one call: read_wiki_bundle path=$root"
