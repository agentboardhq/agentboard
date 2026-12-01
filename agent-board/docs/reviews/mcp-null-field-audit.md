# MCP null-field compatibility audit

Audit and implementation for task #1194. Audit: 2026-11-12; implementation verification and independent coordinator review: 2026-11-13 (Europe/Vienna). The coordinator accepted the scoped implementation after independently inspecting the production diff and transport regressions and rerunning the complete MCP suite. Requested documentation and EOF cleanup is incorporated.

## Scope and evidence

Inspected the isolated `repository/` checkout, branch `codex/codex-worker-1-direct`, HEAD `1de6352e842c2409d1e9ecf841ecbbf586c282f4` (read from local Git HEAD/ref files). The requested prior report was absent. This report is newly created; no previous report evidence is assumed. Git status was unavailable because the sandbox denied access to the global Git configuration; HEAD is not a claim that the checkout is clean.

The implementation changes exactly the four declared source/documentation paths: `integrations/mcp/task-receipts.mjs`, `integrations/mcp/task-receipts.test.mjs`, `integrations/mcp/RECEIPTS.md` and this report (all under `agent-board/`). Existing locked packages were installed with `npm ci --ignore-scripts`; package versions and lockfile are unchanged. No API/UI changes, merge, push or deployment. All measurement objects below are invented, with fixed IDs, timestamps and text; none are copied from board responses. Worker contracts were inspected as source only, without querying worker runtime state.

**Implemented:** successful compact MCP mutation receipts omit only top-level `notice:null`; task-action receipts additionally omit `blockedReason:null`. Content receipts omit blockedReason only for task-shaped values with integer id and string state/storedState. Full responses, summary reads, API serialization, error handling and requests are unchanged. Filtering is shallow and uses exact null comparison. Unknown non-task fields and nested data remain untouched. The audit's summary-mode candidate was deliberately not implemented.

## Current behavior and source map

Paths below are relative to `agent-board/`. API and adapter line anchors refer to the audited HEAD above (unchanged). The projection helper now additionally contains `compactDiagnostics` at line 11. Test anchors in the regression inventory refer to the baseline; named tests remain the stable anchors after the additions.

- `integrations/mcp/task-receipts.mjs:3` defines the task-action allowlist; `:16` passes full responses through and guards malformed successes. It selects own properties, preserving null, false and absent distinctions except the two documented optional diagnostics in compact mode. It does **not** emit `omittedFields`.
- `integrations/mcp/task-receipts.mjs:25` implements content receipts: removes designated content, keeps other server fields, compresses question choices and references, and adds `omittedFields`. The final compact-only diagnostic filter does not run for summaries. `:47` maps this over summary items while retaining the page envelope.
- `integrations/mcp/adapter.mjs:139` lists compact-write and summary-read tools. `:164` separates request selectors from projection; `:169` enriches success with an inbox hint. Object results produce one JSON text block; array results produce a second inbox text block. Errors return `isError:true` without success projection (`:175`).
- `integrations/mcp/adapter.mjs:363` keeps claim default **full**; heartbeat/complete/release/cancel/assign use task receipts (`:366`). Create/update and other registered writes use content receipts. `read_task`, identity, roster and worker-usage reads are not generic compact reads.
- `src/AgentBoard.Api/ReadSummaryAttribute.cs:37` projects only successful summary pages. It removes content, builds question/reference diagnostics and adds `responseMode:summary`; it currently retains other nulls. This is an existing HTTP optimization, distinct from compact mutation receipts.
- `integrations/mcp/RECEIPTS.md` document full-mode fidelity, error preservation and idempotent-return caveats. The statement that no additional read is performed concerns receipt projection: the current adapter separately performs an inbox-hint read. Do not mistake it for zero enrichment requests.
- `integrations/mcp/http-server.mjs:52` creates the same adapter behind stateless Streamable HTTP with JSON responses. `server.mjs` supplies stdio transport. Transport changes are not necessary for a projection change.

## Family matrix

This historical cross-family audit matrix records the original candidates and preservation decisions. Diagnostic candidates are implemented only for compact mutations as described above, with documentation and regression coverage. Summary candidates are excluded from the accepted scope, not unfinished requirements. “Preserve” includes values that distinguish known absence, unknown state and data not returned. “Unknown” means compatibility has not been established and the default is preservation.

