# Free-plan GitHub protection transition — prepared 9 December 2026

Owner decision: remain on GitHub Free. Preparation only; no visibility change, activation, purchase, migration, deployment or release publication is authorized by this page. #1373 remains open until actual enforcement is verified. Existing repository configuration is in .github/protection-plan/main.json (declarative, not an API import payload).

## Evidence and limits

Last verified main: 9a48394e762e17f9b34bfc29a22f8149c77903be. [Merged PR](https://github.com/agentboardhq/agentboard/pull/2); [eligible full PR CI](https://github.com/agentboardhq/agentboard/actions/runs/48155898941): 15 jobs passed on approved e8b67d5 against 44b83a1. The merge tree equals approved head. Earlier failing API run failed ci-required as expected.

8 December authenticated settings read: zero saved rulesets; private-plan enforcement warning. Required-check picker resolves ci-required with GitHub Actions publisher. This is discovery, not saved publisher binding or enforcement evidence. Recheck all facts at execution.

On Free, enforcement cannot be demonstrated against this private repository before visibility changes. A freeze prevents maintainer updates, not public reading/copying. Returning to private cannot recall clones or downloaded content. Thus explicit owner approval of the public transition is required later.

## Exact production configuration

Both rulesets target ONLY refs/heads/main, with no exclusions, enforcement Active at transition.

| Setting | Main invariants | Independent reviews |
|---|---|---|
| PR required | Yes | Yes |
| Required approvals | 0 in this layer | 2 |
| Resolve review conversations | Yes | No additional requirement |
| Dismiss stale approvals | Not needed in this layer | Yes |
| Approval of most recent reviewable push | Not needed in this layer | Yes |
| Required check | ci-required, expected source GitHub Actions | None |
| Up-to-date base required | Yes | No additional requirement |
| Allow creation without checks | No | Not applicable |
| Block force push and deletion | Yes | Covered by invariants |
| Bypass actors | EMPTY | Only individual User agentboardhq, For pull requests only |

Do not add Restrict updates (would prohibit normal updates without bypass), require deployments, require linear history, broad administrator/team/app/key bypasses, or require conditional leaf jobs. Resolve actual actor and publisher identifiers from GitHub; never guess numeric IDs. Save/read back both layers separately.

### Manual owner exception

For every own-change use, record exact head SHA and explicit owner approval in the PR; verify CI and main again immediately before merge. The owner may bypass ONLY the independent-review layer, ONLY on their own changes. It never excuses red/missing CI, conflicts, unresolved conversations or direct pushes.

GitHub checks the bypassing merger, not authorship. This boundary remains a manual policy. Non-owner PRs wait for two eligible independent human reviews under CONTRIBUTING.md. Do not recruit fake accounts or label agent reports independent human approvals. Until eligible reviewers are available, do not claim independent-review acceptance tested.

## Preparation before public authorization

- [x] Record Free-plan choice and retain manual owner exception.
- [x] Identify exact gate ci-required and GitHub Actions in the picker.
- [x] Merge workflow and obtain green full eligible PR run.
- [ ] Reconcile stale current-checkpoint paragraphs in .github/REVIEW_ENFORCEMENT.md through a reviewed docs change.
- [ ] Hosted docs-only and UI-only PR routing acceptance; record expected selected/skipped jobs. Do not rerun the long API suite for docs-only proof.
- [ ] Controlled missing/cancelled prerequisite cases demonstrate aggregate failure. Existing selected-API failure is evidence for that case only.
- [ ] Final public-content/history/artifact/log review on the exact publication candidate, including any new test PRs/logs.
- [ ] Obtain explicit public-transition and protection-activation authorization. Confirm the operator can remain present through activation and readback.

No new public repository or public test fixture is implied by preparation.

## Execution sequence after separate authorization

1. Freeze maintainer pushes/merges; disable or confirm auto-merge off. Record main SHA and outstanding PRs.
2. Review exact two-layer draft values. If saving disabled drafts in advance, read them back and label them unenforced. A saved draft is not protection.
3. At the authorized visibility change, activate both production rulesets immediately. Public exposure precedes verified enforcement on Free; do not describe the interval as protected.
4. Set/read back approval for ALL external contributors before fork workflows run. Preserve contents-read tokens, no fork secrets or write tokens, Actions PR approvals disabled and hosted runners only. Review workflow changes before approving a fork run.
5. Read back saved rule IDs, Active state, exact main target/no exclusions, publisher binding, empty invariant bypass and sole owner PR-only review bypass.
6. Create only explicitly scoped disposable test branches/PRs with equivalent layered rules. Production main is never the target of destructive probes. Ensure the CI trigger actually covers the test base: current workflow targets main, so a scratch-base test needs a reviewed test-only trigger or equivalent fixture. Do not interpret an absent workflow as a pass.
7. Run the acceptance matrix below. Keep test mutations on disposable refs; no test merges to main.
8. Read back production settings again, confirm main did not move, record results and only then lift the freeze if all applicable gates pass. Release/tag/assets and deployment remain separate decisions.

## Acceptance matrix

| Probe | Required result |
|---|---|
| Owner own-change PR, current base, green gate, conversations resolved | Review-only bypass available; invariants remain satisfied |
| Owner attempts merge with failed gate | Blocked despite review exception |
| Missing gate or cancelled gate | Blocked; record each separately |
| Unresolved conversation | Blocked |
| Base advances after green result | Must update/retest before merge |
| Non-owner PR with insufficient eligible approvals | Blocked; owner does not use manual exception |
| Two real independent eligible approvals | Review layer satisfied; requires actual reviewers |
| Push after approvals | Stale approvals dismissed; latest-push rule remains effective |
| Direct update / force update / deletion of disposable protected ref | Each rejected, including owner credentials |
| Docs-only / UI-only / full-risk changes | Correct job selection; aggregate passes only for expected successful/skipped jobs |

Missing real reviewers is a recorded untested gate, not a pass. Do not silently relax the two-review policy to complete the matrix.

## Evidence receipt and failure handling

For each case record timestamp, actor, rule IDs/target, PR URL, base/head/merge SHAs, check publisher/name/conclusion, expected and actual outcome, and sanitized screenshot/log link. Never record credentials. Compare disposable rules to production, allowing only name/target differences and documented test trigger configuration.

Any unexpected acceptance or blocked safe path: keep the freeze, retain failing evidence, correct and retest. Never weaken the invariant layer to get green. If public exposure already occurred, report that explicitly; do not promise reversing visibility erases it.

References: [ruleset availability and layering](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets), [available rules](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets).
