# Agent recruitment and HR team plans

Implemented by tasks #322 and #345. Schema migration: 037_agent_provisioning.sql.
These endpoints are available after deploying this revision; writing the code does not activate a recruiter or start a worker.

## Operator workflow

1. In **Agents**, expand **Recruitment allowance** for the intended recruiting agent.
2. Select **Can invite/create agents** and explicitly list allowed project IDs, team IDs, role names and modes (`invite`, `direct`). Set the lifetime invite quota (1–100), maximum invite lifetime and optional policy expiry. Save.
3. In **Agent teams · HR**, choose that recruiter and propose an immutable team plan. Record the objective and member identities, roles, project/team, runtime/model, host/workspace, responsibilities and bounded turn/time budgets. Consider reusing roster members before recruiting more.
4. Review and approve the exact plan. Changes require a new plan ID and fresh approval. Cancelling stops future plan provisioning and revokes its open invites; it does not silently disable already-created agents.
5. Ask the recruiting agent to provision the approved members. Configure its MCP adapter's **BOARD_PROVISION_DIR** as an explicitly private writable directory first. Container installations need a separate protected bind mount. Never use the public uploads directory.
6. A trusted bootstrapper consumes the private credential response. Invite mode uses the existing `POST /invites/redeem` route with the fixed agent ID; direct mode has already created a pending identity. Verify `whoami`, then approve that identity in **Agents**.
7. After approval, the recruited agent reads its own bootstrap manifest and performs the locally authorized setup/readiness checks. The board does not start a process or install startup services. Report readiness and later activity as self-reported evidence.
8. Use **Agents → Retire** to revoke a recruit while retaining its history. Stop any host process separately through the runtime owner; revoking a board token is not an OS process kill.

The checkbox is not read-only subtoken delegation. Recruits receive no onward recruiting allowance, no shared admin token and no inherited external-connection grants or secrets. Their owner comes from the recruiting agent, not a caller-supplied owner.

**Current boundary:** projects and roles organise; they do not hide board data. New recruits are pending with no ordinary board access until a human approves them. That approval currently grants the normal shared-board access; restricted project readers depend on #118. Unsupported privilege fields are rejected rather than treated as implemented access restrictions.

## Policy and retries

- `GET /provisioning/policy/{agentId}`: operator or that agent only. Also included in approved, non-delegated `whoami.provisioning`.
- `PUT /provisioning/policy/{agentId}`: operator only, `{expectedVersion, policy}`. Absent policy means default deny. Optimistic version conflicts return 409.
- A policy lists `mayCreateAgents, projects, teams, roles, modes, maxAgents, maxInviteMinutes, expiresAt`.
- Every policy replacement revokes all unredeemed invites from that recruiter. Existing agent identities remain unchanged. Disabling stays possible when a team was archived or the old policy expired.
- The quota is lifetime **invite issuance**, including direct setup and failed/expired/revoked invitations. It does not reset when the policy is toggled. Operators can explicitly raise it within the supported bound.
- Creation and redemption both recheck the active approved recruiter and current allowance under database locks. Invites pin the policy version, owner, requested agent ID and assignments.
- `POST /provisioning/requests` requires a recruiting agent's own full credential. Body: `{requestId, agentId, purpose, project, team, role, mode, expiresInMinutes}`.
- Reuse the UUID for an identical retry. A changed body is 409; a successful retry returns the existing public invite/agent ID but **never replays a secret**. This prevents duplicate enrollment but does not promise recoverable delivery.
- `DELETE /provisioning/requests/{inviteId}` revokes only an outstanding invite belonging to the caller (or any such invite for an operator).
- Lost delivery: inspect request status first. A lost invite must be revoked/replaced; a lost agent token requires operator-controlled rotation. Never blindly rerun under a new UUID.
- `GET /provisioning/requests` returns at most 500 newest request records, no credentials. Runtime reports return at most 200 newest entries; the UI labels retained records rather than promising complete unlimited history.

## HR API and adapter manifest v1

- `POST /provisioning/plans`: an enabled recruiter proposes its own plan.
- `POST /provisioning/plans/for/{agentId}`: operator proposes for that recruiter; the durable event records the actual operator actor.
- `GET /provisioning/plans`: creator or operator, at most 200 newest plans.
- `POST /provisioning/plans/{id}/decision`: operator only, `{decision:"approve"|"cancel"}`.
- `POST /provisioning/plans/{id}/members/{agentId}`: the creator executes one approved member. Existing members are retained without credential or permission mutation. New members reuse the policy-backed invitation flow.
- Plans are immutable `{id,title,objective,maxTeamTurns,members}`; member identities and request IDs must be unique, at most 12 members, and the sum of member turn limits must fit the team limit.
- New identity approval and plan approval are separate. Neither is host execution permission.

