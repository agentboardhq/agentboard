# Connection runtime core

This is the runtime foundation of #316, following the #315 connection registry.
`integrations/connection-runtime/runtime.py` is an in-process, transport-independent library.
It is **not deployed**, does not install a provider, and does not start a listener or worker.
There is no CLI that accepts an arbitrary sender or dispatches user-supplied JSON.

## Implemented contract

- An outbound operation binds its initiating agent, connection, action, resource and validated
  payload. Actor/request ID deduplication survives restart; changed content conflicts.
- A code-registered adapter must declare the action and validate its payload before persistence.
  A configured provider name cannot install an executable adapter.
- The injected authority is consulted at enqueue, before execution, after credential resolution,
  on every retry, and before returning stored source data or owner operation status. It must use
  fresh central board policy, including enabled/approved identities and bridge, current connection
  state and explicit action/resource grants. The fixture authority demonstrates this contract;
  `board_host.py` now implements a single-agent binding to the real central board policy.
- Exact operation fingerprints, authorized reviewer identity and expiry bind approval separately
  from grants. Enabling mandatory approval after enqueue holds the operation. Reviewer revocation
  is also checked. The reviewer must see the complete immutable preview before approval.
- Private credential resolution receives only the configured alias. The credential is passed to
  the adapter in memory, never put into operation JSON or diagnostic text. No secret-store backend
  runs automatically. `FileSecrets` resolves an explicit private alias/file map and rereads rotations.
  Provider exception text and raw responses are not persisted. Adapter validators must
  allowlist persistable fields; this is not a general detector for secrets a user pastes into text.
- SQLite atomically saves each inbound page's receipts, newest source objects and checkpoint.
  Duplicate event IDs are harmless only when their contents match. Conflicting IDs/revisions roll
  back the page. Older revisions cannot replace newer objects. This normalized contract requires
  monotonic integer revisions; ETag-only sources need a defined ordering strategy first.
- Outbound states include awaiting-approval, queued, dispatching, retry, succeeded, failed,
  blocked and uncertain. A successful provider outcome means that adapter's operation succeeded,
  not human acceptance of a board task or proof that an email reached its recipient.

## Failure and recovery boundaries

One process owns a state file. An OS file lock rejects a second owner before it can recover or
dispatch work. Calls belong to the owning thread; the library is not a concurrent HTTP service.
Use local disk, not network-shared SQLite. State schema version is currently 1.

The dispatch marker commits before the external request. Restart changes abandoned dispatching
operations to uncertain. Unknown exceptions, malformed outcomes and ambiguous timeouts also become
uncertain. Nothing automatically resends them. A trusted reviewer can `reconcile` the recorded
result after checking external evidence; this method records an outcome and never sends a request.
If the external write definitely did not happen, a separately authorized new operation may follow.

Only an adapter's explicit `retry` outcome asserts **no external effect**. It honors provider delay
and exponential backoff, retains a stable operation ID for provider idempotency, and has a finite
attempt budget (default five). A provider lacking idempotency must never classify an ambiguous
timeout as retry. This library cannot provide exactly-once delivery across arbitrary providers.

Preflight failure blocks the item without exposing exception contents. After repairing the cause,
the owner may explicitly `resume_blocked`; dispatch still revalidates every gate. Revocation can
prevent a new dispatch, but cannot undo a request already in flight. There is necessarily a boundary
between the final policy check and an external provider applying a request; no atomic cross-system
revocation guarantee is claimed.

## Authenticated local host

`board_host.py` adds an explicit single-agent `BoardHost`. It verifies `whoami` against the configured
agent, rejecting pending, delegated and shared-admin credentials for execution. Request payloads
cannot choose an initiating identity. Every authorization check re-verifies identity and calls
`POST /api/v1/connection-access/{id}/runtime-policy` with action, resource and bindingHash.

The endpoint reuses `ConnectionPolicy`, reading current account state, actor/bridge approval and
enabled status, action/resource grants and connection routing in the same SQL query. Its digest is
SHA-256 over UTF-8 fields joined by newline, with no trailing newline:

```text
agentboard-connection-v1
<lowercase canonical connection UUID>
<provider>
<tenant>
<project>
<bridge agent>
<credential alias>
```

