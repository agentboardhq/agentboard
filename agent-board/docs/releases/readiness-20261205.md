# Private alpha readiness — 5 December 2026

**Current scope update:** the owner-authorized broader UI integration is recorded in
[UI integration and combined checks](ui-integration-20261205.md). The bounded
checkpoint below is historical; its statements excluding later UI work no longer
describe the integrated candidate. No deployment or publication is authorized.

This checkpoint covers the bounded readiness changes after `e934b120`. It is not
a published release, live-deployment approval or a claim of general production
readiness. Later UI roadmap work is outside this candidate.

## Changes

- Audited task reparenting now implements the existing UI and MCP operation.
  Source/destination authority, current credentials, claims, cycles, subtree depth,
  terminal parents and concurrent completion/cancellation are checked atomically.
  Task identity, execution facts, dependency edges and earlier history survive.
- Task and milestone drafts survive section navigation. Editors protect unsaved
  changes and in-flight saves; native dialogs release their modal layer while
  hidden by navigation and restore retained drafts on return. Cancellation states
  its descendant impact before submission. Private-message drafts and uncertain
  send receipts remain separate for each conversation and end at sign-out.
- Both themes define the shared color tokens. People and Uploads have dedicated
  Board settings pages; My account contains personal controls. Message labels use
  the message sigil rather than task numbers.
- Source-ZIP instructions describe the actual image builds and network needs.
  The changelog explains its historical development-board references.

Backend implementation: `38abc38`. The bounded UI integration ends at `9185daa`.

Candidate follow-up `8ba49ad` fixes confirmed inline completion/release-note loss
on `238d92e`. Notes now participate in navigation retention and project discard
guards. Lease extension preserves them; successful writes clear only the matching
submitted value, leaving newer typing intact. Failed writes retain their error
receipt and note. Notes remain editable when their task leaves the current list,
with an explicit discard control. This follow-up contains no later UI roadmap work.

Milestone follow-up `d3441b7` preserves edited task links when saving milestone
details. The editor remains open with its unsaved-link guard and the acknowledged
version for the separate task-link save. This corrects a reproduced loss on
`b0c53b4`; broader editor feedback changes remain outside the candidate.

Private-message boundary follow-up `f28a95a` asks before discarding pending work
when switching between the board and private-message views. Declining preserves
the draft and restores the source URL before the other shell can handle navigation.
It does not reconstruct the complete browser history stack. Two regressions failed
on `cdf728f` before the fix; settled native-browser checks cover both directions,
declined transitions and explicit acceptance. The generic PM return link is unchanged.

Runtime-approval follow-up `07d38f0` prevents late history responses from replacing
the selected agent's records, locks proposal input during submission and preserves
acknowledged decisions/submissions when the follow-up read fails. Recovery refreshes
history without repeating the write. Five new regressions failed on `da12459`
before the fix; browser checks verify the native input lock and one-write recovery.

Execution-allowance follow-up `f9d410f` applies the same distinction to allowance
evidence and ledger reads. Pending submissions cannot accept then erase another
proposal, ledger reads hold and label their plan context, and acknowledged grants,
baselines and decisions remain separate from refresh errors. Recovery does not
repeat writes; rejected submissions retain their evidence. Three new cases failed
on `dc6becf` before the fix; a fourth covers baseline acknowledgement and rejection.

Connections follow-up `534ad2a` preserves edited settings across workspace navigation
and guards replacement by another account or a new connection. Instructions
follow-ups `19a73f7`, `36440d5` and `d289769` preserve drafts through dismissal,
filters, details and parent navigation, remove inactive portals, lock pending
saves, and distinguish acknowledged writes from failed effective-version reads.
Readback recovery performs reads only. Review caught a focused-agent route that
blocked another visible agent's editor; a failing-before App regression and the
final correction are included. Broader UI navigation changes remain excluded.

Ownership follow-ups `66b3b2b`, `2013e1f` and `37855b4` guard reason-only drafts
against disclosure/dialog dismissal and parent navigation. Task editors retain
their keyed state when details or filtered rows disappear; wiki and project
settings include ownership in their existing guards. Inactive wiki dialogs leave
the native top layer. Review reproduced a task save acknowledgement being lost
when it completed while Tasks was hidden; a separate retention signal now keeps
the settled editor without mislabelling it as unsaved work. The exact App test
and browser check verify one write and no false project-switch confirmation.
Broader ownership read-retry/reconciliation changes remain outside this candidate.

Upload-permission follow-up `2ffd8a0` separates acknowledged writes from failed
effective-policy reads. An unavailable current policy no longer displays the old
allowed/refused answer or permits another save. Explicit recovery performs GETs
only and preserves uncertain-write choices and error receipts. Three regressions
failed on `d5238a7` before the fix. This is UI recovery correctness, not evidence
of an authorization bypass or a server permission change; broader draft wiring
remains excluded.