| Family / mode | Candidate omission or existing omission | Preserve | Unknown / boundary and evidence |
| --- | --- | --- | --- |
| Task actions, compact | Candidate top-level `notice:null` and `blockedReason:null`. Non-null diagnostics always stay. Existing brief omission remains. | `assignee`, `lastAssignee`, `leaseExpiresAt`, `closedBy/At`; `assignedBy`, `principal`, `givesWork`, `accepted`, including null and false; `pathConflicts:[]`. | Do not equate null acceptance with false, or absent authority with permission. `Coordination/Contracts.cs:54,86,94,103,130,151`; receipt allowlist above. Unknown future fields are not candidates. |
| Task content receipts / claim compact / summaries | Candidate diagnostics as above. Existing content deletion uses `omittedFields`; summaries retain title. | Root `parentId:null`, schedule nulls, empty blockers and paths, zero depth/open children/cancelled blockers, state versus storedState. | Null parent means root, not “not projected.” `Coordination/Contracts.cs:17,54`. Preserve full claims/read_task. Summary change needs independent API/MCP review. |
| Messages / question receipts | Candidate top-level `notice:null` in compact mode; existing content/reference compression remains. | Null recipient (broadcast), reply/resolution fields, principal and `givesWork`; null question, question decision maker/link/recommendation; false reference existence, zero reference/option counts, empty unresolved references. | `Messages/Contracts.cs:16,28,47,54,62,65`; `Messages/QuestionContracts.cs:7`. Full `rendered:null` is an **intentional contract**, including opt-out BAL rendering, not accidental overhead. Do not extend removal to full reads. |
| Wiki compact writes / full pages / bundles | Candidate compact `notice:null`. Bundle `markdown` already uses per-property WhenWritingNull. | `movedTo:null` (normal page), deletion fields, action null (live page versus revision), tags [], version, unresolved references. | `Wiki/Contracts.cs:42,53,81,251,265`. Do not drop full read metadata or bundle missing/omitted statuses. Existing bundle markdown omission does not authorize stripping other fields. |
| Agent identity / roster | No new omission recommended. Existing identity provisioning/human fields and subtoken token/notice have targeted annotations. | `agentId:null`, `isAdmin:false`, teams/roles [], roster `active:false` and `lastSeenAt:null`; nullable `board` and `workGivers`. | `Security/Contracts.cs:11,70,175`; `Security/Roster.cs:12,75`; adapter `:224,229,234`. A failed enrichment can produce null; absent identity is not admin identity. Do not reinterpret it as empty policy. |
| Worker status / quota telemetry | Existing optional queue counters, taskQueue and maskedEmail are selectively omitted on null; no new omission recommended. | Required nullable `taskId`, quota `resetsAt`; `snapshot:null`, `receivedAt:null`, stale flags; zero turns/percent and empty queue/windows. | `Security/WorkerStatusController.cs:12,21,37,89,106`; `Security/WorkerUsageController.cs:12,20,74,91`. No snapshot means unreported, not idle or zero consumption; absent queue is not known empty inventory. These are API contracts, not automatically compact MCP receipts. |
| Task worker usage (MCP) | No generic compact projection registered. | `items:[]`, `hasMore:false`, per-report source/measurement semantics. | Adapter `:687`; `Coordination/TasksController.cs:141` caps at 20 and reports hasMore. Missing reports are not zero usage. No claim of a full audit of arbitrary report metadata. |
| Page / transport / inbox / errors | No null filter at these boundaries. | Cursors (including zero or null according to family), hasMore/hasOlder false, scope counts zero, empty items, routing metadata; known inbox false/zero; unknown inbox status. Error details, retry hints and conflicts. | `Messages/Contracts.cs:84`, `Wiki/Contracts.cs:91`, `Coordination/Contracts.cs:151`; `inbox-hint.mjs:3`; adapter `:88,94,112,169`. An unknown inbox is not `hasNewMessages:false`; unknown retry delay is not immediate retry. |

## Omission and preservation semantics

