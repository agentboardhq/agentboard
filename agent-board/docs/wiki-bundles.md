# Reviewed public wiki synchronization

Recipient setup is unchanged: the committed `wiki-bundle/` snapshot imports without the publisher's
board, MCP adapter or credentials. Existing incoming-copy/history behavior preserves recipient edits.
See [additional information](additional-information.md) for the optional reading index.

## Maintainer workflow

Use `scripts/wiki-sync.py` before making a release, not during recipient startup. Only a human or
an explicitly authorized release maintainer should select pages or approve publication. A page tag is
not approval. Keep the ledger, MCP configuration and review directory outside **every Git checkout**,
in a private directory with normal credential-file access restrictions. Never include them in a ZIP.
The tool enforces repository exclusion; it does not change OS permissions for you.

The MCP configuration has the standard `mcpServers.agentboard.command/args` shape. Use the installed
plugin's command and its private env-file argument. Inline `env` overrides are deliberately unsupported.
The configuration is pinned by hash; changing it requires a new source binding and renewed approvals.
The only board tool called is `read_wiki_page`, for the exact selected paths. Tasks, messages,
attachments, private audit pages and other wiki pages are never discovered or fetched automatically.

From `agent-board/`, replace these example private paths and IDs with your own:

```text
python scripts/wiki-sync.py init --ledger /private/release/wiki.json --mcp-config /private/agentboard/mcp.json --source-label my-private-source --page onboarding --page onboarding-identity
python scripts/wiki-sync.py prepare --ledger /private/release/wiki.json
```

Repeat `--page` for **every** bundle page intended for distribution. IDs come from the current manifest.
Initially each source path equals its public path; if necessary edit `sourcePath` in the private ledger
before preparing. Selection is explicit and local, not an inferred list of every page on the board.
The existing 17-page starter snapshot is not automatically approved against today's live revisions.

`prepare` checks current source versions/content, records source modification and check times, and
writes private JSON candidates and unified Markdown diffs alongside the ledger in `wiki.json.review/`.
Review these files locally: remove private addresses, identities, histories, credentials and board-local
references. Check links and instructions for a clean deployment. Only the five candidate fields
`id`, `path`, `title`, `tags`, `markdown` are public. Preserve `id` and `path`. Obvious local references
are rejected, but this is **not** a comprehensive secret scanner or an automatic publication decision.
If the source changes, prepare replaces that candidate and invalidates its previous approval.
If it has not changed, repeated prepare preserves your in-progress sanitization.

After reviewing the final candidate, calculate and explicitly approve its hash:

```text
python scripts/wiki-sync.py review-hash --ledger /private/release/wiki.json --page onboarding
python scripts/wiki-sync.py approve --ledger /private/release/wiki.json --page onboarding --reviewed-sha EXACT_REVIEWED_HASH
```

Do not automatically pipe hashes into approval. The hash binds the source snapshot **and** the reviewed
public content; approval checks the source again to catch edits during review. Repeat for every selected
page. An intentional exclusion must be recorded using `exclude --page ID --reason "Why not public"`.
An excluded page is neither fetched nor exported. Re-enable it by removing `excluded` in the private
ledger, then prepare/review again; an old approval cannot cover a changed source.

```text
python scripts/wiki-sync.py export --ledger /private/release/wiki.json --output /private/staging/new-wiki-bundle
```

Export rechecks the live source. It writes only approved public fields, increments the bundle version
when public contents change, and calculates checksums. Repeating an export from the same base produces
identical bytes; exporting against the installed result does not bump the version again. Private state
records approved source version/hash, approval time, last export time and exported bundle version.
Review the generated directory, replace the repository's bundle with those exact selected files, and
commit named paths. Do not leave excluded Markdown files in the bundle directory: packaging rejects
unlisted files. Export requires a **new directory** and never overwrites a recipient or live board.

## Release gates

Before deployment, run against the exact checkout you intend to deploy:

```text
python scripts/wiki-sync.py check --ledger /private/release/wiki.json
```

An unavailable board/adapter, stale page, missing approval, changed public bytes or extra metadata
fails the check. A release must stop until you review the change or explicitly exclude the page and
export a new bundle. This is a source freshness check, not deployment authorization or a database backup.
Run it immediately before the existing backup/deployment workflow; it cannot prevent later concurrent
edits to the source board.

`package-colleague.py --release-ledger /private/release/wiki.json ...` runs the same live check against
the **committed archive**, before opening an output ZIP. An updated working copy cannot disguise a stale
commit. Public artifacts never contain the ledger or private source identity. A deliberate offline
snapshot package instead requires `--offline-snapshot`; it is marked as not checked against the live
source and must not be presented as a freshly synchronized release. No freshness mode is implicit.

Use one maintainer process per ledger; do not concurrently edit/approve/export the same private state.
The CLI manages release files; the wiki UI records selection intent. Neither schedules a deployment.

## Selecting pages in the wiki

On a saved current page, open the **Starter wiki** book icon in the page toolbar. Administrators can toggle **Include in starter wiki** in its popup; a filled icon marks an included page. This is stored separately from page Markdown/tags; ordinary page authors cannot change it. Existing `agentboard-starter` import sources default to selected until explicitly deselected. Selection stays with the path: a move or deletion requires reviewing the selection again. It does not publish or approve content.

The document index has an **Included in starter wiki only** filter. It intersects selection with the current project and deleted-page view; choose **All projects** to inspect inclusion across the board. A selection read failure shows an error and retry control rather than claiming that no pages are included.

In the toolbar popup, use **Download board-wide export selection** to download the current selection. Keep that file private and refresh it immediately before release. Apply it to the existing private release ledger:

```powershell
python scripts/wiki-sync.py selection --ledger <private-ledger.json> --selection <starter-wiki-selection.json>
```

Then run the existing prepare, review-hash, approve, export and check workflow. Newly selected pages require explicit content review; unchecking a page excludes it on the next selection import/export, not from an already published repository. Deleted or moved selected sources cause the release check to fail rather than silently omitting them. The UI shows selection intent, not confirmation that the current revision has already been exported.
