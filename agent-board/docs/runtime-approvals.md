# Runtime approval revisions — protocol v1 (#389)

This is a separate runtime review, not enrollment, execution allowance or process activation.
Existing team roster reuse does not replace original enrollment bootstrap. Legacy source provenance
is unknown when only a combined binding digest survives. Never invent missing historical inputs.

## Wire contract

Prefix `/api/v1/provisioning/runtime-approvals`.

Operator POST root: `{id,agentId,planId,requestId,expectedPreviousId,previousBindingSha256,legacyUnknownProvenance,manifest,reason}`.
All keys required. IDs are UUIDs; expectedPreviousId explicitly null only for first reviewed legacy baseline.
previousBindingSha256 is the actual extant durable state's digest. Legacy baseline requires
legacyUnknownProvenance=true. No missing-state initialization is permitted by the host migration.

Manifest exact keys: schemaVersion=1, runtime="antigravity", backend="gpu", configSha256,
policySha256, modelSha256, interpreterSha256, sourceManifestSha256, workspaceIdentitySha256,
capabilitiesSha256, effectiveLimits, startup=false. Digests are 64 lowercase hex characters.
effectiveLimits exact keys: lifetimeTurns (1..100), modelCallsPerTurn (1..10000),
toolCallsPerTurn (0..10000), outputTokensPerTurn (1..10000000), turnTimeoutSeconds (10..3600),
hostLifetimeSeconds (1..86400). JSON integers only; no unknown or duplicate properties.

Manifest hashing: UTF8, recursively ordinal-sorted object keys, compact JSON, ASCII enum/digest
strings, decimal integers and false. No floats, nulls or arrays. Python reference:
`json.dumps(manifest,sort_keys=True,separators=(',',':'),ensure_ascii=False,allow_nan=False)`.
Shared golden vector: runtime-approval-vector.json. Source inventory is captured privately by
host review and its digest is opaque to Board; do not put credentials or executable commands here.

POST `/{id}/decision`: `{decision:"approve"|"revoke"}` (operator only).
Approval compares current per-agent head to expectedPreviousId atomically. Later predecessor must
be approved and acknowledged, and previousBindingSha256 must match its acknowledged new binding. Enrollment
agent/plan/request must match the redeemed original member. Plan must still be approved.
Later model/workspace/capabilities/runtime/backend cannot change; no limit may increase and lifetime
limit must remain identical. First baseline limits must fit enrollment. Host independently verifies
scope and every effective limit; opaque hashes and self-report are not permission proof.

GET `/current`: own full recruited identity, current approved revision;404 absent,409 revoked/cancelled.
GET `/history?agentId=...`: operator or same full agent, array of latest100 revisions.
GET `/{id}/events`: operator or revision agent, ordered review audit (actor/kind/occurredAt), at most100 events.
POST `/{id}/ack`: own full identity with exact fields
`{migrationId,manifestSha256,previousBindingSha256,newBindingSha256,preservedStateSha256,attemptsBefore,attemptsAfter,lifetimeLimitBefore,lifetimeLimitAfter}`.
Counts and lifetime limits must be unchanged; counts cannot fall below the preceding acknowledged count and migration IDs cannot be reused across revisions; lifetime limit equals revision's value. Exhausted
workers may acknowledge but stay exhausted. Identical retries return same evidence; changed retries409.
Ack is host-reported evidence, not Board verification of host files or counters.

Create/decision/ack/current return an envelope with all proposal fields plus manifestSha256,
state (proposed/approved/superseded/revoked) and acknowledgement (null or exact ack payload).
Revocation has no predecessor fallback. Enrollment cancellation or disabled identity refuses current/ack.

## Host transaction and rollout

Migration is an explicit no-inference operation under the SAME listener/state lock. Refuse running,
in-flight or uncertain requests; missing/corrupt state; wrong predecessor; authority/limit expansion.
Compare local configuration, private source inventory, model/interpreter and unchanged enrollment.
Store new binding, revision, migration audit and pending ack outbox atomically in existing SQLite.
Preserve ALL inbox, reports, history, consumed counters and stop controls. Retry ack after a lost
response without repeating migration. Pending ack, superseded/revoked or offline approval refuses dispatch.
Check current acknowledged revision immediately before each dispatch. No budget replenishment,
no new credentials and no automatic listener launch occur here.

The API cannot stop old processes. Initial rollout requires confirmed stopped legacy hosts and
installation of the reviewed host enforcing these checks. Acknowledgement does not attest hardware,
OS sandboxing or truthful counters. Aggregate team budget metering remains separate work.

Implementation and isolated testing do not migrate any production host or activate a worker.


## Recover an unapplied, revoked first approval (#410)

Operator-only `POST /{revokedRevisionId}/recover-unapplied` takes exactly:

```json
{
 "id":"recovery-uuid",
 "observedBindingSha256":"64-lowercase-hex",
 "preservedStateSha256":"64-lowercase-hex",
 "evidenceSha256":"64-lowercase-hex",
 "observedAttempts":1,
 "observedAt":"2026-10-02T19:00:00Z",
 "hostStopped":true,
 "noLocalRevision":true,
 "noMigrationJournal":true,
 "reason":"Operator inspected stopped original state; migration never applied"
}
```

This is for an approved then revoked FIRST revision whose host never migrated.
The operator must stop legacy hosts, acquire the listener lock, independently
inspect intact original SQLite state, verify no local revision/migration journal
or uncertain work, and retain the evidence file named by its digest. The logical
`preservedStateSha256` uses the existing host migration digest; it is not the raw
SQLite file hash. Evidence must be no older than 15 minutes and not future-dated.
The server cannot attest host state: these are explicit operator assertions, not
proof derived merely from absence of acknowledgement. If local migration is
possible or uncertain, this endpoint must not be used.

The transaction locks the agent, requires the exact current revoked head with
null acknowledgement and null predecessor, validates original active enrollment,
and refuses any acknowledged runtime history or allowance baseline for its plan.
It retains the revoked proposal and events, appends immutable recovery evidence
and an audit event, and removes ONLY the head pointer. It creates no execution
authority, credentials, identity, allowance, host state or reset history.

Response: `{schemaVersion:1,revisionId,recovery:<input>,replayed:false,
executionAuthorized:false}`. Exact retry returns the saved evidence with
`replayed:true` and cannot remove a subsequently approved replacement. A changed
payload or competing recovery ID conflicts. Acknowledgement and recovery use the
same agent lock; a completed acknowledgement prevents recovery, while a revoked
or cleared head cannot accept a late acknowledgement.

A replacement uses the unchanged v1 first-baseline envelope: null predecessor,
`legacyUnknownProvenance:true`, exact original binding. At both creation AND
approval, the server retains the recovered enrollment, model, workspace,
capabilities and nonincreasing limits. Old queued proposals cannot bypass this.
Source/config hashes may change only within that pinned scope. The replacement's
acknowledgement must match the observed attempt count and preserved logical state
hash. Repeated first-baseline recovery cannot rewrite the original reviewed
history. The original revoked approval can never be reapproved.

Migration045 adds the evidence ledger; it alters no existing records. Successful
recovery remains separate from replacement review, host migration/ack, allowance
grants and supervised launch. It does not solve missing/corrupt or migrated-state
recovery (#401), nor recover an acknowledged or subsequent runtime revision.