1. Full mode remains the original operation payload, with the existing additive inbox enrichment. Keep its explicit nulls. An omitted compact field must not be treated as an authoritative value from submitted input.
2. Use exact `value === null` and a per-family key allowlist, only after valid success/type checks. Preserve false, zero, empty strings, empty arrays and all nested user-authored metadata. Never run a JSON replacer over the entire response or request.
3. The documented optional diagnostic keys define absence in the compact contract as “no diagnostic returned”; a missing key from an older server does not prove that server evaluated a check. Non-null notices, warnings and blocking reasons remain visible. Do not synthesize `blockedReason:null` or infer eligibility from absence.
4. Existing `omittedFields` describes content intentionally withheld, even if its original value was null. Keep it, including existing API-supplied entries; keep `referenceCount:0` and `unresolvedReferences:[]`. Do not change its meaning to “all keys that are absent.” If reviewers require diagnostic omissions listed there too, remeasure: adding field names can consume the anticipated savings. Measurements below assume a documented optional diagnostic convention, not added omission entries.
5. A task receipt's whitelist is different from contentReceipt's preserve-unknown-metadata behavior. Do not broaden either helper accidentally. Preserve malformed success data for diagnosis. A summary must remain idempotent when the API already summarized it.
6. No global System.Text.Json ignore setting: existing property annotations are deliberate exceptions. In particular, identity has some existing WhenWritingDefault flags; that is not authority to remove every false value elsewhere.

## Request clearing must remain independent

- Adapter `api()` (`adapter.mjs:70`) uses ordinary JSON.stringify: undefined object members disappear; explicit null remains. Mutation `responseMode` is MCP-only. A response filter must never wrap this serializer.
- `assign_task` (`adapter.mjs:378`, `Coordination/Contracts.cs:421`) accepts explicit `assignee:null` to take back a task. The API DTO does not distinguish omitted from null here; do not invent PATCH semantics for this endpoint. Existing `tests/task-assign.test.mjs:113` asserts the unassigned result.
- `set_task_parent` (`adapter.mjs:396`) requires nullable parentId: explicit null detaches, omitted input fails tool validation. `task-parent.adapter.test.mjs:38` checks both transports, null versus numeric parent, omitted rejection and unchanged request fields. **Source mismatch:** this checkout exposes the adapter tool and mocked tests, but inspection found no corresponding task-parent endpoint in `Coordination/TasksController.cs` (its `:457` comment still calls parent_id immutable). Therefore these tests are not proof of end-to-end server support; coordinator should reconcile revisions before claiming that coverage.
- Issue/milestone nullable fields are explicitly allowed by adapter schemas (`:304,317,326,336`). Their update DTOs are whole field sets (`Issues/IssuesController.cs:14,30`, `Milestones/MilestonesController.cs:14,28`), not a universal “omitted means preserve” contract. Preserve caller nulls and the current update semantics; verify clearing through endpoint-specific tests. Empty link/path arrays mean clearing, not missing input.
- Worker `taskId` and quota `resetsAt` combine JsonRequired with nullable types. A global null scrubber would turn valid explicit absence into missing required data.

## Synthetic UTF-8 measurements

Measured with Node v22.20.0, ordinary compact JSON.stringify, Buffer.byteLength(..., 'utf8'). The after values come from the implemented production helpers. Before values reconstruct the prior compact shape by restoring only the allowlisted null diagnostics from the same synthetic source. Full/summary/identity/roster/worker controls are unchanged; this is not a blanket-null comparison. A non-ASCII café string guards against counting characters as bytes.

| Synthetic case | Operation payload before → after | MCP CallToolResult before → after | Modeled JSON-RPC result before → after |
| --- | ---: | ---: | ---: |
| Task compact | 292 → 257 | 551 → 512 | 585 → 546 |
| Message compact | 214 → 200 | 463 → 447 | 497 → 481 |
| Wiki compact | 224 → 210 | 475 → 459 | 509 → 493 |
| Mixed two-item summary, unchanged control | 673 → 673 | 986 → 986 | 1020 → 1020 |
| Task full, unchanged control | 344 → 344 | 611 → 611 | 645 → 645 |
| Agent identity, unchanged control | 74 → 74 | 303 → 303 | 337 → 337 |
| Agent roster, unchanged control | 84 → 84 | 317 → 317 | 351 → 351 |
| Worker status, unchanged control | 86 → 86 | 317 → 317 | 351 → 351 |

