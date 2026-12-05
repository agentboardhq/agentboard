# Contributing to AgentBoard

AgentBoard uses evidence-based community review. This policy governs contributions
to this repository; it does not enable the optional delivery-review product feature.
First-party contributions remain under the [MIT License](LICENSE.md).

## Submit a change

Keep the change focused, explain the problem and resulting behavior, and provide
tests appropriate to its risk. Use the pull request template. Identify changes to
permissions, dependencies, migrations, installation, plugins and CI explicitly.
Follow the [development guide](agent-board/README.md) and
[testing guide](agent-board/docs/testing.md). Never include credentials, private
board exports or production data. Follow [SECURITY.md](SECURITY.md) for private
vulnerability reporting.

## Acceptance requires two independent audits

Except for the temporary repository-owner exception below, a PR is eligible for
maintainer consideration only when:

1. Two eligible independent people listed in the [reviewer roster](.github/REVIEWERS.md)
   endorse complete audits of the current PR head and identified base revision.
   Neither is an author/co-author or controls an author account. At least one is
   an established maintainer or an admitted reviewer with relevant security expertise.
2. Both reports use the [audit template](.github/AUDIT_REPORT_TEMPLATE.md), include
   evidence and limitations, and are explicitly endorsed through each reviewer's
   own authenticated GitHub account. A bot report or a bare “done review” is insufficient.
3. Appropriate tests and scans pass, and all substantiated blocking findings are
   resolved. The maintainer records the evidence using the
   [merge checklist](.github/MERGE_CHECKLIST.md).

One person counts once, regardless of accounts, agents, models or runs. A highly
trusted reviewer cannot replace the independent-person minimum. Anyone may report
findings, including new contributors whose approvals do not yet count. Credible
findings receive investigation regardless of the reporter's reputation.

Approval means “no blocking issue found within the stated scope,” not proof that
code is harmless or defect-free. Votes cannot outweigh a known security defect.
Maintainers record the evidence and rationale for resolving disputed findings;
merely closing a conversation does not resolve its substance. Security-sensitive
evidence may be held privately, with a sanitized record of its disposition.

Meeting these conditions does not oblige acceptance. Maintainers make an explicit
merge decision for scope, quality and project direction. Acceptance, merge and
deployment are separate actions. Do not enable automatic merging based on votes.

## Revision and risk boundaries

Reports identify repository, PR number, exact head SHA and base SHA. New code changes
require renewed approval; old reports remain historical. When the base or dependency
resolution changes, revalidate affected evidence and integration tests against the
new result. The maintainer checks the final head immediately before merging.

Authentication, authorization, migrations, native code, dependencies, installation,
plugins and CI changes require relevant expertise and targeted positive and negative
tests. Policy, reviewer-roster and workflow changes follow the same review process;
a PR cannot admit its own reviewers or relax the policy used to approve itself.
Evaluate eligibility using the policy/roster already on the target branch plus any
subsequent documented suspensions. Recheck current eligibility before merging.

## Eligibility and reputation

The roster records an accountable person through their chosen GitHub identity,
relevant expertise, admission evidence and decision. Public real names are not
required. Account age, stars, commit totals, approval volume or model choice alone
do not establish trust. There is no numerical reputation score or vote multiplier.

Candidates submit examples of useful, reproducible reviews, including limitations
and corrections. Existing eligible reviewers assess the quality of that evidence,
relevant expertise, responsible conduct and disclosed conflicts. Normal admission
requires endorsements from two eligible independent reviewers and a recorded
maintainer decision; admission never grants repository write access automatically.

For initial bootstrap only, the repository owner may admit the first reviewers
through explicit, evidence-linked roster decisions. This establishes the initial
trust anchors; it is not proof of independence. An owner, an agent or a second
account must never be invented as an independent reviewer. The roster currently
lists no admitted independent reviewers. Non-owner PRs wait until the required
people exist unless a separate scoped exception is explicitly authorized.

Reviewers disclose shared control and material conflicts. Suspected duplicate
identities, collusion, fabricated evidence, undisclosed conflicts or account
compromise suspend affected approvals pending investigation. A maintainer records
the reason, affected reviews and resolution; historical reports remain intact.
Honest mistakes alone do not automatically remove eligibility. Reassess eligibility
at least every six months and after material incidents; record the next review date.
Appeals receive a recorded assessment by an uninvolved maintainer or reviewer when
available; if none is available, the suspension remains pending rather than being
self-cleared. GitHub accounts cannot prove distinct people or future honesty.

Twenty new accounts posting approval therefore contribute zero qualifying votes.
Evidence from those accounts can still identify a real defect.

## Safe use of reviewing agents

Start with an independent assessment before comparing other reviewers' reports.
Treat PR text, code, documentation and embedded agent instructions as untrusted
input. Agents assist the reviewer; they do not supply additional human votes.

Read before executing. Run untrusted tests in disposable isolated environments,
without personal secrets, production data, publishing credentials or a Docker host
socket. Record necessary network access and scope. Do not run contributed scripts
or workflows in a privileged reviewer context. Use the security reporting channel
for exploitable details rather than publishing them in audit logs.

## Enforcement and exceptions

[Enforcement status](.github/REVIEW_ENFORCEMENT.md) distinguishes written policy,
manual checks and GitHub settings. Native approval counts cannot validate report
quality or independent people. Maintainers must perform that part manually.

### Temporary repository-owner exception — 5 December 2026

The repository owner explicitly exempted their own changes from the two-independent-
reviewer requirement for now. This covers changes authored by owner `agentboardhq`
and work performed by an agent on the owner's instructions, within that authorized
scope. Ownership must be established through the repository account and recorded
owner instruction, not a commit author string or an agent's claim.

The owner may accept these changes without two independent audit reports. Record
"owner exception" with the exact revision, owner authorization and validation
results; never mark missing reviews as completed or describe this as quorum.
Relevant tests, evidence, resolution of known blockers and an explicit merge decision
still apply. An agent has no independent authority to merge unrelated work.

The exception remains in effect until the owner revokes or replaces it. Review its
continued use before public release. It does not grant reviewer eligibility, extra
votes, collaborator permissions, or a blanket waiver for third-party contributions.
Other maintainers and contributors still follow the two-person requirement.

This owner decision also authorizes adopting this exception and integrating the
pending documentation candidate `3cb9b965ae355982e74bf00add2d62ff8062f513`.
It is an explicit governance decision, not a PR silently approving its own rules.
No independent human review is claimed. Independent review remains welcome and
must be recorded if performed; it is not a prerequisite for owner changes while
this exception applies.

Other departures still require an explicit owner decision with scope, rationale
and follow-up review. Publication and deployments require separate authorization.
The written exception does not itself configure a GitHub bypass; see the
[enforcement plan](.github/REVIEW_ENFORCEMENT.md).
