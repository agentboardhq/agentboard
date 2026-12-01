# Task 66 review evidence

This is an uncommitted local implementation for coordinator review. It does not
claim board task acceptance, installation, deployment, or live multi-worker validation.
The supplied scope/onboarding files remain unchanged. No dependency installation,
board writes, credential reads, model calls, database migration, commits or pushes
were performed during verification.

## Acceptance actually exercised

| Scope | Local evidence and result |
| --- | --- |
| #58 worker overview | Pass with fixtures: two distinct registry entries/routes; listening, working, stop requested, stopped, needs attention and budget transitions; historical state never claims live; current request/task references and last activity fields. |
| #59 references/previews | Partial: local canonical task/message links and saved hover/focus/touch previews pass; AgentBoard current task/message/wiki API previews, cache/session isolation, unavailable/broken states and dismissal pass. Local previews deliberately remain last-known, with no board credentials/network reads. Agent/team/channel detail beyond the resolver label is unavailable. |
| #60 activity expansion | Pass for exposed fields: chronological start/completion events, tool/command names, arguments/results, terminal output, timestamps, status, duration and exit code; empty output differs from missing; sensitive operations and nested credentials are redacted. No confirmed skill invocation is supplied by the tested protocol, so none is invented. |
| #61 reports | Pass: task/source lead, finished-awaiting-review versus needs-attention wording, correlation retained in metadata, frozen payload/idempotent retry and listener-versus-runtime attribution regressions. |
| #63 runs | Partial: atomic private durable records, readable labels, bounded index/retention, same-request attempts retained separately, reloadable local detail links, timestamps/scope/model provenance and stale interruption pass. No shared board run resolver, cross-host/offline board run detail, automatic report-message back-link or structured commit/test evidence extraction is introduced. Existing task/message references and visible answers/tool evidence remain the source. |
| #64 detail safety | Pass for regression cases: visible explanations only; analysis/reasoning excluded from activity and saved answers; unrelated thread output ignored; nested/stringified credential keys, headers, assignments, escaped quotes, terminal controls, key blocks and URL credentials redacted; known sensitive start events suppress commandless completion output. Limits/truncation and legacy read-time projection tested. Pattern redaction cannot guarantee detection of arbitrary unlabeled secrets. |
| #65 handled requests | Pass with fixtures: dedicated navigable handled/finished view, completed/attention/pending/all filters, 20-row pagination, empty-state clearing, retained legacy answers, registered historical homes and separate attempt selection. |

## Reproducible checks

From the checkout root:

```powershell
python -m unittest discover -s agent-board/integrations/runner -p 'test_*.py'
```

From `agent-board/src/agent-board-web`, using the already supplied `node_modules`:

```powershell
New-Item -ItemType Directory -Force .test-tmp | Out-Null
$env:TEMP = Join-Path (Get-Location) '.test-tmp'
$env:TMP = $env:TEMP
npm test -- --reporter=dot
npm run build
```

Results: **46 Python tests pass; 114 frontend tests across 14 files pass; production
TypeScript/Vite build passes.** Frontend tests include the actual local viewer script
and HTML under jsdom with synthetic API replies, as well as the React previews.
Python tests use temporary state and local fake HTTP/subprocess fixtures; no live
board or model is involved. `git diff --check` passes.

The first frontend test attempt could not create its default system-temp directory;
using a workspace-local temporary fixture directory resolved that constraint. Three
existing assertions also hardcoded English decimal/grouping separators. Those tests
now expect locale-aware formatting while preserving the precision guarantees; no
product formatting behavior was changed. The original Python report assertion was
updated to verify the new correlation metadata alongside unchanged runtime metadata.

Vite reports its existing greater-than-500-kB bundle warning (about 549 kB minified).
No real-browser visual/touch smoke test, installed-plugin pilot, containerized API
suite, live task/request reconciliation or long-running soak was performed. These
remain coordinator rollout/review work, not evidence supplied by the local tests.

See [worker usage and limitations](worker.md#local-live-worker-view) for registry,
navigation, retention, redaction and preview behavior.

## Finishing-turn handoff (2026-09-18)

Dispatch correlation: `fc970958-dc30-4ce9-9818-97cca05c3d0b`.
The initial rerun reproduced 45 Python and 113 frontend passes. Review then found
that recognizable environment reads through PowerShell `Env:`, Python `os.environ`
and `getenv`, or Node `process.env` could retain opaque output. The safe projection
now withholds those operations, including commands nested in tool arguments. A new
regression exercises synthetic opaque values; another frontend regression explicitly
verifies nested wiki paths and bounded preview text. The counts above are the final
rerun after these changes.

All changes remain uncommitted for coordinator review. The generated `%SystemDrive%`
and frontend `.test-tmp` directories were preserved; no cleanup or elevation was
attempted in this finishing turn. They and the supplied scope/onboarding snapshots
are not implementation deliverables. No worker was installed or started, and no board
task was claimed or completed here. Listener/coordinator reporting remains separate.
Task 101 (UAC investigation) was not started.

## Coordinator release verification

Coordinator independently verified 46 Python tests, 116 frontend tests, production build, and the isolated container suite (133 passed, one skipped). Fixed activity refresh while details are expanded, persistent scroll positions inside output blocks, repeated references with cached Markdown, and the Runs used label. A real quality-worker dispatch at revision b344cf2 demonstrated command text, combined output, exit codes, task snapshots and model metadata in the installed loopback viewer. Historical answers remain available; uncaptured legacy details remain unavailable. Shared board run references and live local-board lookups remain tracked in tasks 63 and 59, not claimed complete by this release.
