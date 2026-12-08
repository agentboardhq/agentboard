# GitHub protection activation plan

Prepared 8 December 2026; **not saved or activated**. Repository remains private.
[main.json](main.json) records exact intended settings, not GitHub API syntax.
Null numeric identities are deliberate: resolve and read them back on GitHub;
never substitute an admin role, unknown app or broad bypass.

## Before the visibility transition

- Review/merge the change-aware workflow privately and obtain an actual PR run.
  Record base and merge/head revisions, real `ci-required` context and GitHub
  Actions publisher. Verify docs-only, UI-only and full-risk selections.
- Demonstrate a failed selected job and a missing/cancelled job keep the aggregate
  red. Unit simulation is necessary but does not replace hosted acceptance.
- Keep full manual dispatch for the release baseline. A workflow change itself is
  full-risk and requires one full hosted run; subsequent docs-only PRs avoid it.
- Review final source/history/package scans and outgoing GitHub metadata. Public
  visibility exposes old commit text, PRs and Actions logs, not just the README.
- No independent reviewer is invented; keep the owner's accepted exception manual.
- Obtain explicit authorization for visibility and protection activation. Preparation
  is not permission to publish, deploy, install a plugin or purchase a plan.

## At the separately authorized transition

1. Freeze merges and pushes; verify the exact reviewed main SHA and scope.
2. Use the approved public-Free path (or separately approved eligible paid private
   plan). Create/activate **both** main rulesets from main.json. Add the expected
   GitHub Actions publisher, not "any source". Preserve no bypass in invariants.
3. Set public fork workflow approval to all external contributors, read-only
   workflow tokens and no fork secrets/write tokens. Keep Actions PR approval off.
   Re-read after visibility changes; current private settings are not proof of the
   future public settings. GitHub-hosted runners only; no auto-merge.
4. Test equivalent rules on a disposable branch/PR without merging: owner own-PR
   review bypass with green checks; non-owner insufficient reviews blocked;
   failed/missing/cancelled checks blocked for both; new commits invalidate review;
   conversation resolution required; direct updates, force and deletion denied.
   A separate eligible reviewer is needed to verify the independent approval path.
5. Re-read actual main targeting, all settings, publisher and owner actor/mode.
   Record rule IDs, actors, revisions, test evidence and date. If anything fails,
   retain the freeze. Never silently broaden bypass to make a test pass.
6. Only lift the freeze after the recorded acceptance. Publication/tag/assets and
   deployment remain distinct owner decisions.

Native rules count approvals, not human independence. Owner PR-only bypass is
merger-account based; using it on a non-owner PR is technically possible and
prohibited by the accepted manual policy. Workflow self-modification also needs
review: a green check from GitHub Actions does not prove the check code is honest.

See [enforcement rationale](../REVIEW_ENFORCEMENT.md) and
[contribution policy](../../CONTRIBUTING.md).
