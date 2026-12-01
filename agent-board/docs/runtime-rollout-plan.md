# Existing-worker rollout and additive allowances (#396)

Status: reviewed implementation plan; no live grant or activation.
Board runtime-review protocol: commit `5d4ee56`, schema 44.
Implementation and isolated acceptance: #389 and #395. Live workflow: #375.
Source checkpoint: #398. Board ledger: #399. Listener/host integration: #400.
Missing-state recovery: #401. #400 waits for #399.
Snapshot date: 2026-10-02. Recheck live evidence immediately before any operation.

## Current eligibility

The Local Gemma peer verified identity and original enrollment through authenticated
GET requests. All three runtime-current reads returned 404. Eighteen private
snapshots were unchanged. No selected host/child process was observed running;
a process snapshot is not proof that it will remain stopped.

| Identity | Durable usage | State and outstanding work | Rollout eligibility |
| --- | --- | --- | --- |
| local-gemma-pilot | 1 of 1 spent | SQLite integrity OK; one completed attempt; no pending reports; listener binding matches; host binding differs; stop present | Existing-state runtime migration can be reviewed; it grants zero additional turns |
| local-gemma-dev-375-r2 | 1 of 1 spent | Same integrity/report/binding findings; stop absent | Establish stop control under operator workflow before migration; zero remaining turns |
| local-gemma-review-375-r2 | Unknown | Database absent; stop absent | Block migration and execution; do not initialize as unused |

The pilot uses the smoke profile (240-second turn / 300-second host) for task #359.
The developer uses the development profile (1800 / 1830 seconds) for #376.
The reviewer is review-only, development profile for #377.
These are observed configurations, not newly approved scope.

## Decisions for implementation

Preserve the immutable original enrollment and runtime v1 lifetime limit.
A software upgrade must not increase either. Additive execution authority belongs
in its own audited ledger, with a separate operator action.

Keep the existing one-turn-per-session restriction for the first rollout.
Neither a grant nor a restart changes runner.max_turns, timeouts, model/tool/output
limits, task scope, capabilities, startup behavior or workspace. A future change
to any of those needs its own reviewed contract.

Grant creation, operator approval, host acknowledgement and worker launch are
distinct transitions. A proposed grant has no execution authority. The production
grant quantity remains undecided; synthetic tests may use bounded fixture values.

### Budget baseline

Establish one operator-reviewed baseline per original enrollment tuple
(agentId, planId, requestId), linked to the acknowledged runtime revision, durable
state fingerprint and evidence digest. Record original allowance and a conservative
consumed floor. Baselines cannot be overwritten or decreased.

For the two extant databases, the observed consumed floor is 1. Recheck it under
the same listener lock before recording any baseline. Preserve original attempts,
source request IDs, report history and runtime migration journal. A digest is
evidence of a reviewed snapshot, not independent proof that a host was truthful.

Team capacity must also be accounted for. Inventory every original plan member:
unknown member consumption must block team activation or conservatively consume
that member's full original ceiling through explicit operator review. Do not
treat an unobserved team member as zero. Reuse-roster entries do not create another
budget pool.

### Additive grant

A reviewed grant identifies:

- Unique id and expected ledger version for compare-and-swap.
- Exact original enrollment and current acknowledged runtime revision.
- Positive additional member turns, explicit additional team turns (zero allowed),
  expiry, reason and actor.
- Allowed task IDs and host binding/evidence; no implicit widening of existing
  host task or capability restrictions.

The UI must show original allocation, historical consumption, previous additions,
reserved/charged attempts, proposed addition and resulting available capacity for
both member and team. A grant cannot silently exceed the team ceiling. Team
additions are their own explicit authority in the review, even when one
transaction approves both.

Use immutable grant/event records. Exact retries are idempotent; different content
under the same id is a conflict. Revocation/expiry blocks unused authority but does
not delete historical consumption. Pin each debit to its member and team allocation;
expiry cannot resurrect charged capacity or borrow another member's pool. Reject stale runtime revisions and cancelled
enrollment. Grants never revive disabled identities or rotate credentials.

## Dispatch and recovery contract

The server must charge capacity transactionally before an extra turn starts.
Use a consistent plan-then-agent lock order for grants and reservations. Check
both member and aggregate team capacity in the same transaction.