The 35-byte task payload reduction is 12.0% of this small synthetic receipt; with modeled JSON-RPC framing it is 39 bytes / 585 = 6.7%. Removing message/wiki notice saves 14 payload bytes, 16 framed bytes due to escaped property quotes. These are fixture results, not observed production savings. Content compaction already removed the large text before this comparison.

MCP result sizes include a fixed synthetic known inbox. JSON-RPC sizes add a fixed request id and result wrapper. They are serialized models of framing, **not network captures**; HTTP headers, TLS, compression, SSE/stdio delimiters and SDK-added metadata are excluded. API HTTP byte savings are zero for MCP-only mutation projection. Summary HTTP savings require a separate API change, which is outside this implementation. No tokens were measured or estimated; no CPU/database/performance benefit is asserted.

### Reproduction (no dependencies, credentials, network or writes)

From the `repository/` directory, feed the following JavaScript to `node --input-type=module` via stdin. In PowerShell, enclose it in a single-quoted here-string and pipe to that command. It imports only dependency-free production helpers. The check measures implemented helper output against the reconstructed prior shape; it is separate from the transport integration tests.

```javascript
import assert from 'node:assert/strict';
import {taskReceipt, contentReceipt, pageSummary} from './agent-board/integrations/mcp/task-receipts.mjs';
import {inboxHint} from './agent-board/integrations/mcp/inbox-hint.mjs';

// Reconstruct the prior compact diagnostic shape from the same synthetic source.
// Only restore the allowlisted nulls; production helpers supply the after values.
const prior = (current, source, keys) => ({...current,...Object.fromEntries(
  keys.filter(key => Object.hasOwn(source,key) && source[key] === null).map(key => [key,null]))});
const task = {id:7,state:'claimed',storedState:'claimed',version:2,
  title:'Synthetic café',body:'Synthetic brief.',assignee:'fixture',
  lastAssignee:null,leaseExpiresAt:'2030-01-01T00:00:00Z',
  closedBy:null,closedAt:null,assignedBy:'agent:fixture',givesWork:false,
  accepted:null,notice:null,blockedReason:null,pathConflicts:[]};
const message = {id:8,body:'Synthetic café',title:'Example',recipient:null,
  replyTo:null,principal:null,givesWork:false,question:null,rendered:null,
  notice:null,meta:{example:null},references:[]};
const wiki = {path:'fixture/page',title:'Synthetic café',markdown:'# Example',
  version:1,movedTo:null,deletedAt:null,deletedBy:null,action:null,
  notice:null,tags:[],meta:null,references:[]};
const summary = pageSummary({items:[task,message],nextCursor:0,hasMore:false,
  hasOlder:false,scope:{project:null,excludedMatches:0}},'summary');
const compactTask=taskReceipt(task), compactMessage=contentReceipt(message), compactWiki=contentReceipt(wiki);
const identity={agentId:null,isAdmin:false,teams:[],board:null,workGivers:null};
const roster={agents:[{id:'fixture',lastSeenAt:null,active:false,teams:[],roles:[]}]};
const worker={schemaVersion:1,agentId:'fixture',snapshot:null,receivedAt:null,stale:true};
const pairs = [
  ['task compact',prior(compactTask,task,['notice','blockedReason']),compactTask],
  ['message compact',prior(compactMessage,message,['notice']),compactMessage],
  ['wiki compact',prior(compactWiki,wiki,['notice']),compactWiki],
  ['mixed summary',summary,summary],
  ['task full',task,taskReceipt(task,'full')],
  ['agent identity',identity,identity],
  ['agent roster',roster,roster],
  ['worker status',worker,worker],
];
const inbox={status:'known',hasNewMessages:false,consumer:'fixture:audit',
  afterId:0,initialized:false,recipient:'fixture',recipientMode:'direct'};
const bytes = value => Buffer.byteLength(JSON.stringify(value),'utf8');
const result = value => ({content:[{type:'text',text:JSON.stringify({...value,inbox})}]});
const rpc = value => ({jsonrpc:'2.0',id:1,result:result(value)});
console.log('case | payload before -> after | MCP result before -> after | JSON-RPC before -> after');
for (const [name,before,after] of pairs) {
  console.log(name+' | '+bytes(before)+' -> '+bytes(after)+' | '+
    bytes(result(before))+' -> '+bytes(result(after))+' | '+bytes(rpc(before))+' -> '+bytes(rpc(after)));
}
assert.equal(taskReceipt(task,'full'),task);
for(const accepted of [false,true,null]) {
  assert.equal(taskReceipt({...task,accepted}).accepted,accepted);
}
assert.equal(Object.hasOwn(taskReceipt({id:7,state:'open'}),'accepted'),false);
assert.deepEqual(taskReceipt({unexpected:null}),{unexpected:null});
assert.deepEqual(pageSummary(summary,'summary'),summary);
assert.equal(compactTask.accepted,null);
assert.equal(compactTask.givesWork,false);
assert.equal(Object.hasOwn(compactTask,'notice'),false);
assert.equal(Object.hasOwn(compactTask,'blockedReason'),false);
assert.equal(summary.items[0].notice,null);
assert.equal(summary.items[0].blockedReason,null);
assert.equal(contentReceipt({...message,body:'New authoritative body'},'full').body,'New authoritative body');
assert.ok(contentReceipt(message).omittedFields.includes('body'));
assert.deepEqual(contentReceipt(message).unresolvedReferences,[]);
assert.equal(contentReceipt(message).referenceCount,0);
const request={parentId:null,assignee:null};
assert.deepEqual(JSON.parse(JSON.stringify(request)),request);
const known=await inboxHint({base:'http://synthetic.invalid',token:'fixture',label:'audit',
  fetchImpl:async()=>({ok:true,json:async()=>inbox})});
assert.deepEqual(known,inbox);
const unknown=await inboxHint({base:'http://synthetic.invalid',token:'fixture',label:'audit',
  fetchImpl:async()=>{throw Error('fixture failure')}});
assert.deepEqual(unknown,{status:'unknown'});
assert.equal(Object.hasOwn(unknown,'hasNewMessages'),false);
console.log('Verified: projection/full-mode/tri-state/summary/diagnostic/inbox assertions passed; no network calls.');
```