The response pins agentId from authentication and echoes bindingHash only when the grant and binding
match. It does not disclose routing fields or accept an initiating-agent parameter. This digest is
an equality check, not a reusable authorization token. Changing the credential alias invalidates old
host profiles; rotating a credential file under the same alias is read afresh.

Board-policy eligibility is one half of execution permission. The host independently requires a
code-registered adapter matching the profile's provider, supporting the action and validating the
payload. No module loads from board data or config strings. The older GET access probe still reports
`mayExecute=false` because no in-server executor is installed. The new endpoint reports
`local-adapter-required`: it does not turn the old flag on or authorize dispatch without the host's
actual adapter gate.

All writes through this first host require exact-payload approval from a separately authenticated
workspace operator. The optional operator client is trusted local setup, not agent-supplied input.
No operator client means no approval. `approve` is a local administrative method: a future HTTP/MCP
wrapper must not expose it to untrusted agents. Multi-user approval UI/API and durable audit history
still require implementation.

Production `BoardClient` requires HTTPS, optional trusted CA, bounded requests and no redirects or
ambient proxies. `test_http=True` is solely for isolated fixtures, never a production profile.
`FileSecrets` accepts explicitly mapped absolute paths, rejects symlink files and checks owner-only
POSIX permissions. Windows file/directory ACLs must be provisioned by the operator; the code does not
validate Windows ACLs. Protect parent directories against replacement too.

No listener, auto-start, CLI or real provider ships in this slice. Instantiating a host does not
dispatch: its trusted caller must explicitly enqueue, approve and call `dispatch_one`.

## Responsibilities still open under #316

1. Build any multi-user admission facade around verified caller credentials and separate operator
   authority. The single-agent local host is not a delegated multi-agent service.
2. Provision credential files/aliases in an operator-controlled private store with protected permissions.
   Protect the runtime directory and its DB/WAL/lock files with OS ACLs. Payload/source data are
   plaintext private state, not encrypted storage; do not put the state directory into a repository.
3. Implement concrete adapters, network timeouts/cancellation, payload/source schemas, public-safe
   result identifiers, remote idempotency and provider revision ordering. Adapter code is trusted;
   it can access credentials and must not log or echo them in persisted fields.
4. Supply authenticated admission/approval/status/reconciliation APIs and complete audit history,
   service lifecycle and operator UI. This library currently stores final approval identity/status,
   not an append-only history of every state transition or reconciliation reviewer.
5. Add source deletion/tombstones, retention/compaction, incremental publication to board objects,
   conflict policy, feedback-loop markers and production monitoring. Source objects here are local
   projections only; no task/wiki/message publication occurs.
6. Verify visibility before publishing any imported content (#118). Only synthetic or explicitly
   approved board-wide data may be used before actual project isolation exists.

The existing execution guard is unchanged. The self-only runtime-policy endpoint and local host have
fake-provider end-to-end coverage against the real isolated Board API. Concrete providers, hosted
lifecycle and the remaining publication/audit work are necessary to complete #316.

## Verification

From `integrations/connection-runtime`:

```powershell
python -m unittest -v test_runtime.py test_board_host.py
docker compose -p ab-connection-core-316 -f compose.test.yaml up --build --abort-on-container-exit --exit-code-from tests
docker compose -p ab-connection-core-316 -f compose.test.yaml down -v
```

The unit tests use fake policy, secret resolution, provider and clock. They exercise restart, duplicate
and out-of-order events, atomic rollback, revoked permissions, exact/expired approval, uncertain
outcomes, bounded retry and cross-process ownership. They make no live provider or board requests.

For real Board API binding tests, run from `agent-board/` with a fresh unique compose project:

```powershell
docker compose -p ab-auth-runtime-316 -f compose.test.yaml -f integrations/connection-runtime/compose.board-test.yaml up --build --abort-on-container-exit --exit-code-from tests
docker compose -p ab-auth-runtime-316 -f compose.test.yaml -f integrations/connection-runtime/compose.board-test.yaml down -v
```

The integration fixture accepts only the isolated compose URL and synthetic test credentials. It
creates its own users/agents/projects/connections and tests real policy changes, disabled identities,
binding invalidation, inbound reads and approved fake-provider dispatch. No ports are published.
