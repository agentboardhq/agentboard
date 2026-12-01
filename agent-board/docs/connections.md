# Connections registry and agent permissions

Task #315 is the first slice of #307. The board now has operator-managed connection settings at
`#connections`. This release installs **no provider adapters**: configured does not mean connected,
healthy, synchronized or authorized to contact an external system.

## Account settings

Only the workspace operator can read or mutate `/api/v1/connections`. This includes credential
aliases and account/resource mappings. Ordinary agents cannot list account settings.

Create a connection with a client UUID and version zero. Select Slack, Jira, Teamwork, GitHub,
Figma, Canva or email; these are planned provider types, not a claim that their transports ship.
Set the tenant/account ID, board project, approved bridge agent and an explicit resource allowlist.
The credential field is only an opaque lowercase alias, never a credential value or file path.
Local file-secret resolution is available in the runtime host; OAuth registration/refresh/revocation
and real provider adapter installation remain unfinished.
No network call happens when settings are saved.

Account identity (provider, tenant, project, bridge) is immutable. Create a new connection when
changing it, so future source mappings cannot accidentally move to another tenant.
Name, alias, resource list, grants and state may be edited using the current expectedVersion;
stale updates return 409. Retrying the same UUID and identical current settings returns the existing
row; different settings return 409. Listing uses UUID cursors and explicit hasMore.

Configured makes grants eligible for a future adapter; paused and revoked disable all grants.
Revoked means **locally revoked**, not provider credential revocation. The operator must revoke
the provider credential in that provider separately. Explicitly returning to configured revalidates
the bridge and granted agents. No destructive delete endpoint exists.

## Per-agent permissions

Default is deny. Each connection has zero or more grants:
- one verified agent ID;
- explicit actions: read, create, update, delete (task/issue operations);
- explicit provider resource IDs, a subset of the connection allowlist.

A read grant does not imply create/update/delete. A grant for project/channel A does not grant B.
A bridge agent is a transport identity, not a grant to act on behalf of every agent. It needs its
own grant for work it initiates. The operator's ability to configure accounts is not itself an
initiating-agent grant. Delegated read-only subtokens cannot acquire provider operation authority.

`GET /api/v1/connection-access/{id}?action=read&resource=C001` checks **only the caller**.
It returns configurationAllows, mayExecute and a reason, never account details or credential aliases.
It reads current grants and current enabled/approved identities from the database. Pausing,
revoking, removing the grant or disabling the bridge/initiator makes eligibility false.
Unknown and ungranted connections both report not-granted.

In this registry-only release, **mayExecute is always false**. A matching grant reports
adapter-not-installed. Provider implementations must use the central ConnectionPolicy and add
a verified adapter capability gate; they must not treat configurationAllows as permission to execute.

## Requirements for the delivery layer (#307)

Before implementing provider operations:
1. Bind the initiating identity from authenticated context; reject caller-supplied identity spoofing.
2. Check action, connection and resource scope before reading or returning provider data.
3. Revalidate grants immediately before each queued delivery, including after retries/restarts.
   A grant snapshot in an old queued item is not continuing authorization.
4. Define transaction/dispatch boundaries: revocation prevents new dispatch, but cannot undo a
   provider request already in flight. Record that distinction honestly.
5. Restrict the provider's own OAuth/token scopes too. Board grants cannot make a provider token
   more privileged. Narrow provider responses to allowed resources before persisting/returning data.
6. Carry exact payload/destination approvals separately from permission grants. A grant allows an
   operation class; it does not satisfy email intake's always-approve mode (#314).
7. Preserve source revisions, inbound checkpoints, delivery idempotency, retry/backoff, outbox
   state and conflict/loop handling. These mechanisms are not implemented by this registry.
8. Consider imported-content visibility: general board data is still shared (#118). A denied agent
   must not gain forbidden provider information merely because another agent imported it into a
   broadly readable task. Until access isolation exists, only synthetic or explicitly board-wide data.

No migration changes the existing task/claim permissions. Connection grants govern future
provider operations and do not claim to solve general board project isolation.

## API example (synthetic data)

```json
{
  "id": "b1c7bb9d-1275-4e8d-b705-706e6b836f00",
  "expectedVersion": 0,
  "name": "Demo Slack",
  "provider": "slack",
  "tenant": "T001",
  "project": "agentboard",
  "bridgeAgent": "slack-bridge",
  "credentialRef": "slack-demo",
  "resources": ["C001", "C002"],
  "state": "configured",
  "grants": [
    {"agent": "triage-agent", "actions": ["read", "create"], "resources": ["C001"]}
  ]
}
```

IDs must name existing projects and approved agents. Unknown JSON fields (including attempted
credential-value fields), wildcard resources, duplicate grants and resources outside the account
allowlist are rejected. The list/read/settings endpoints are operator-only; the access probe is
authenticated and self-only. Existing request-level audit records the operator action/status;
a field-by-field configuration history is not yet implemented.

## Runtime core follow-up

A tested durable core and authenticated local host now live in integrations/connection-runtime;
see [runtime contract](connection-runtime.md). They provide queue/approval/retry/recovery, inbound
projection primitives, real board-policy binding and explicit private file-secret resolution.
Concrete providers and hosted lifecycle remain open under #316. The existing GET access probe's
mayExecute=false guard is unchanged; the new runtime-policy contract is described below.

### Authenticated external runtime binding

`POST /api/v1/connection-access/{id}/runtime-policy` checks the authenticated full agent's current
grant plus a SHA-256 connection-profile binding. Input contains only action, resource and bindingHash;
unknown fields (including an attempted agentId) are rejected. The response contains protocolVersion=1,
verified agentId, configurationAllows, a matching bindingHash only when allowed, and
executionAuthority=local-adapter-required. It never returns account routing or credential aliases.
Unknown, ungranted and mismatched profiles all deny. Delegated/pending credentials cannot call it.

The external local host combines that fresh board decision with its independently code-installed
adapter/provider/action/schema checks and mandatory operator approval for writes. The older GET
probe still reports mayExecute=false for this registry-only server: no server executor or provider
has been installed. A configuration grant alone is never an execution decision. See the runtime
contract for profile hashing, private credential files, trust boundaries and remaining #316 work.
