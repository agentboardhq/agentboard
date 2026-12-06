# Review policy enforcement

## Readback — 6 December 2026

Authenticated administrator browser access is available. The private repository's
classic branch-protection page lists no saved rules. Actions lists zero workflow
runs. These observations establish neither a passing required check nor an active
ruleset. The ruleset settings page explicitly reports no created rulesets and
warns that enforcement on this private repository requires a Team organization
account. The current workflow remains manually dispatched; no trigger or setting
was changed. In the unsaved Add bypass picker, searching `agentboardhq` returned
the individual account under Users. No actor was selected and Create was never
used. This verifies actor selection availability, not enforced bypass behavior.
See the [current approval packet](../agent-board/docs/releases/public-alpha-readiness-20261206.md).


## Proposed transition configuration — not activated

Use two rulesets targeting exactly `refs/heads/main`, subject to owner approval
and disposable-branch enforcement tests at the authorized transition:

1. **Main invariants:** no bypass actors; require a pull request, resolved
   conversations, successful required checks and an up-to-date branch; block force
   pushes and deletion. This ruleset does not require independent approvals.
2. **Independent reviews:** require two approvals, dismiss stale approvals, and
   require approval of the latest reviewable push. Its only proposed bypass actor
   is the individual `agentboardhq` user, restricted to pull requests. Do not add
   Repository admin, Write, Maintain, agents, apps or deploy keys as substitutes.

The bypass is actor-based: the owner could also exercise it while merging a
non-owner-authored PR. These two native rulesets alone therefore do not enforce
an author-only exception. The written policy forbids using it for other people's
changes, but that is a manual control. Before activation the owner must choose
whether to accept that explicit manual boundary or require a separately reviewed,
trusted author-aware policy check in the invariant ruleset. Such a check must use
the authenticated PR author and eligible human approvals, not commit author text,
agent reports or arbitrary account counts. No such check currently exists, and
this preparation does not enable one or expand the approved owner exception.

