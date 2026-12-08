# Review policy enforcement

## Current checkpoint - 9 December 2026

The repository remains **private and unprotected** on the owner-selected GitHub
Free plan. The 8 December authenticated read found zero saved rulesets and the
private-plan enforcement warning. Preparation is not activation.

Main is `9a48394e762e17f9b34bfc29a22f8149c77903be`, the owner-approved merge of
[PR 2](https://github.com/agentboardhq/agentboard/pull/2). Its approved head
`e8b67d5` passed all 15 jobs in
[eligible PR run 48155898941](https://github.com/agentboardhq/agentboard/actions/runs/48155898941).
The merged tree matches that head. SSH fetch/push works; the earlier authentication
failure is resolved. Earlier failing runs remain evidence, not passing runs.

Automatic change-aware PR CI is merged and hosted full-scope acceptance passed.
Additional docs/UI routing and controlled negative cases are recorded in the
[transition evidence](../agent-board/docs/releases/github-transition-20261209.md).
The required-check picker resolves `ci-required` with GitHub Actions as publisher;
no saved publisher binding or enforced ruleset has yet been verified.

The owner retains the manual own-change review exception and accepted restricted
alpha risks. Free-plan enforcement can only be verified after a separately
authorized public visibility change. Keep merges/pushes frozen through activation
and tests; that freeze does not prevent public access to the repository. No public
transition, deployment or settings activation is authorized by this document.

## Change-aware CI

The [workflow](workflows/ci.yml) runs for PRs targeting main without top-level path
filters. All runs execute scope/gate tests, the source secret check and release
tooling tests on Linux and Windows. Documentation-only changes skip runtime suites.
UI `.ts`, `.tsx` and `.css` changes under the web `src/` directory run the fast code
jobs, including frontend, API build/contracts, MCP and Python integration tests,
but skip the long API regression and its dedicated rate-limit fixtures.

Backend, migrations, dependencies, Docker, plugins, CI/policy and unknown paths
run everything. Mixed changes take the strictest scope. Missing history, an
unprovable ancestor or an empty comparison falls back to full. Renames include
both old and new paths. PRs test GitHub's merge revision against the event's base.
Manual dispatch defaults to **full**, required before a release; changes mode
requires an exact reviewed passing ancestor SHA supplied by the maintainer.

Require only **`ci-required`**, issued by **GitHub Actions**, after observing it in
a successful eligible PR run. It runs with `always()` and checks every dependency:
selected jobs must succeed, unselected jobs must be skipped. Missing results,
failed/cancelled jobs, invalid classifier output and unexpected skips fail closed.
Do not require all conditional leaf jobs as if they ran on every PR.

GitHub's [required-check guidance](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)
states that workflow-dispatch job checks do not satisfy PR ruleset requirements.
The old manual green run is historical runtime evidence, not proof of the new PR
gate. Verify the actual check name, publishing app and current tested revision.
The publisher binding alone does not prove a trusted workflow: a contributor can
edit workflow code. Review workflow/classifier/gate changes against the target
branch before approving them; an edited gate cannot authorize its own weakening.

All jobs use GitHub-hosted runners, contents-read permission, no persisted checkout
credentials and no repository secrets. No `pull_request_target`, deployment,
write permission or self-hosted runner is introduced. Test code is still untrusted
code with runner network access. At publication, require approval for all external
contributors before running fork workflows; review workflow changes first. Do not
turn on fork secrets or write tokens. Current private fork runs are disabled and
Actions cannot create/approve PRs. Settings changes remain separately gated.

## Two separate main rulesets — prepared, not activated

The exact proposed values and activation checklist are in
[the protection plan](protection-plan/README.md) and its
[declarative settings](protection-plan/main.json). The JSON is a review document,
not an executable API payload; no unverified numeric actor/app IDs are invented.

1. **Main invariants:** exact `refs/heads/main`, no bypass actors, require a PR
   with zero mandatory approvals in this layer, resolve conversations, require
   `ci-required` from GitHub Actions and an up-to-date branch; block force pushes
   and deletion. Keep missing checks on new branches blocking as well.
2. **Independent reviews:** same target, two approvals, dismiss stale approvals,
   require approval of the last reviewable push. Sole bypass: individual user
   `agentboardhq`, pull-request-only. No admin-role, team, app, agent or key bypass.

The second layer's bypass is based on the merger's account, not the PR author.
The owner explicitly accepts manual discipline: use it only for their own changes.
This is not automated author verification. No independent reviewers are admitted;
non-owner contributions wait for eligible humans under CONTRIBUTING.md. GitHub's
approval count cannot establish independence or report quality.

GitHub documents [rule layering](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets#about-rule-layering).
Bypassing the review layer must not bypass the no-bypass invariant layer. Before
lifting the transition freeze, verify this on disposable equivalents, including
owner/non-owner approvals, new-push invalidation, failed/missing/cancelled checks,
forbidden direct updates, force pushes and deletion. Never test destructive pushes
on main. Record actor, rule IDs, app source, PR/base/head SHAs and results.

## Historical adoption

The 3 December initial integration (`d0ae7f5`, policy `ac5def2`, release `64b273d`)
was owner-authorized adoption, not independent review quorum. The 5 December
owner exception superseded the original no-standing-exception wording. The
6 December readback had zero Actions runs and no saved rules. Those statements
were correct at their dates and are superseded by the checkpoint above, not
rewritten as successful historical checks. The original policy PR is historical.

Public Free enforcement remains the selected future path; no paid-plan purchase,
visibility change or activation is implied. Until saved rules and negative tests
are verified, compliance remains a manual maintainer gate. See GitHub's
[ruleset availability](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets).
