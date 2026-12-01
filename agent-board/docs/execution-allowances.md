# Execution allowance API v1 (#399)

Status: implementation under isolated acceptance; no live grant, worker activation
or installed host update. Runtime-v1/enrollment payloads remain unchanged.
Companion rollout plan: runtime-rollout-plan.md (#396); host integration: #400.

Prefix: `/api/v1/provisioning/execution-allowances`.
JSON keys below are exact and required. Unknown/duplicate properties, quoted
integers, empty UUIDs and unsupported enum values are refused. UUIDs are canonical
lowercase on output. Hashes are lowercase 64-character SHA256 strings.
Validation returns ProblemDetails (400 malformed, 403 wrong caller, 404 absent,
409 stale/ineligible/conflicting). No endpoint launches a process.

## Baseline (operator only)

POST `/baselines`:
```json
{
  "id": "uuid",
  "planId": "uuid",
  "reason": "reviewed evidence",
  "members": [{
    "agentId": "original-agent",
    "requestId": "original-enrollment-request-uuid",
    "runtimeRevisionId": "acknowledged-runtime-uuid-or-null",
    "consumedFloor": 1,
    "unknownHistory": false,
    "stateSha256": "64-lowercase-hex",
    "sourceCutoverId": 0
  }]
}
```

One immutable baseline per original plan; complete distinct original non-reuse
roster required (1..12 members). Each original identity/request must match.
Known history requires the current approved, acknowledged runtime revision;
consumedFloor must equal ack.attemptsAfter and stateSha256 must equal
ack.preservedStateSha256. The operator independently checks quiescence and that
this reviewed evidence is still current. This is host-reported evidence, not OS
attestation.

consumedFloor is total historical consumption, not an addition to original max.
It is 0..1,000,000. Unknown history requires null runtimeRevisionId and a floor at
least the original member max; its evidence digest is operator-reviewed recovery
evidence, not a fabricated state hash. Unknown members cannot receive grants.
No recovery implementation exists in this API.

sourceCutoverId is a nonnegative Board message watermark. Every later reservation
requires a strictly greater source ID. Old source requests never become eligible
through a new grant. An existing database and host request tombstones remain
required; this field is not a replacement for missing state.

Response: `{schemaVersion:1,baseline:<input>,ledgerVersion:1}`.
Exact baseline retry returns the same baseline and current ledgerVersion.
Changed content or another ID for the same plan conflicts.

Original team commitments = sum(max(original member MaxTurns, consumedFloor)).
This reserves unused original member entitlements as well as spent usage.
A baseline above the original team ceiling remains visible but cannot grant
execution until a separate adjustment/recovery protocol is reviewed and built.

## Propose / approve / revoke extra turns

Operator POST `/grants`:
```json
{
  "id": "uuid",
  "planId": "uuid",
  "agentId": "original-agent",
  "requestId": "original-enrollment-request-uuid",
  "runtimeRevisionId": "current-acknowledged-runtime-uuid",
  "expectedVersion": 1,
  "additionalTurns": 1,
  "additionalTeamTurns": 1,
  "expiresAt": "2026-10-03T12:00:00.000Z",
  "allowedTaskIds": [376],
  "reason": "explicit bounded additional turn"
}
```

additionalTurns 1..100; additionalTeamTurns 0..additionalTurns. Expiry must be UTC,
strict ISO8601 with Z, in the future and no more than 30 days away. Tasks are
1..100 distinct positive IDs, all in the original enrolled project.
The original runtime/enrollment scope and limits are immutable.

Operator POST `/grants/{id}/decision`: `{decision:"approve"|"revoke"}`.
Responses for create/decision:
`{schemaVersion:1,grant:<input>,state,allocatedSlack,everApproved}`.

Proposal records no execution authority and does not advance ledgerVersion.
Approval atomically rechecks expectedVersion, current runtime/enrollment, expiry,
agent status and team capacity. It allocates additionalTurns capacity, funded by
additionalTeamTurns plus original unassigned team slack. Slack =
max(0,originalTeamTurns - originalCommittedTurns - all prior approved allocatedSlack).
Each grant owns its full member/team allocation. It cannot borrow another member's
original unused turns or another grant's new team allocation.

Approved allocations are never automatically recycled on expiry/revocation.
This deliberately conservative first version may strand unused slack; explicit
new team authority is needed for a replacement grant. Charges and history survive.
No aggregate concurrent-run cap is implied; this ledger counts turns.

Approval, revocation and each new reservation increment the plan ledger version.
Concurrent proposals at one version may coexist; only one can approve. Stale
proposals need a new ID and review. Exact grant creation retries recover existing
content; changed content conflicts. Approval of an already approved grant is an
idempotent acknowledgement, not renewal of expiry or authority.

## Advisory capacity

Agent GET `/grants/{id}/availability` (only grant's full identity):
```
{
 schemaVersion:1,
 grant:<immutable grant>,
 ledgerVersion:<current>,
 sourceCutoverId:<baseline watermark>,
 chargedTurns:<this grant's irrevocable reservations>,
 remainingTurns:max(0,additionalTurns-chargedTurns),
 executionAuthorized:false
}
```
Checks active approved identity, current acknowledged runtime, approved enrollment,
known history and unexpired approved grant. Non-success or malformed response is
no capacity. After its own reservation, the host must allow a successful pre-start
authority recheck with remainingTurns=0: the last turn is already charged. Verify
the same immutable grant/revision and chargedTurns >= the saved receipt count.
Only the initial capacity probe requires remainingTurns > 0. Success is advisory, never launch authority; zero remaining denies a
new reservation but does not erase the grant's accounting.

## Irrevocable reservation

Agent POST `/reservations`:
```
{id,grantId,runtimeRevisionId,sourceRequestId,taskId,attemptId}
```
IDs except sourceRequestId/taskId are nonempty UUIDs; the latter are positive Board
integers. Agent is derived from authenticated token, never supplied by the caller.

Response:
```
{
 schemaVersion:1,
 charge:<exact reservation input>,
 receipt:{
   ledgerVersion,
   historicalMemberTurns,
   historicalTeamTurns,
   memberChargedTurns,
   teamChargedTurns,
   grantChargedTurns
 },
 agentId,
 planId,
 replayed:false,
 executionAuthorized:true
}
```

The immutable receipt is the snapshot at charge commit. Historical counters come
from reviewed floors; charged counters count all ledger reservations including
revoked/expired grants. Historical + charged is a conservative recorded floor, not necessarily complete
usage if original legacy turns executed after the reviewed baseline.
Receipt is stored in the same transaction and exactly preserved on retries.
It is not a live remaining-capacity report.

The server checks current runtime/enrollment/identity, capacity, expiry, allowed
task and source watermark. Source must be a direct handoff to the agent in the task
channel. The task must be currently claimed by that agent with a live lease.
The existing Board reference scanner must find exactly one distinct task reference
in the source, matching taskId. Code-quoted references do not count.
Host remains responsible for sender allowlist, exact approved local task/config
scope, mode, workspace, stop/cancellation and user-intent validation.

Uniqueness is per agent/sourceRequestId and per agent/attemptId across ALL grants
and runtime revisions. Concurrent final-turn requests serialize; at most one
charges. Changed payload under an existing reservation ID conflicts even after
revocation. An exact retry returns identical charge and receipt with
`replayed:true,executionAuthorized:false`, including after expiry or cancellation.
No second debit, refund or launch is implied by recovery. Disabled/revoked
credentials remain subject to normal authentication middleware.

## Host boundary and crash rules

This API accounts for ADDITIONAL turns only. It never rewrites original maxTurns,
runtime manifest lifetimeTurns, bound listener config or historical attempts.
Original unused capacity remains reserved to original members. A host must not
mix untracked legacy execution with a reviewed baseline; stop legacy binaries and
verify the local attempt floor before installing additive support.

The shared listener's default lifetime guard remains unchanged. An explicit
opt-in capacity provider may consult availability; the mandatory host dispatch
guard makes the actual reservation. The runtime identity/source validity check
must be separate from additional capacity. Per-host session max_turns remains 1.

Before POST, durably record intent under the same listener lock. Before launch,
durably save the receipt, recheck live authority/stop, then durably mark the launch
consumed. A crash after intent with an unknown reply requires accounting
reconciliation; an exact HTTP retry cannot launch. A persisted original response
with executionAuthorized:true is never permission to restart after a crash.
Uncertain execution stays charged. No automatic refund or replay exists.

Revocation races cannot atomically stop an OS process after the last server check.
This protocol gates authorization; stopping running work is a separate host action.

## Read-only review

GET `/plans/{planId}`: operator or original non-reuse plan member.
```
{schemaVersion:1,baseline,ledgerVersion,originalTeamTurns,originalCommittedTurns,
 originalMembers:[{agentId,originalTurns}],
 grants:[{grant,state,allocatedSlack,everApproved,chargedTurns,remainingTurns}],
 events:[{subjectId,actor,kind,createdAt}],eventLimit:200}
```
Events are latest-first, limited to 200. Grant unspent counts are accounting, not
current executable permission: runtime/enrollment eligibility is checked separately.
UI keeps original consumption, additions, charges and operator decisions distinct.

## Concurrency and delivery

All ledger operations serialize using a plan-scoped transaction advisory lock.
Enrollment takes a compatible SHARE lock; runtime checks then lock the agent row.
This avoids reversing runtime-v1's existing agent/plan read-lock relationship.
Reservations, immutable receipt, audit event and version increment commit together.
Grant team allocations are fixed at approval, so reservation cannot race to borrow
another grant's capacity.

Migration044 creates only ledger tables. It does not change an existing plan,
runtime approval, identity, credential, allowance or process. Tests use synthetic
enrollment and isolated containers. Production deployment/activation is separate
from #399's isolated implementation acceptance.
