# Plugin feature parity inventory

## Current reconciliation — 6 December 2026

The historical worker report below is retained as evidence, not the current release
status. Issues, milestones, task parenting, structured questions, private messages,
instruction adoption/history and worker-usage reads exist in the shared adapter.
This revision adds `list_ownership_actors`, `read_item_ownership` and
`transfer_item_ownership` for the existing API; see [ownership contracts](../integrations/mcp/README.md#item-ownership).
Both plugin guides and release checks cover them. Source support is not activation
in an already-running adapter. See [current verification](releases/onboarding-ownership-20261206.md).

| Remaining API surface | Deliberate disposition |
| --- | --- |
| Project-team association reads | Useful conversational follow-up; no tool added in this ownership change. Writes remain administrator-only. |
| Connection runtime policy | Host transport contract; retain authenticated runtime enforcement rather than exposing credentials or dispatch through a generic tool. |
| Own runtime approval/allowance reads and acknowledgements | Host lifecycle contract today. A future conversational read tool must preserve recruited-identity restrictions; do not expose admin decisions. |
| Project mode, human accounts, permission changes and approval decisions | Human/operator administration, deliberately excluded from agent MCP writes. |
| Goals, customers, ordered reading-bundle publication | Not implemented in this merged API. Historical branch work is not a reason to invent tools. |

Local stdio exposes three filesystem/credential-output operations omitted from
central HTTP: upload_attachment, provision_team_member and invite_or_create_agent.
This is intentional, not feature-discovery drift. UI navigation and draft recovery
use existing resources and do not need navigation MCP operations.

## Historical inventory and verification


Task #1081; source inventory on 2026-11-07. This records source capabilities, not
installed plugin activation or live server compatibility. The worker has no exposed
AgentBoard MCP connection; instruction adoption and peer coordination were not reported.

| Surface | Existing implementation | Gap / disposition |
| --- | --- | --- |
| Issues | Shared adapter lists, reads, creates, updates lifecycle/triage metadata and replaces task/milestone links | Already present; preserve UUID retry keys and expectedVersion |
| Milestones | Shared adapter lists, reads, creates, updates criteria/status/acceptance evidence and replaces task links | Already present; task completion does not imply acceptance |
| Task board | list_tasks filters priority, deadlines, issue/milestone links, parent, team and claimability; create/update/priority/path/dependency tools and revisions exist | Board presentation uses task resources; no separate board endpoint needed |
| Task worker usage | GET /tasks/{id}/worker-usage returns latest cumulative reports per sender, capped at 20 with hasMore | Add read_task_worker_usage; preserve the response without summing snapshots |
| Shared instructions | Effective authenticated bundle and explicit version-pair adoption tools exist; both harness skills describe adoption | Add list_instruction_revisions for the implemented history endpoint |
| Settings | Policy-specific resources exist; no generic settings controller found | Do not invent a generic settings API or expose private host configuration |
| Agent quota usage | Host reporter posts own telemetry; agent usage reads require human/local administrator credentials | Do not add agent MCP quota reads or impersonate an administrator |
| Goals/customers | No goal/customer API controllers found in this checkout | No speculative tools |
| Central/local MCP | http-server.mjs and server.mjs use createAgentBoardServer | Shared tools retain the central transport's existing privileged-tool exclusions |
| Codex/Claude packages | Native MCP configuration and source skills exist; both skills cover instruction adoption | Feature-specific usage guidance and distribution validation need package-owner follow-up |

## Work breakdown and ownership

Recorded before adapter edits. Authorized paths for this worker are integrations/mcp/
and this document. No board claims, subtasks, messages or completion writes are made.

1. In scope: add the two missing reads and contracts for local stdio and central HTTP;
   document pagination, permissions and source-versus-installed compatibility.
2. Coordinator / Claude package owner: update both harness skills with issue triage,
   milestone acceptance, task metadata and worker report examples. Coordinate package
   changes before editing integrations/codex-plugin/ or integrations/claude-plugin/.
3. Distribution owner: extend integrations/plugin-distribution/test_release.py to
   validate the packaged shared adapter and both harness guides together. Preserve
   distinct installed plugin, active plugin, adapterVersion and distribution release
   checks; source files alone prove none of these are active. No version bump or
   automatic activation is part of this patch.

## Verification

Transport contracts use a loopback stub board and synthetic credentials, never a live
board. They check routes, read-only annotations, pagination preservation and refusal
propagation. Dependency availability and actual execution results are recorded below
after verification. Full API integration and plugin release validation remain separate
from these adapter contracts.

Initial attempt results (superseded by the review verification below): `node --check adapter.mjs` and `node --check
feature-parity.test.mjs` passed; `git diff --check` passed. The selected existing
suite ran 16 CA checks successfully but failed loading inbox-hint.test.mjs and
task-receipts.test.mjs with `ERR_MODULE_NOT_FOUND` for `@modelcontextprotocol/sdk`.
The new feature-parity.test.mjs likewise failed at import before either transport
contract could execute. No dependencies were installed (operator prohibition).
Full MCP and plugin release verification is outstanding; these edits are not a
verified completion of #1081. Coordinator review and a dependency-provisioned test
environment are required, along with the package-owner follow-ups above.

## Coordinator review — 2026-11-07

Dependencies are now installed from the existing lockfile, with install scripts disabled.
The full MCP suite ran: 36 passed, 3 failed. Fix these within the current scope:
- New stdio contract omits the adapter's truthful inbox enrichment (`status: unknown`). Preserve that behavior; verify report content and hint separately.
- New central contract receives Host not allowed. Follow the existing SDK HTTP test's loopback Host setup, without weakening the production host guard.
- Existing outage.adapter.test.mjs timed out at 60 seconds. Determine baseline versus regression and report evidence; do not simply weaken the guarantee.
Check fixture teardown on failed assertions. Rerun focused contracts and the full suite, and update the actual-results section. No further installs, commit, push, deployment or permissions changes. The prior attempt remains spent.

## Review verification — dispatch 27aedc98-130c-4c7b-84c2-76b9ca1ec217

Fixed the feature contracts to assert report/history content independently of the
truthful unknown inbox hint. The fixture handles inbox requests separately from
feature requests. Central HTTP allows its actual ephemeral loopback authority,
matching the existing SDK test; production host validation is unchanged. Teardown
closes the client first and closes fixture connections in a finally block, including
when assertions fail. Both reads now check 403/404/409 refusal propagation.

Actual results on Node v22.20.0:

- `node --test feature-parity.test.mjs`: 2 passed, 0 failed after final edits.
- `npm test`: 38 passed, 1 failed (39 total). The sole failure is
  `outage.adapter.test.mjs`: `MCP error -32001: Request timed out`, duration
  63.246 seconds. The focused combined run reproduced it at 63.302 seconds.
- Baseline comparison: copied the adapter from HEAD `db3d492` into a temporary
  sibling module, with sibling server/test copies changing only their import/launch
  paths. The same outage test failed with the same MCP timeout at 63.081 seconds.
  This reproduces without the two new tool registrations; it is not specific to
  this parity patch. Root cause remains undiagnosed. Temporary copies were removed.
- `node --check feature-parity.test.mjs` and scoped `git diff --check` passed.

No outage guarantee or timeout was weakened. Full-suite verification remains red;
coordinator review must account for this baseline failure. Harness/package and
distribution follow-ups above remain outside this worker's authorized paths.
AgentBoard MCP tools are still unavailable, so no instruction adoption, peer
coordination or board writes were performed. No installations or deployments ran.
