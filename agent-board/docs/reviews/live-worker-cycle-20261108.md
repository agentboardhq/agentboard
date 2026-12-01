# Live worker cycle checklist — 2026-11-08

Source: [agent-board/docs/worker-prototype.md](../worker-prototype.md).

- [ ] Durable history after refresh: restore the worker conversation without duplicate entries or replayed commands, preserving drafts and uncertain requests.
- [ ] Exact-run guidance and stop receipts: verify guidance targets the current task/run and has a separate authenticated receipt; distinguish Stop requested, confirmed cancelled and uncertain using matching receipts and results.
- [ ] Independent review before acceptance: have the coordinator independently review results and evidence before recording acceptance and checking the next eligible task.

A completion report is not task acceptance. Paid credits remain disabled.
This checklist does not prove runtime behavior; its checks require separate evidence.
The steering marker below proves guidance application only, not acceptance of runtime behavior.

STEERING-1196-APPLIED