GitHub documents that applicable rulesets aggregate. Keeping checks and destructive
push restrictions in the first ruleset is intended to keep those requirements in
force when the owner bypasses only the second. This is a configuration proposal,
not a proven enforcement result. Read back the saved actor and bypass mode, then
verify owner and non-owner behavior before lifting the transition freeze.
See [GitHub rule layering](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets#about-rule-layering).

CI is still manual and has no recorded GitHub run. The workflow expands to these
12 intended job names: `api-tests`, `rate-limits-writes`, `rate-limits-admission`,
`web`, `api-build`, `mcp-smoke`, `python-runner-ubuntu-latest`,
`python-runner-windows-latest`, `python-connection-runtime-ubuntu-latest`,
`python-plugin-distribution-ubuntu-latest`, `release-tooling-ubuntu-latest`, and
`release-tooling-windows-latest`. These are configuration names, not observed
successful status contexts. Before requiring them, run approved trusted code at
its exact revision and verify actual context names and their issuing integration.
Do not enable automatic triggers or dispatch unreviewed contributed workflows as
part of this preparation.

Acceptance must demonstrate: owner PR without two reviews can pass only with all
invariants satisfied; non-owner PR without eligible approvals remains blocked for non-bypass actors;
explicitly verify and disclose the owner-actor/non-owner-author boundary;
missing/failed checks block both; stale/latest-push review requirements work for
non-owner changes; direct updates, force pushes and deletion cannot evade the
selected requirements. Keep publication blocked if selective enforcement cannot
be demonstrated. The empty independent reviewer roster remains a contributor
onboarding requirement, not permission to count multiple accounts as people.

## Temporary owner exception — 5 December 2026

The owner explicitly exempted their own changes from two independent reviews for
now; scope and remaining requirements are in CONTRIBUTING.md. This decision covers
adopting the exception and integrating documentation candidate
`3cb9b965ae355982e74bf00add2d62ff8062f513`. The rationale is to let the owner continue
release preparation while the independent reviewer roster is empty. Validation
and known-blocker resolution still apply. This is not independent-review quorum.
Revisit the exception before public release; it remains until revoked or replaced.

No GitHub permission or protection setting was changed to implement this written
policy. At the 3 December inspection, no classic branch rule was saved; do not
claim enforcement is active. The future configuration below is a target, not a
verified selective-bypass capability. Before activation, verify an owner-only
review exception can be implemented without also bypassing checks or granting all
administrators/collaborators an exception. If the platform cannot express that
scope, record the limitation and obtain the owner's configuration decision rather
than silently weakening unrelated protections. Test both owner and non-owner
paths. Agent credentials do not become owner credentials through this policy.

The earlier adoption/status sections below are historical. The 5 December decision
supersedes their no-standing-owner-exception wording, not their other safeguards.

## Initial policy adoption — 3 December 2026

The repository owner authorized reviewing and integrating the private release fixes
and initial community-review policy. This initial adoption combines release branch
`64b273d19853116eeaaeb0688e80a97579948cd8` and policy branch
`ac5def289fbe7547558271c93b5a8147f2799b39` onto the prior target
`2761a911bd6811eb46b1b980d42a55bb5de98a93`, which had no community-audit policy.
It is the owner's initial governance decision, not a claim that two independent
people audited these changes. No reviewer has been admitted by this integration.
The adopted policy applies to subsequent contributions; this record creates no
standing bypass or additional owner-operated votes.

Agent-assisted review covered the actual diffs, template/policy consistency,
relative links, unchanged CI triggers, image-fix evidence and clean-root history.
The merge checklist's exception wording is aligned with CONTRIBUTING.md; an
exception still requires an explicit scoped owner decision. No report was
submitted on behalf of an independent person. GitHub rule activation, eligible
reviewer enrollment and public-release authorization remain separate open gates.

## Observed rollout status — 2 December 2026

The repository policy and templates implement a manual community-audit convention.
They do not implement a reputation service or automated verification of people.
No independent reviewers are admitted yet; see [REVIEWERS.md](REVIEWERS.md).

At the last inspection, GitHub's authenticated branch-protection form reported that rules **will not be
enforced on this private repository under its current plan**. The `main` rule was
prepared with the settings below, but saving reached an account-verification prompt;
creation has not been confirmed. Do not describe this repository as protected.
The repository remains private. No paid upgrade or visibility change is implicit.
The owner selected activation on GitHub Free at the later, explicitly authorized
public release. A paid private-repository plan is not a prerequisite for that path.
The final publication checklist below is mandatory; preparation is not activation.

Automatic CI remains paused at the owner's existing request. The existing
[CI workflow](workflows/ci.yml) uses `workflow_dispatch`. Required status checks
have not been configured; this document does not claim they pass or enforce merges.

## Native rule configuration

For exact branch `main`, preserve stronger existing rules and configure:

- Require a PR and **two** approving reviews.
- Dismiss stale approvals when reviewable changes are pushed.
- Require approval of the most recent reviewable push by another reviewer.
- Require conversation resolution.
- Apply protections to administrators, with only the explicitly scoped owner review
  exception if separately configured and verified; no general administrator bypass.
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

## Final repository publication checklist

Before changing visibility:

- [ ] Finish the separate alpha security, history/secrets, license and release checks
  for the exact publication candidate. Obtain explicit owner authorization to publish.
- [ ] Review and adopt the contribution policy/templates, and record real reviewer
  eligibility. If the required independent people are unavailable, non-owner PRs wait;
  do not count owner-operated agents as additional people.
- [ ] Agree the CI execution path while preserving the existing automatic-CI pause
  unless the owner explicitly changes it. Record exact required job names and their
  trusted publishing source from real runs; no invented passing checks.
- [ ] Revisit the temporary owner exception and verify its platform scope. Keep
  required tests/checks and force/deletion protections separate from review counts.
- [ ] Prepare the `main` settings listed above, including the agreed required checks.
  Complete GitHub account verification when saving. Record whether the rule is
  actually saved; a form or pending verification screen is not saved configuration.
- [ ] Coordinate a merge/write freeze for the visibility transition. No contribution
  merges or direct pushes are permitted until the enforcement checks below pass.

At the separately authorized public transition:

- [ ] Confirm the repository is public on GitHub Free, then save/activate the prepared
  `main` rule if it was not already persisted. Do not assume visibility alone creates it.
- [ ] Re-read the saved rule: two approvals, stale dismissal, latest-push approval,
  conversation resolution, administrator enforcement, no force push/deletion, and
  the agreed required status checks with the trusted source and up-to-date branch rule.
- [ ] Verify insufficient approvals block non-owner contributions, owner review
  exceptions stay owner-only, and missing/failed checks still prevent merging; verify
  a reviewable update invalidates approvals. Use a disposable PR without merging it.
- [ ] Verify denied direct pushes and force/deletion settings on a disposable test
  branch with equivalent protections. Never probe destructively against `main`.
- [ ] Record the rule identifier, settings, test PR/branch, tested revisions, results,
  actor and date. Verify the actual `main` rule matches the tested configuration.
- [ ] Lift the merge/write freeze only after the checks pass. If any fail, retain the
  freeze and record an open blocker; do not describe the repository as protected.

Public GitHub Free repositories support these branch protections. Keeping the
repository private with enforced protections would instead require an eligible
paid owner plan, which is not the selected rollout path. Neither this checklist
nor the prepared rule authorizes publication or a subscription purchase.

Until these are completed, compliance relies on the maintainer's manual gate.
Record settings changes with date, actor, observed state and verification evidence.

Reference: [GitHub protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches).
