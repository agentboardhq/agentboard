# Worker monitor recovery review — 2026-11-05

Task #1142; dispatch ce628f5f-0c28-4742-b397-53a9b46db320. Prepared for coordinator review; no runtime changes.

## Evidence boundary

Reviewed checkout HEAD `db3d492c5df6e18415156822f84fd738db052c83` plus existing uncommitted edits in `CodexWorkerUsage.tsx`, `CodexWorkerUsage.test.tsx`, `WorkerAllowanceBar.tsx`, and `WorkerAllowanceBar.test.tsx`. Those edits implement account grouping and are part of the observed behavior, not changes made by this review. Existing root review logs were not read or changed. Source references below are checkout-relative and line numbers refer to the working files inspected.

No browser, live deployment, running controller, private state, or credentials were inspected. The configured AgentBoard MCP tools were unavailable: effective instructions could not be read or acknowledged. No board writes were made. This source snapshot is older than the dispatch protocol in at least its child-wait support; deployment parity is unknown. Do not interpret these findings as verified live defects.

## State behavior and recovery

Paths abbreviated below: **web** = `agent-board/src/agent-board-web/src/`; **runtime** = `agent-board/integrations/worker-runtime/`; **tests** = `agent-board/integrations/runner/`. The plugin runtime delegates to the shared task policy (`agent-board/integrations/codex-plugin/agentboard/runtime/task_policy.py:5`).

| State | Concrete checkout behavior | Recovery meaning |
| --- | --- | --- |
| Listening | Fresh `listening` renders “Host reported: Listening for work” (`web/WorkerMonitor.tsx:14`). Task policy publishes this when no active turn and no listed attention state exists (`runtime/task_policy.py:652`). | Host observation only; not proof that any task is eligible, account capacity exists, or execution is enabled. A stopped task can coexist with a listening host. |
| Waiting for clarification | Task `waiting` becomes host `awaiting-input`; UI says “Waiting for attention” and offers Open worker chat (`runtime/task_policy.py:653`, `web/WorkerMonitor.tsx:51`). Idle publication passes `active`, so it need not carry the waiting task ID. | The configured decision principal must reply to the current question with `/resume #TASK <clarification>`; exact recipient, channel, reply target, sender gate and current authorization are checked (`runtime/task_policy.py:403`, `:522`). Unrelated eligible work may proceed; waiting does not prove the entire worker is blocked. |
| Waiting for child | This parser accepts only complete, continue, clarification, permission, stop, failed and uncertain, and only outcome/question fields (`runtime/task_policy.py:601`). The lifecycle schema has no child state (`runtime/worker_status.py:20`); the monitor has no child label. | A child-wait object sent to this older parser is invalid and falls through to waiting or exhausted, not a correlated child wait (`runtime/task_policy.py:616`). The dispatch describes a newer protocol. Verify deployed parser/schema before designing recovery; never infer child completion or retry a child from this UI. |
| Review pending | `complete` becomes task `review`, not board completion (`runtime/task_policy.py:606`). Idle host becomes awaiting-input. Optional result message says execution finished and awaiting coordinator review (`:428`). | Coordinator must independently inspect results and verification. Chat and a successful turn do not accept the task. No structured review action or result link exists in this monitor. |
| Quarantined | Failed or uncertain outcomes become quarantined (`runtime/task_policy.py:608`); optional report says reconciliation required, no automatic retry (`:430`). Idle monitor still says only Waiting for attention. | Distinguish known failure from uncertain effects: the dispatch guard globally blocks on an uncertain quarantined attempt (`:757`); known failure may allow unrelated work (`tests/test_task_policy.py:955`). Local reconciliation is explicit (`runtime/task_policy.py:213`); generic chat is not a retry authorization. |
| Stopped | Fresh host stopped is labeled Stopped, but after five minutes becomes historical/unknown (`web/WorkerMonitor.tsx:47`). Task stop is a separate state (`runtime/task_policy.py:610`) and is absent from the idle attention-state list. | A task can be stopped while the host listens for other tasks. The result message explicitly says task not completed (`:429`). Restart/resume is not supplied by this monitor; stopped work requires explicit reconciliation in this runtime (`:213`, `tests/test_task_policy.py:86`). |
| Stale/missing report | Both observed and received timestamps must be within five minutes and not future; server stale also vetoes current status. Stale rows retain historical label, and the attention CTA disappears (`web/WorkerMonitor.tsx:45–60`). Read failure clears the snapshot and shows unknown. | Inspect host/reporting through an authorized local path; reading stored board data does not reconnect or restart a worker. Unknown must not become failed, stopped, or a request for a fresh answer. |

Activity is a handoff to a private loopback viewer, not an embedded output feed. The URL remains in component memory and the UI explicitly requires checking identity in the viewer (`web/AgentWorkerInteraction.tsx:6`, `:135–140`). No private link was obtained during review. Chat requires manual channel selection; Open worker chat switches/focuses the tab but does not select a question (`:20–29`). History filters a bounded channel page, identifies authors by principal, polls every five seconds and separates posted receipts from worker delivery (`:66–110`, `:158–178`). These are useful safeguards to retain.

Account capacity and execution turns are separate. Per-worker allowance polls stored reports every 15 seconds, marks old/reset observations historical, and never resumes work (`web/CodexWorkerUsage.tsx:77–103`). The modified header groups declared provider/account aliases, selects fresh windows without adding percentages, and polls every minute (`web/CodexWorkerUsage.tsx:24–56`, `web/WorkerAllowanceBar.tsx:45–73`). `web/ExecutionAllowances.tsx:23–79` separately exposes reviewed turn ledgers, proposals and explicit admin decisions. Neither a positive percentage nor a grant proves a waiting task can resume.