Project-mode follow-up `c6037bc` separates the retained review and pending request
from native dialog visibility. Leaving Board settings removes the modal from the
top layer so another destination remains usable; returning restores selection,
acknowledgement and any pending-write error without replaying the write. Pending
mode changes participate in the shell guard independently of shared instructions.
Three candidate regressions failed before the fix. Settled synthetic browser
checks reproduce the hidden modal on the old source and verify Back/Forward,
Escape focus restoration and a failed PUT completing while hidden. Early scripts
used incorrect sidebar-history and locator assumptions; corrected direct-route
checks establish the result. Existing candidate navigation behavior is unchanged.

## Verification

| Check | Observed result and scope |
| --- | --- |
| Full isolated API regression | 446 primary tests and 13 fresh-board tests passed, zero failures. The separately configured write-rate test was intentionally skipped in this run. |
| Final parenting regression | 10 tests passed on the final backend source, including additional non-null creation-parent retry and dependency/revision/history preservation assertions. The full run above contained the original nine cases. |
| Migration backfill | The actual migration SQL preserved root and nested original parents in a populated transaction-local temporary-table check. Fresh startup and runtime-role checks also passed in the container runs. |
| Separate write-rate fixture | Passed with a five-write window: 429 plus Retry-After, separate read budget and independent credential partitions. |
| Final frontend regression | After the draft-preservation, dialog-visibility and permission/approval/allowance recovery fixes, 84 files / 972 tests passed on the exact candidate runtime source at `c6037bc`; production build and dependency-notice generation passed. The project-mode batch adds three tests to the prior 969-test candidate. The original candidate passed 926 tests before these missing guarantees were added. |
| MCP | 44 tests passed, including explicit parent clearing, errors, no mutation replay and HTTP transport boundaries. |
| Plugin packaging/native installer | 27 tests passed with Codex CLI `0.173.0-alpha.4.1` in a disposable profile, including install/update/rollback and preserved identity binding. Board responses and Docker builds in that native test are test doubles. |

An earlier combined frontend run had one unchanged AssistantSessions test exceed
its five-second limit: 916 passed, one timed out. The unchanged file then passed
all 149 tests in isolation, and the complete suite passed with bounded concurrency.
No assertion or timeout was weakened. The production build still reports a large
JavaScript chunk warning, retained as a performance follow-up.

The Instructions parent-navigation run initially passed 954 tests with one new
fixture failing before opening its editor. Settling the test history entries
corrected the setup; the subsequent 955-test run passed. Review then reproduced
the focused-agent dialog regression, added its test and verified the final 956.
A test-only unsupported option also failed an intermediate build and was removed
before the final full run and successful build. These intermediate failures remain
in the evidence logs; they are not reported as passing runs.

An intermediate ownership parent run was stopped after exposing duplicate project
metadata/ownership React keys; distinct keys fix the remount loop. Early browser
fixtures had incorrect role/team response shapes, corrected before the final
passing checks. The final hidden-acknowledgement regression failed on the preceding
candidate and passed after the separate parent-retention fix.

The first final parenting attempt stopped before fixture creation at the runner's
10 GiB free-space guard. Only this worktree's reproducible frontend dependency
cache was removed; the subsequent run passed. Test runners removed their own
containers, volumes, images and networks. Live data and rollback were preserved.

UI browser evidence uses local synthetic fixtures with actual components. It
covers keyboard wrapping, Escape, focus restoration, Back/Forward draft retention,
light/dark presentation and a narrow viewport. It is not a full screen-reader,
all-device or deployed acceptance pass.

## Migration and remaining gates

Migration 013 adds the original creation parent used for idempotent retries after
hierarchy changes. Use the separate migration-owner process and a verified paired
backup; an older API may refuse the newer ledger. See the
[task hierarchy contract](../task-hierarchy.md) and
[database permission guide](../database-permissions.md). No live task was moved
and no live application/database deployment was performed for this checkpoint.

Managed-plugin same-PC native desktop activation, a controlled metadata-only test
update, current-version no-op and retained rollback now pass. The owner supplied
successful native identity/distribution/onboarding reports at all three versions;
this is additional evidence beyond the automated installer/subprocess tests.
Initial timeouts required the documented private Docker route and an isolated
desktop restart. Original connection/backup hashes match; temporary setup relay
stopped. This does not certify another machine, remote route or host. See
[managed-plugin acceptance](../plugin-distribution.md).

Installed Claude central-MCP and second-machine acceptance remain explicitly
pending; protocol tests do not establish host compatibility. The local stdio
fallback remains available. See [central MCP scope](../central-mcp.md).

Exact archive hashes, source/history scan results and their commit pin belong in
the generated release evidence. Starter documentation retains the previously
reviewed bundle; this checkpoint does not renew live-wiki publication approval.
No fresh dependency-advisory scan is claimed by these functional checks.

The named public-alpha risk decision, dated artifact/security evidence,
independent reviewer enrollment, trusted CI checks and verified GitHub protection
remain in the [release gates](alpha-gates.md) and
[enforcement checklist](../../../.github/REVIEW_ENFORCEMENT.md). The temporary
owner review exception does not waive validation or authorize publication.
No visibility change, release/tag, automatic-CI activation or live deployment
is included here.