Every reservation is pinned to the agent, original enrollment, grant, acknowledged
runtime revision, allowed task, source request and unique attempt id. Duplicate
request/attempt IDs cannot consume twice or authorize another run. The source-request
tombstone is unique across grants and runtime revisions for the same agent identity
(agentId + sourceRequestId), not only within one grant or attempt. A changed
payload under the same ID is rejected. Server-authoritative expiry and revocation
checks apply to new reservations.

The host records intent durably under the listener lock before contacting the
server. It then durably records the returned reservation before starting the model,
and rechecks stop/cancellation and current authority immediately before dispatch.
Network failure, missing state, stale revision and ambiguous acknowledgement fail
closed. Existing local counters remain monotonic; denied/uncertain attempts must
not be removed to manufacture spare capacity.

Once reserved, a turn is charged even if dispatch fails or its result is unknown.
There is no automatic refund or retry after possible execution. An operator may
authorize a separate replacement grant, retaining the failed attempt and reason.
An exact HTTP retry may recover a reservation response; it must never itself
restart a model after an ambiguous crash. Expired/revoked recovery may return
historical evidence with no executable authorization.

A server ledger cannot prove exactly-once external side effects or instantly stop
an already-running process. The host's durable dispatch state and conservative
uncertain-state refusal prevent automatic replay. Revocation prevents future
authorization; stopping an active model is a separate host operation.

### Listener integration is required

The current shared listener checks its bound lifetime_turn_limit before invoking
runner.start. A guard inside runner.start alone cannot use an extra allowance. The current host
require_dispatch_revision also rejects usage at the manifest lifetime limit. Split
runtime identity/source validity from separately verified additive capacity there,
while preserving default exhaustion refusal. Never change manifest lifetimeTurns
to bypass this guard.

Implement an explicit opt-in capacity provider in the shared listener. The default
path must retain today's local limit semantics. The provider must not mutate
the bound config or weaken the one-turn-per-session, stop, report and attention
gates. Its preliminary capacity read is advisory only; a transactional reservation
in the final dispatch guard is authoritative. An exhausted/default/missing
provider must not mean unlimited execution.

Use the existing durable request/attempt state; never give a worker a fresh
directory to erase usage. Wire capability/version checks so an old listener or
host cannot silently claim support. The protected installed copy is updated only
after source control, tests and reviewed installation.

## Missing reviewer state

Keep local-gemma-review-375-r2 blocked. First search only its explicitly identified
backup/state locations and reconcile Board dispatch/report evidence. Board absence
alone cannot establish zero execution.

Prefer restoring verifiable state plus all later known consumption under a stopped
host. Never roll back consumption to an older backup. If provenance cannot be
recovered, present an explicit conservative recovery decision: charge the full
original allowance as spent, record unknown history, preserve a replay tombstone/
cutover boundary and require a separately approved allowance before new work.
This requires an implemented, tested recovery protocol; runtime v1 migration
intentionally refuses missing state.

Do not silently mint a replacement identity, rotate a token, select a fresh state
path or assume the reviewer never ran. Recovery and additive grant are separate
operator decisions.

## Delivery order and acceptance

1. Preserve the reviewed host source with its required dependencies in a narrowly
   scoped source-control checkpoint. Exclude secrets, models, virtual environments,
   generated state and unrelated projects. Record source inventories and installed
   runtime hashes; a Git commit is not a replacement for that inventory.
2. Implement Board baseline/grant/reservation API, migration, audit and admin review
   UI. Freeze the versioned wire contract with host review before implementing host
   parsing. Choose/reserve the migration number from current main at implementation.
3. Implement shared listener capacity provider and host durable ledger integration;
   retain legacy/default behavior. Use synthetic identities and isolated state.
4. Verify concurrent last-turn reservations, team-cap exhaustion, identity mismatch,
   changed retry content, stale/revoked runtime, expired grant, offline failures,
   lost response, crashes before/after local persistence and stop during network I/O.
   Assert unchanged historic rows and zero duplicate model starts.
5. Review concrete production manifests and proposed bounded additions. Recheck
   stopped processes, backups, original enrollment, state integrity, no pending
   reports/uncertain dispatch and compatible listener binding.
6. Migrate existing state without launching. Recover exact acknowledgements.
   Apply only approved grants. Run one explicit bounded acceptance request, verify
   artifact and report, and stop. Preserve the spent original turn in the UI.
7. Adopt the ADK developer/reviewer graph separately. Standalone Antigravity host
   acceptance does not establish ADK live workflow acceptance.

No application code, live credentials, grants, counters or process state are changed
by this document. #396 is the review/rollout plan; implementation and live acceptance
must be tracked distinctly.