## Prioritized fixes (maximum five)

1. **P1 — Expose task recovery reason independently of host lifecycle.** Add bounded, versioned task/attempt evidence for clarification, child wait, review, quarantine and stopped tasks; show task, question/result reference, reason and observation age. Keep host status separate, including when another task is working. Evidence: the summary collapses seven attention states and sends only `active` (`runtime/task_policy.py:652–654`); monitor receives only status/harness/mode/task ID (`web/WorkerMonitor.tsx:13`). Child-wait support requires a compatible runtime contract, not merely another UI label. **Acceptance:** fixtures for all seven states show distinct next steps; a working unrelated task does not hide pending review; child wait displays exact child and attempt only from supported evidence; unknown versions and stale evidence offer no resume/retry. Review never appears as accepted, and uncertain quarantine never offers automatic retry.

2. **P1 — Match reply and stop drafting to the actual runtime protocol.** Every verified worker message currently offers Reply; any selected reply offers a bare `/stop` draft, and any `kind=question` is called a clarification (`web/AgentWorkerInteraction.tsx:143–151`, `:172–175`). Task-policy questions instead require `/stop #TASK` or `/resume #TASK <answer>` and an exact decision principal (`runtime/task_policy.py:407–411`, `:532–552`). The message body contains those instructions, but the UI helper can contradict them. **Acceptance:** distinguish active-run chat from task-policy decisions using supported metadata; the correct task-scoped command is prepared for a current task question; plain prose is not represented as a valid resume; permission/review/old questions do not get a misleading clarification helper. Keep explicit posting, stable retry ID/target, and separate delivery/application receipts. Never infer permission from a verified author alone.

3. **P2 — Keep history read errors separate from process status.** `web/WorkerMonitor.tsx:91` says “Runtime reports unavailable. Current process status is unknown” when only saved runtime history fails. An independent fresh lifecycle panel can simultaneously report Listening or Working. **Acceptance:** history failure with fresh lifecycle shows “Saved runtime history unavailable” while retaining the fresh lifecycle result; lifecycle failure independently produces unknown; no-history appears only after a successful empty history read. Existing test at `web/WorkerMonitor.test.tsx:147` onward currently expects the contradictory wording.

4. **P2 — Apply freshness before categorical account labels.** `web/WorkerAllowanceBar.tsx:11–14` returns Signed out or Unavailable before checking timestamps. A single-worker group can therefore show an old sign-out as current while the detailed panel marks it stale. **Acceptance:** stale, future, missing and invalid timestamps for every status produce an explicitly historical/unknown header label; a fresh signed-out report still identifies sign-in as needed; no stale label implies current account state or restored capacity.

5. **P2 — Use consistent allowance-window validation.** Grouping rejects invalid percentages, duration and reset timestamps (`web/CodexWorkerUsage.tsx:48–50`), but the detail view clamps percentages and treats an invalid reset timestamp as not passed, potentially rendering a current meter (`:90–97`). This is a defensive UI consistency gap, not evidence that the server currently emits malformed windows. **Acceptance:** negative/over-100/nonfinite percentages, invalid duration and invalid non-null reset values never produce a current percentage/meter; header and detail agree that capacity is unknown. Valid null-reset windows remain usable if the contract permits them; elapsed reset never implies restored quota.

## Verification and limits

Performed source-level comparison of monitor, chat, both account allowance views, execution allowance view, shared runtime state transitions and the plugin loader. Read existing focused tests: `web/WorkerMonitor.test.tsx`, `web/AgentWorkerInteraction.test.tsx`, header test cases, and runtime task-policy test guarantees. In particular monitor tests cover lifecycle freshness, identity isolation, read failure and stale CTA suppression; chat tests cover frozen retry targets, explicit stop posting and reconnect pagination. Runtime tests distinguish clarification, reviewed stops, quarantine and known-failure versus uncertain-effects dispatch barriers.

No application or runtime test suite was executed. This documentation-only review uses static evidence; test names/assertions are coverage evidence, not reported passing results. No install/build, browser verification, process start/stop, allowance decision, commit or deployment occurred. Final verification checks the report content, cited source existence/line bounds, diff whitespace, and preservation of the pre-existing allowance files. Coordinator review remains required.

## Coordinator acceptance — 8 November 2026

Accepted as the requested bounded source review, not as proof the proposed fixes
are all complete. Compared with the current coordinator source at `f494d6c`:

- Finding 1 remains a broader integration requirement. A shared session model and
  embedded activity/conversation now exist, but one host status is still not a
  complete task queue/recovery inventory.
- Finding 2 is addressed by neutral legacy replies and explicit structured
  activity controls. The legacy tests cover generic, stale and unrecognized
  context, explicit posting and exact task-targeted control preparation. The new
  conversation transport separately requires typed targets and receipts.
- Finding 3 is addressed: saved-history failure now says that live status,
  allowance and chat are separate, instead of claiming the host is unknown.
- Findings 4 and 5 remain relevant to the allowance integration review. In current
  WorkerAllowanceBar, signed-out/unavailable labels still precede timestamp
  validation. Do not close these findings merely because the new worker session
  model checks lifecycle freshness.

The original source line references describe the dated snapshot, not current
line numbers or a browser verification. No worker files were changed during this
review. Follow-up implementation belongs to existing worker/UI tasks.
