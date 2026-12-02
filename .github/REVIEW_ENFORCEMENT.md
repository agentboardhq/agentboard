# Review policy enforcement

## Current rollout status — 2 December 2026

The repository policy and templates implement a manual community-audit convention.
They do not implement a reputation service or automated verification of people.
No independent reviewers are admitted yet; see [REVIEWERS.md](REVIEWERS.md).

GitHub's authenticated branch-protection form reports that rules **will not be
enforced on this private repository under its current plan**. The `main` rule was
prepared with the settings below, but saving reached an account-verification prompt;
creation has not been confirmed. Do not describe this repository as protected.
The repository remains private. No paid upgrade or visibility change is implicit.

Automatic CI remains paused at the owner's existing request. The existing
[CI workflow](workflows/ci.yml) uses `workflow_dispatch`. Required status checks
have not been configured; this document does not claim they pass or enforce merges.

## Native rule configuration

For exact branch `main`, preserve stronger existing rules and configure:

- Require a PR and **two** approving reviews.
- Dismiss stale approvals when reviewable changes are pushed.
- Require approval of the most recent reviewable push by another reviewer.
- Require conversation resolution.
- Apply protections to administrators; no routine bypass.
- Disallow force pushes and branch deletion.

These settings count eligible GitHub permissions, not the independent-person
policy. Do not grant write access solely so someone's review counts. If a valid
community reviewer lacks native counted-review permissions, their report still
needs manual assessment and cannot magically satisfy a native two-review gate.
Resolve the reviewer/permission arrangement before claiming the gate is operational.

## Tests and checks while CI is manual

A maintainer first inspects the PR, especially workflows and install scripts.
Run only in an appropriately isolated environment, with no live credentials or
data. For a trusted repository branch, manually dispatch CI against the exact head
revision and record its run/results. Do not run untrusted contributed workflows
with privileged tokens. External fork tests can instead be reproduced in a
disposable isolated checkout with evidence attached to the PR.

Use the existing test guide for change-appropriate coverage; runtime/security
changes require their relevant full regression and negative checks. Documentation
changes need link/content/diff checks, not fabricated runtime test claims.
The [merge checklist](MERGE_CHECKLIST.md) records manual validation until real
required checks are configured. Workflow dispatch alone does not enforce anything.

To activate automated check enforcement later: inspect successful runs on actual
PR head revisions, select their exact job names and trusted publishing app in
GitHub, require the branch to be up to date, and test that missing/failed/stale
checks block a disposable PR. Reconcile this with the owner's automatic-CI pause
before changing triggers. Never invent passing statuses or require nonexistent jobs.

## Remaining activation steps

1. Complete GitHub account verification and verify the saved `main` rule.
2. Obtain an appropriate private-repository plan through an explicit owner decision,
   then verify actual enforcement; do not make the repository public to bypass this.
3. Admit real independent reviewers using the evidence-based roster process.
4. Configure and verify real required status checks once their execution path is ready.
5. Test review count, stale-review invalidation, denied direct push and failed/missing
   checks on a disposable branch/PR without weakening `main` or changing application data.

Until these are completed, compliance relies on the maintainer's manual gate.
Record settings changes with date, actor, observed state and verification evidence.

Reference: [GitHub protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).