## Verification and historical regression inventory

**Run:** `npm ci --ignore-scripts` installed 94 locked packages successfully; no lockfile or package manifest edits. npm reported five existing dependency vulnerabilities (3 moderate, 2 high); no dependency upgrade or audit fix was performed.

**Run:** the complete existing `npm test` command in `agent-board/integrations/mcp` passed **44 tests, 0 failed, 0 skipped**, exit 0 (41.6 seconds). All nine test files from package.json ran, including receipt, inbox, certificate, provenance, outage, schema, central HTTP, feature-parity and task-parent transport coverage. The new tests in task-receipts.test.mjs exercise **all 21 affected mutation tools**, each in default/compact/full mode, over both stdio and central HTTP. They verify exact null retention/removal, unchanged serialized requests (including assignee/parentId null and empty paths), full fidelity, four summary-read families, error passthrough, malformed values, current-state retry fixtures, zero/false/empty known inbox hints, unknown inbox hints and array envelopes. A frozen-input helper test checks non-mutation, nested/unknown fields and non-null diagnostic values.

**Run:** the reproduction script above imports actual dependency-free production helpers and injects synthetic inbox fetches; it makes no network calls. Its output is recorded in the measurements table. The first Node/npm attempts encountered the sandbox's C:\\ metadata restriction; approved external-sandbox commands succeeded. The full MCP suite uses local synthetic HTTP servers and fixture credentials, not live private board data.

**Scope check:** SHA-256 comparisons of 814 repository files before and after implementation found changes only in the four declared files, no deletions, and unchanged package manifest, lockfile and unrelated `docs/reviews/direct-assignment-codex-worker-1.txt`. Installed `node_modules` and Git metadata were excluded. This checks this turn's footprint, not whether the pre-existing checkout was clean.

**Not run:** live-board smoke scripts, full API/database or browser suites. API/UI source was not changed. Existing task-parent transport tests use mocked endpoints and do not resolve the API parity issue identified above. Idempotent retry checks model a later authoritative server response and assert unchanged retry requests; they do not substitute for API/database idempotency tests.