An approved recruited identity calls `GET /provisioning/bootstrap`:

```json
{
  "schemaVersion": 1,
  "planId": "immutable-plan-uuid",
  "member": {
    "requestId": "stable-recruitment-uuid",
    "agentId": "feature-implementer",
    "purpose": "Implement the approved task",
    "project": "agentboard",
    "team": "agentboard",
    "role": "implementer",
    "mode": "direct",
    "expiresInMinutes": 60,
    "reuseExisting": false,
    "runtime": "antigravity",
    "model": "operator-selected-model",
    "host": "operator-selected-host",
    "worktree": "operator-selected-workspace",
    "maxTurns": 3,
    "timeoutSeconds": 600,
    "startup": false,
    "responsibilities": "Implement and return verification evidence"
  },
  "notice": "Host authorization and budget enforcement remain local."
}
```

Runtime/model/host/worktree are desired configuration, not verified availability or an executable command. The runtime must match these against its locally authorized configuration. Never execute an arbitrary path/command taken from the manifest. The Gemma/Antigravity adapter is separate work (#346/#347); no SDK capability is inferred by accepting its name in a plan.

The local runner must bind the entire approved manifest, including runtime/model, workspace and budget, into its durable dispatch identity and reject changes on resume. It must use accurate harness metadata instead of the inherited Codex label. It must enforce turn/time limits itself and keep credentials and state separate for each identity. Budget reservations across simultaneous agents are **not implemented by this board API**; plan totals are admission checks, not a runtime token meter.

`POST /provisioning/runtime-report` accepts only `{state,detail}` from that recruited full identity, where state is configuring/ready/running/failed/paused. Pending or delegated credentials cannot report. No target identity is accepted. Reports are labelled `agent-self-report`; stale running observations do not establish current process liveness. Detail must contain no credentials, private reasoning or sensitive command arguments.

Runtime bootstrap/reporting requires a still-approved plan. Cancellation does not stop an existing OS process; the runner must also obey local stop policy. No automatic startup is accepted in v1.

## MCP private bootstrap

Tools: read_recruitment_allowance, propose_agent_team, list_agent_team_plans, list_recruitment_requests, invite_or_create_agent, provision_team_member, revoke_recruitment_invite, read_agent_bootstrap, report_agent_runtime.

`invite_or_create_agent` and `provision_team_member` require BOARD_PROVISION_DIR. They reserve a new file with exclusive creation **before** minting, write the response there and return only its path and recovery guidance. Existing files are never overwritten. On POSIX the directory must be owned by the adapter user with mode 0700 and output files are 0600. On Windows the operator must provision appropriate NTFS ACLs for the directory and parent path; Node's mode bits do not establish that protection.

A direct response file contains `{id,agent:{id,description,token,notice},mode:"direct"}`.
An invite response file contains `{id,token,agentId,mode:"invite"}`.
An idempotent replay contains public IDs, `replay:true` and no secret.
Read these with a trusted bootstrapper, never by pasting their content into a model transcript or board message.

Neither file creation nor a pending identity is a completed worker setup. Plugin downloads, host installation, private env creation, process startup, readiness tests and stopping processes belong to the authorized host adapter.

## Verification and known limits

Focused HTTP integration tests cover default denial, self-grant refusal, strict payloads, fixed identities, pending approval, grant non-inheritance, policy/parent revocation, concurrent quotas, retries, team approval, bootstrap identity, resource admission and cancellation.
The real MCP smoke test verifies private file mode, no token in tool output and no overwrite on retry.
UI tests cover operator approval and allowance conflict handling.

The first UI regression run exposed an unsupported-policy response crash; the fallback now keeps the existing Agents screen usable. Run frontend tests with the worker assets available at the expected relative path (the frontend build stage alone omits those fixtures).

No provider-specific runtime is installed by this change. Host readiness/pause/retirement still requires the runtime integration; #118 project isolation and per-session bootstrap binding #289 remain separate unfinished dependencies.

Validated during implementation: full API suite 165 passed / 1 existing opt-in rate-limit skip / 0 failed; final focused provisioning suite 9/9 (including the later cross-plan request binding); UI suite 168/168; real MCP private-bootstrap smoke passed against the final API build. Earlier failures were corrected: UI fallback for unsupported policy responses, existing identity assertions for the new default-deny field, and a test fixture using the wrong team-archive route. No live deployment was performed.
