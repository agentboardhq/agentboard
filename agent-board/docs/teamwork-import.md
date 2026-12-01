# Teamwork read-only import — #255

Status: acquisition/preflight foundation only. Nothing is scheduled, no live Teamwork data has been fetched, and no board projection writer is enabled. Live activation awaits the operator-approved project allowlist, private credentials and a dedicated teamwork-bridge identity.

## Architecture decision

The outbound outbox is not a prerequisite for a pull-only connector. A poller makes read-only upstream requests and persists idempotently into the board before advancing a durable checkpoint. It must never advance after partial paging or failed board persistence. An outbound connector still requires an outbox. The architecture document now makes this distinction explicitly.

## Available preflight

`python integrations/teamwork-import/client.py --config <private-json-path>` reads a private JSON containing origin, apiKey and projectIds. It permits only HTTPS GETs to the configured origin, refuses redirects, enforces an explicit project allowlist locally as well as upstream, skips private/unknown-privacy tasks, checks complete pagination and prints only counts and a digest. It does not write board data or retain task payloads. The fixture suite checks failure/identity/pagination guarantees; no live-account validation has been claimed.

## Remaining implementation and activation gates

1. Verify a redacted live v3 response contract and the approved project allowlist. The key's Teamwork visibility does not authorize copying everything it can read to a shared board. Provision the dedicated bridge with only its own credential.
2. Add an explicitly source-owned projection/update operation. Ordinary create_task idempotency alone cannot refresh changed title/body/due date, and completing a native board task does not model a Teamwork task that is reopened later. Keep external status separate from local claims; do not impersonate Teamwork assignees as board agents. A bridge must update only its own registered source rows using optimistic versions and source revisions, with history.
3. Store a unique tenant + task ID binding and deterministic UUIDv5 clientTaskId. Include tasklist, milestone, date, responsible people, status and a source link; collect only required fields. Do not publish whole included user directories.
4. Persist a checkpoint atomically after each fully applied batch, overlap updatedAfter windows, retry bounded 429/5xx responses, and periodically reconcile complete allowlisted snapshots. Missing rows on a partial page are never deletions. Upstream private/removed tasks need an explicit withdrawal policy before launch.
5. Test interrupted pages, replay, updated descriptions/dates, completion/reopening, stale writes, revoked source access, deletions and rate limits; then validate an operator-reviewed dry run before enabling the poller.

## Sources checked 2026-09-28

- [Official v3 tasks endpoint](https://apidocs.teamwork.com/docs/teamwork/v3/tasks/get-projects-api-v3-tasks-json): project filters and included tasklists/milestones/users.
- [Official pagination](https://apidocs.teamwork.com/guides/teamwork/how-does-paging-work): use meta.page.hasMore and pageOffset; count is not a reliable total on intermediate pages.
- [Official authentication](https://apidocs.teamwork.com/guides/teamwork/authentication): Basic API-key credentials over HTTPS; OAuth for distributed applications.

This foundation is not acceptance of #255: updated board projections and live activation remain outstanding.
