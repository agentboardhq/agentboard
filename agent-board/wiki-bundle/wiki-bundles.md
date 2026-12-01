# Repository wiki bundle updates

The reviewed `agent-board/wiki-bundle/manifest.json` selects Markdown files for startup import. A bundle has a stable ID, an increasing integer version and stable page IDs. File hashes cover UTF-8 bytes. Runtime reads local files; it does not fetch a repository or execute Markdown.

## What an upgrade does

New paths receive ordinary first revisions. An unchanged local page receives a new revision when upstream changes, retaining its older text in wiki history. Locally edited pages stay unchanged; an incoming review copy under `bundle-incoming` links to the original. Unknown legacy SQL seeds are preserved as conflicts unless they exactly match incoming content.

Deleted/moved pages are not restored. Upstream renames are reported for manual review. Removing a manifest entry does not delete local content. Repeating a bundle is idempotent; downgrades are skipped. Changing a published manifest without increasing its version is rejected.

Inspect the import report. Compare an incoming copy with the local page and its history, then accept or merge through the normal wiki editor/API using the latest expected version. Source snapshots and import outcomes are retained independently for audit. Do not overwrite wiki data directly in SQL.

## Operator controls

`Board__WikiBundle__Enabled=false` disables imports. `Board__WikiBundle__Paths__0=onboarding` and subsequent numbered entries select pages. All files are validated even when only some are selected.

Against an already migrated database, the application argument `--wiki-bundle-preview` produces a rollback-only report without opening a web listener. Preview does not run migrations. `Board__WikiBundle__Directory` selects a reviewed local directory. Never select an untrusted upload directory. Validation happens before writes; import failures roll back atomically.

Back up before upgrading. Rehearse migration plus import against a private restored database before updating a legacy board. See [Local setup](setup/local).

## Prepare a release

Release maintainers use `scripts/wiki-sync.py` with a private selection/approval ledger outside Git.
Only explicitly selected wiki paths are fetched through MCP. Prepare produces private candidates and
diffs; review and sanitize them before approving the exact source/content hash. Source edits invalidate
approval. Tasks, messages, attachments and private source metadata are not exported.

Export produces a new public directory, updated version and checksums. Review and commit those files.
The packaging helper with `--release-ledger` checks the committed archive against current live source
and approval. An unavailable source or stale/unapproved page blocks that release. A deliberate
`--offline-snapshot` package is labelled as not live-checked. Run the freshness check before deployment;
it does not replace backup, restore verification or deployment authorization.

See `agent-board/docs/wiki-bundles.md` in the repository for exact commands and private ledger handling.
The lower-level `wiki-bundle.py` validates explicit snapshots; it does not fetch or approve live content.
Recipient startup always uses the bundled local files and does not need the publisher's board.
