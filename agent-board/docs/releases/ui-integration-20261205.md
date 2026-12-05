# Alpha UI integration — 5 December 2026

The owner authorized integrating the broader UI cleanup into the private alpha
candidate, resolving conflicts and running combined checks, without deployment or
publication. Native 200% zoom and screen-reader testing remain deferred follow-up
#1485. This integration is tracked as #1486 on the development board.

## Exact runtime

Merge `156756b66fa08c1e8c4c330c17af94e45947be39` combines candidate
`86e819c4ae9c6ea5d6bf6622e070a69ade0d27ae` and UI branch
`5bbb7f7e7bec42cbb524c4b5743a2187b706ccb9`. The subsequent evidence-only
commit does not change runtime source. Work was performed in the isolated
`output/alpha-ui-integration-20261205` worktree.

## Resolution

The broader UI supplies flat routed agent/HR/project settings, grouped navigation,
mobile drawer, task actions/filtering/cancellation review, complete themes and
consistent forms, retained drafts and explicit read recovery. Candidate backend,
migrations, MCP, dependencies and plugin sources are byte-identical to the first
parent. All runtime differences from that parent are inside the web project.

Candidate fixes already adapted to the broader UI were retained in their routed
form. In particular, persistent Tasks mounting preserves settled ownership receipts
without falsely marking them dirty; the App regression for hidden acknowledgement
passes. Embedded agent Instructions replace the older portal flow. The optional
Instructions `activeView` contract and both candidate hidden-portal/acknowledgement
tests are also retained. A focused-agent regression now verifies another visible
agent can open its routed Instructions section without an inaccessible portal.
Tests for obsolete replacement-history and modal project-settings behavior are
superseded by the routed navigation/retention guarantees, not silently weakened.

## Combined checks

| Check | Result |
| --- | --- |
| `npm test -- --maxWorkers=4` (web) | Dependency-notice checks and all 86 files / 1,079 Vitest tests pass, exit 0. |
| `npm run build` (web) | Pass; dependency notices emitted. Existing large-JavaScript-chunk advisory remains. |
| `npm test` (MCP) | 44 pass, zero failures, including parenting, no mutation replay and transport boundaries. |
| `dotnet build src/AgentBoard.Api/AgentBoard.Api.csproj -c Release` | Pass, zero errors. NU1900 warns that NuGet vulnerability metadata was unreachable; this is not a successful fresh vulnerability audit. |
| Actual-App browser checks | Four native task dialogs pass initial focus, background focus blocking, Tab/Shift-Tab, Escape/opener restoration and pending-save/409 retention. Rendered team-to-agent links and all four flat agent sections preserve route/project context. Synthetic fixtures only. |
| Source verification | No unresolved merge markers; diff check clean. Backend/MCP/plugin trees unchanged from candidate. |
| Fresh disposable API regression | **Not run:** repository runner refused before container creation because the checkout drive had less than 10 GiB free. No safeguard bypass or unrelated cleanup. |

Prior exact-backend API evidence remains the bounded candidate's 446 primary +13
fresh-board tests, final parenting 10 and separate rate-limit test. These are
historical results on identical backend sources, not a fresh run of this merged
checkout. Re-run the guarded disposable API suite when host headroom is available.

An initial merge verification found a missing `act` import in a retained test:
1,077 passed /1 failed; typechecking failed on the same missing symbol. The import
was corrected, the focused App/Instructions run passed104 tests, and the final full
run passed1,079. No assertion or timeout was relaxed. Initial sandboxed npm installs
failed with npm's “Exit handler never called”; normal locked installs succeeded.

Evidence is retained in the integration worktree: web `output/combined-web-final.log`,
`combined-web-build-final.log`, `combined-focused.log`, `combined-browser-*.log`;
root `combined-api-build.log`, `combined-api-regression.log` and
`combined-merge-paths.txt`. MCP terminal result records44 passes. Synthetic browser
sources/scripts are under web `output/playwright/` and contain no live credentials.

## Boundaries

No push, release, publication or live deployment was performed. Existing release
packages were not silently relabelled as containing this new UI; regenerate exact
packages and scans before any later release. The other chat's isolated plugin
update/rollback trial remains separate. Native zoom/screen-reader acceptance stays
open as the owner's explicitly deferred follow-up.