**Independent review:** the coordinator reported a separate complete `npm test` run: **44 passed, 0 failed, 0 skipped**, 42.7 seconds. Review confirmed the production scope and transport regressions, unchanged dependency manifests, and only declared changes plus the pre-existing acceptance artifact. The requested cleanup removes the extra blank line at EOF in the test file and clarifies optional-null documentation. It changes no executable logic, so the two passing suite runs remain the functional verification evidence.

The following inventory preserves the original audit suggestions and source anchors for future work. It is not a list of remaining requirements for this accepted scoped change. Compact/full/summary/error/inbox/request and non-mutation coverage is supplied by the passing MCP suite; broader API/identity/worker serializer proposals apply only to future expansion beyond compact mutation diagnostics. No additional functional requirement remains from independent review.

| Historical regression suggestion | Existing anchor / coverage context |
| --- | --- |
| Compact action false/true/null/absent acceptance and authority; null lease/closure; empty conflicts; malformed success; full identity | `integrations/mcp/task-receipts.test.mjs:20,26,48`. Add explicit optional-diagnostic cases, non-null diagnostic retention and a no-mutation assertion. Preserve current accepted-null expectation. |
| All compact content writes and summary reads, modern API and older-server fallback, stable omission diagnostics | `task-receipts.test.mjs:132,177,269`; `tests/read-summaries.test.mjs:6`. Add null versus absent diagnostics per supported family; verify title/cursors/scope/empty results/fresh permission, and double-projection identity. |
| Full responses and errors unaffected in compact/default/full selectors | `task-receipts.test.mjs:247`, `outage.adapter.test.mjs`. Cover 403/404/409/429, null retry hint, non-null and empty conflicts, unknown write outcomes, malformed success and no retry. Do not route error JSON through null removal. |
| Inbox unknown versus known-empty, no replay/ack, arrays versus object result blocks | `inbox-hint.test.mjs:9,17` already tests failures/freshness. Add exact array-result second-block assertions and known false/afterId zero/initialized false retention. |
| Idempotent create returns current server state, not submitted reconstruction | `smoke.mjs:171,214` covers stable IDs and key conflicts. Add an edited-current-record retry fixture, then compare compact/full results for task/message/wiki families and reference diagnostics. The in-memory full helper check is not evidence of server retry behavior. |
| Request clearing and empty arrays retained in stdio and central transport | `task-parent.adapter.test.mjs:10,38`; `tests/task-assign.test.mjs:113`; `tests/issues.test.mjs:85`. Extend to explicit nullable issue/milestone fields and path/link clearing; compare captured requests before/after projection. Resolve parent endpoint mismatch before end-to-end tests. |
| Identity/roster keep unknown/no-identity and empty membership; existing omission exceptions remain scoped | `Security/Contracts.cs:70,175`, `Security/Roster.cs:12`. Add serializer/API fixtures for null agentId, failed board/workGiver enrichment, null lastSeenAt, false active/isAdmin and optional subtoken fields. |
| Wiki normal/deleted/moved/revision states and manifest omission | `smoke.mjs:414,441,451,456`; `Wiki/Contracts.cs:251,265`. Verify full null redirects/actions, restored null deletion fields, and missing-page bundle diagnostics remain distinct from omitted markdown. |
| Worker unknown/unreported versus zero/empty | `tests/worker-status.test.mjs:6,42,55`; contracts above. Add missing required nullable-field rejection, null taskId/resetsAt round-trip, zero counters/percent, empty windows/queue, absent queue and null snapshot, plus empty task-usage items/hasMore false. |

## Handoff decisions

The narrow compact-diagnostic omission is implemented and independently accepted. Both complete MCP suite runs passed all 44 tests. Full/summary/API/error/request semantics are preserved by the scoped implementation and transport regressions. The unrelated task-parent API mismatch remains outside this task. The coordinator authorized a commit containing exactly the four declared files and task completion after the documentation/EOF cleanup and Git checks. The final board completion note records the resulting commit hash; this report does not imply deployment. No push, merge or deployment is authorized.
