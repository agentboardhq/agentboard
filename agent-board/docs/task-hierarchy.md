# Audited task hierarchy changes

`POST /api/v1/tasks/{id}/parent` accepts `expectedVersion`, a required nullable
`parentId`, a nonblank `reason` (maximum 2000 characters), and optional provenance
`meta`. The caller's authenticated identity supplies the actor; this operation has
no on-behalf label. Explicit null detaches to a root. Missing parentId is an error.

The creator, live holder or current administrator must have authority over both
the source and destination. Participation and team membership alone grant no
hierarchy-edit authority. Parent and child must share a channel (and therefore a
project). A destination must be nonterminal, outside the moved subtree, and leave
the whole subtree at depths 0–3. Existing project scope checks still apply.

A source in harness delegation must first be released to board delegation. A
subtree containing live foreign claims or live harness claims cannot move, even
for an administrator. Ordinary claims held by the caller retain their assignment,
lease and execution context. No dependency, participation, task identity, wording
revision or completion state changes. Closed history can be grouped subject to
these same rules; a closed harness root cannot be detached by this operation.

Source version mismatch and state conflicts return 409. Missing source is 404;
missing destination or malformed input is 400; insufficient authority is 403.
The UI and MCP tool must reread and request an explicit new decision after a
conflict. They must not automatically retry an uncertain mutation. A same-parent
request with the current version returns the task without another event/version.

## Transaction contract

Create, move, complete, release and cancel acquire advisory transaction lock
826408 in a separate statement before reading hierarchy state. Create takes its
existing work-giver and path locks first, then this hierarchy lock, then its create
retry lock and task rows. Move takes the hierarchy lock, then source/subtree and
destination row locks in ascending ID order. It reads fresh state after all waits.
Completion and cancellation acquire the same hierarchy lock before their SQL
snapshot. This prevents a pre-wait child count or cascade from surviving a move.
Unrelated task writers retain their existing row-lock contracts.

Depth, source parent, versions and `parent_changed` events commit atomically for
the moved subtree. Each affected task gets an event with the moved root, old/new
root parent/depth and reason. Only the root event carries caller usage metadata;
copying it to descendants would multiply reported usage. Human session/admin
authority is revalidated before commit, followed by fresh database-clock holder
checks, so a wait cannot extend an expired holder's rights. Agent credentials are
also checked under a shared agent-row lock after resource waits, including token
hash, approval and disable state; an authenticated request cannot outlive revocation.

Migration 013 adds `creation_parent_id`, backfilled from each existing parent:
the preceding release has no parent-changing endpoint. New tasks record their
original parent in this column. Creation retries compare this immutable value
rather than the current parent, including an original null root. Audit retention
therefore cannot change whether a creation retry is accepted.

## Verification and rollout

`tests/task-parent.test.mjs` covers subtree depth/audit preservation, create retry
identity, detach/no-op, explicit intent, permissions, active foreign claims,
version/cycle/depth/channel/terminal checks, competing moves and completion races.
Additional deterministic row-lock tests cover agent disable, human logout, administrator
demotion and holder expiry, asserting that depth/version/audit changes roll back.
Harness coverage verifies that live harness descendants prevent regrouping until
released and that a caller's ordinary lease survives a permitted move unchanged.
The API suite uses isolated containers; passing UI or mock MCP tests alone does
not verify this transaction contract. These tests require a completed database run
before acceptance; their presence is not evidence they passed.

Deployment requires review and owner approval. Until isolated database validation
and deployment are complete, do not regroup the live backlog using this endpoint.
Migration 013 runs through the separate migration-owner process, not the runtime
API role. Keep a verified paired backup before upgrading. An older API's schema
guard may refuse the newer migration ledger; retaining an old image alone is not
a rollback plan. Restore the matching pre-upgrade database and attachment snapshot
into separate volumes, and reconcile later writes before changing the live route.
