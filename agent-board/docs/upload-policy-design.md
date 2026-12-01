# Upload policy implementation design

Status: the board-wide switch and the fresh-install choice are implemented (#671, migration 054). Per-principal
permissions, configurable quotas, type profiles and the physical storage lifecycle remain plans. Board tasks
#430 and #641.
Initial review: `8a89599`; refreshed against `e9ae149` on 2026-10-10. No production settings change.

## Current behavior and gaps

- Browser upload/paste/drop and MCP `upload_attachment` converge on
  `POST /api/v1/attachments` in `AttachmentsController.cs`.
- The server pins ownership to the caller. Only the local operator token can supply
  another existing agent as owner. Authorization must therefore distinguish the
  authenticated uploader from the attachment owner.
- The controller accepts at most 10 MiB per file, behind a 32 MiB request backstop.
  Binding `IFormFile` buffers the request before the action runs.
- `AttachmentStore.CreateAsync` serializes each owner's quota check using an
  advisory transaction lock. The current 100 MiB quota counts live attachment rows,
  including duplicates, not distinct physical blobs.
- `BlobStore.PutAsync` stores content-addressed bytes BEFORE the quota transaction.
  Refused uploads can leave unreferenced objects. Withdrawal frees logical quota
  but leaves bytes stored. Neither behavior is a physical storage bound.
- Final upload identity validation is now implemented: `AttachmentsController`
  invokes `UploadAuthority.CheckAsync` inside the metadata transaction. It checks
  the live human session or exact approved agent credential after object transfer,
  retaining locks through publication. Extend this gate with policy checks rather
  than reintroducing the former admission-only authorization gap.
- Content type is supplied by the uploader. Existing safe-download behavior must
  remain; a type allowlist must not be represented as malware detection.

## Policy contract

Use a board policy with a version and a separate policy for each authenticated
principal. Principal keys use the existing agent/human/operator vocabulary; never
derive the actor from `uploadedBy`, filenames, labels or MCP configuration claims.

Board fields: uploadsEnabled, defaultPermission, maxFileBytes, ownerQuotaBytes,
boardQuotaBytes and optional approved type profiles. Principal fields: inherit,
allow or deny, with optional tighter limits. Global disable always wins. Principal
allow may override the default decision but cannot raise the board ceilings.
Per-principal deny wins over inherit. Human accounts use the same evaluator.

For an operator uploading on behalf of an agent, require both the operator's
upload allowance and the target owner's allowance; charge the target owner and
board quotas, and attribute the attempt to the operator. Admin status does not
bypass a disabled upload policy. Policy administration is a distinct, live-admin
operation with expectedVersion and audit events.

Read effective policy for the authenticated caller, including machine-readable
refusal reason and effective limits. UI and MCP may preflight it, but the server
rechecks on every upload. Existing clients still get an actionable 403/413/409;
they cannot evade a denial by skipping preflight.

The first implementation should retain current enabled/default limits for existing
boards to avoid silently changing access during migration. Fresh colleague setups
should present the enable/disable choice explicitly. the board owner approved the fresh-install default on 2026-10-10 (board message ^1410):
**uploads stay disabled until an administrator explicitly chooses during setup**.
Implemented by #671: see "Board switch as implemented" below.

Represent the unconfigured state separately from a deliberate disabled choice so
setup can explain what remains to be decided. Both states refuse new uploads.
Persist an explicit enabled/disabled choice using the same live-admin, versioned
policy operation as later changes; merely viewing or dismissing the setup page
must never enable uploads. A setup agent asks the user for that choice rather than
silently selecting enabled. Keep file-type profile expansion a separate decision.

Acceptance for this setup slice:

- Fresh storage starts unconfigured and all UI/API/MCP upload entry points refuse
  new uploads, including when the setup page is skipped or a legacy client connects.
- Closing setup, restarting the board or interrupting the save leaves uploads
  disabled unless an enable operation actually committed. On ambiguous network
  failure, read the authoritative policy rather than reporting a guessed outcome.
- An explicit disabled choice survives restart and completes the setup decision;
  an explicit enable permits only uploads that pass the remaining policy checks.
- Existing-board upgrades preserve the prior effective setting and limits; absence
  of a new configuration row is not sufficient evidence of a fresh installation.
  The migration must distinguish these cases before exposing the upload endpoint.
- Test the decision with isolated fresh and upgrade fixtures and verify no existing
  download, withdrawal or stored attachment changes as a side effect.

## In-flight semantics and transaction boundary

Reject known denials before object-store work. Where possible, use a resource
filter before multipart model binding so disabled uploads do not consume avoidable
buffering. Retain independent transport/request-size and request-rate backstops.

Do not hold database locks during network object transfer. After transfer, acquire
the relevant policy/identity and quota locks in a documented consistent order,
re-read the effective policy and current identity/session, then insert the metadata.
The short final transaction is the linearization boundary:

- A revocation or policy update committed before that boundary prevents acceptance.
- Once the final transaction holds a conflicting lock, a later change waits and
  applies to subsequent uploads.
- Failed final authorization creates no readable attachment reference or quota row.
- Expiry is tested against the database clock at the final gate.
- Lowering a quota below existing usage stops new uploads; it deletes nothing.

Reuse the project's live-authority helpers and prove agent revocation, human
logout/disable/expiry, and policy changes with held-lock tests. Inventory lock order
against identity management before implementation; do not assume all helpers
take compatible locks.

## Logical quota versus actual storage

Keep the current logical per-owner meaning explicit. If adding a board logical
quota, serialize its reservation across owners; per-owner locks alone cannot protect
a board-wide total.

A physical capacity guarantee needs a separate staging/reservation lifecycle:
reserve bounded bytes before transfer, account pending reservations, release them
on failure, expire abandoned transfers, and sweep only provably unreferenced
objects after a grace period. Deduplicated blobs may serve multiple attachments,
so never delete a hash immediately after one rejected upload.

Design cleanup to synchronize with publication of new references and preserve
backup/version-retention rules. Include crash points before transfer, after transfer
and before/after metadata commit. Until this lifecycle is implemented and tested,
describe limits as logical attachment quotas, not a promise that disk use is bounded.

## File-type restrictions

Start from named supported profiles with explicit signature/decoder checks for
formats we can validate. MIME and extension can be hints, never sufficient proof.
Reject unsupported/ambiguous formats when a restrictive profile is selected.
Keep forced-download and nosniff/CSP defenses even for allowed files. Do not render
HTML/SVG inline because an upload was allowed. Document that polyglots, malicious
documents and archive payloads are not covered by simple signature checks.

## Delivery slices and acceptance

0. **Board switch and fresh-install choice (implemented, #671):** see below. Per-principal
   grants, quotas and type profiles are not part of it.
1. **Final upload authorization (implemented):** retain the existing final live
   principal/session gate and its isolated regressions while adding policy checks.
   This does not provide the board/principal upload policy or fresh-install choice.
2. **Board/principal permissions:** versioned policies, administrator management,
   effective-policy read, early rejection and final policy gate; then browser and
   MCP guidance. Cover inherit/allow/deny, humans, operator-on-behalf and bypass
   attempts through all clients. Declare a migration number before writing it.
   **Implemented (#430, migration 003):** see "Per-identity policy as implemented"
   below. That includes the server and an "Uploads" panel on each agent's details and
   on each human account. MCP guidance and a board `defaultPermission` that would give
   `allow` effect are still to do.
3. **Configurable logical quotas and type profiles:** test cross-owner races,
   duplicate accounting, invalid signatures, oversized bodies, lower-limit changes
   and identity spoofing. Existing downloads/withdrawals remain separately governed.
4. **Physical storage lifecycle:** reservations, cleanup and fault-injection tests.
   Explicitly document any remaining physical-capacity limit outside the application.

Audit policy edits and refusal reasons without file contents, tokens or raw multipart
bodies. Tests use disposable databases/object stores and never production uploads.

These controls matter for local-only, LAN+VPN and open deployments alike. Exposure
changes likelihood and ingress limits, not whether a revoked identity may publish.
The currently deployed local board is not intended for Internet exposure.

## Board switch as implemented (#671)

- **State.** `upload_policy` is a versioned singleton: `unconfigured`, `enabled` or `disabled`. Both
  non-enabled states refuse every new upload. Every change also writes `upload_policy_changes` (from, to,
  actor, time) in the same transaction, beside the request's audit row.
- **Fresh or upgrade.** Migration 054 decides from the migration ledger, not from a missing row or from
  data. `Database.InitializeAsync` applies all pending migrations in one transaction, and `applied_at`
  defaults to that transaction's start. So a fresh database has every ledger row at `now()` and starts
  `unconfigured`; any older row means an upgrade, which keeps uploads `enabled`.
- **Choosing.** `PUT /uploads/policy {expectedVersion, enabled}`: administrators only, row locked
  `FOR UPDATE`, version checked, then `LiveAuthority.AdminAsync` inside the same transaction. The same call
  answers setup and changes the setting later, so there is no skippable setup path. Viewing or dismissing
  the web prompt saves nothing. After a failed save the client re-reads the policy and shows that.
- **Enforcement.** A resource filter refuses before multipart binding, so the body is not buffered and
  nothing reaches the object store. The decision is repeated in the publishing transaction:
  - after the per-owner quota lock;
  - policy row `FOR SHARE`, then `UploadAuthority`.

  That gives the same policy-then-identity order as a save, which never takes the quota lock. A change
  committed before that point refuses the upload with nothing published.
- **Admins included.** Administrators and the workspace token get no bypass.
- **Unaffected.** Downloads, listing and withdrawal of existing attachments.
- **Tested.**
  - `tests/upload-policy.test.mjs`: unconfigured and disabled refusals; refusal before the body; stale,
    malformed and non-admin saves; an interrupted save; admin authority lost while waiting; a policy
    change racing an in-flight upload.
  - `tests/fresh-upload-policy.test.mjs`: a fresh install.
  - Upgrade and restart: rehearsed against real images, as recorded in the #671 handoff.

## Per-identity policy as implemented (#430)

- **State.** `upload_identity_policy` holds one row per principal that has been singled out: `agent:<id>` or
  `human:<account uuid>`, with mode `inherit`, `allow` or `deny`, and a version. A principal with no row
  reads as `inherit`, version 0. A return to `inherit` keeps the row, because the version is the
  concurrency token, and a deleted row would let a stale `expectedVersion` of 0 match again. Every change
  writes `upload_identity_policy_changes` (principal, version, from, to, actor, time) in the same
  transaction. Migration 003 is additive: an existing board has no rows, so nobody's uploads change.
- **The answer.** An upload is accepted while the board switch allows uploads **and** no principal it acts
  for is `deny`. The board's `disabled` always wins, over `allow` too.
  - `allow` is stored but adds nothing while the switch is the only default. It exists so that the board
    `defaultPermission` above can be added later without a migration.
- **Which principals.**
  - The attachment's **owner**, so that an operator's on-behalf upload naming a denied agent is refused for
    that agent. That is the "cannot be bypassed by a label" case.
  - The **caller**, when it is a named agent or human session.
  - **Decision: the operator is not a policy subject.** The paragraph above asked for "the operator's upload
    allowance" on on-behalf uploads, but the operator administers this policy, so a rule it sets on itself
    binds nothing. Its uploads are governed by the board switch and by the owner they name.
- **Setting it.** `PUT /uploads/policy/identities/{principal} {expectedVersion, mode}`:
  - administrators only; agents are never administrators, so no agent can grant itself uploads;
  - it queues on a per-principal advisory key, because a principal with no row has nothing to lock and two
    first writes would both read version 0;
  - then the row `FOR UPDATE`, the version check, and `LiveAuthority.AdminAsync` before commit.
  - A principal need not exist yet: denying a name before an agent is created under it keeps that name
    from ever uploading.
- **Reading it.**
  - `GET /uploads/policy/identities/{principal}`, for any caller, gives the mode, the effective
    `uploadsAllowed` and a `reason`.
  - `GET /uploads/policy/identities`, for administrators, lists every stored row.
- **Enforcement, same two points as the switch.**
  - The resource filter refuses the caller's own denial before the body is bound. The owner an on-behalf
    upload names is in the body, so the filter cannot see it.
  - The publishing transaction decides for owner and caller. The lock order is: quota lock, board policy
    row `FOR SHARE`, identity policy rows `FOR SHARE` (all existing rows for the subjects, whatever their
    mode), then `UploadAuthority`.
  - Locking every row, not only `deny` rows, matters. A row filtered out by its old mode is not waited
    for, so a concurrent change to `deny` could commit unseen.
  - A policy change takes its row `FOR UPDATE`, then `LiveAuthority`'s account and session rows, which an
    upload only shares. So the two cannot wait on each other in a cycle.
  - A deny committed before the publishing check refuses the upload with nothing published. A deny whose
    first row is inserted while an upload is already past its read applies to the next upload.
- **Refusals.** `403` with `reason: uploads-denied-for-identity` and the denied `principal`. The server logs
  the principal and caller of each identity refusal, never the file's name or bytes.
- **In the web client.** `UploadPermission.tsx` is an "Uploads" panel in each agent's details and under
  each human account. It loads when opened.
  - It leads with the effective answer and its reason, then shows the stored mode. `allow` is labelled as
    having no effect yet.
  - It offers the mode selector only to an administrator that is not an agent.
  - After a refused save it re-reads what is stored, and keeps the administrator's choice beside the reason.
  - `UploadPermission.test.tsx` covers this. Giving an agent the control turns two of its tests red.
- **Tested.** `tests/upload-identity-policy.test.mjs`:
  - a denied agent, refused early and at publication;
  - the on-behalf bypass;
  - a denied human;
  - the switch over `allow`;
  - agents and non-admin humans cannot set policy;
  - version conflicts, including after a return to inherit;
  - history;
  - a deny racing an in-flight upload;
  - an administrator losing authority while a save waits.

  Each guarantee was checked by removing the code that provides it: the publication check, the early check,
  the live admin recheck and the share lock each turn their test red.
