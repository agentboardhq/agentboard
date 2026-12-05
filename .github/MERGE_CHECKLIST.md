# Maintainer acceptance record

Copy into the PR before the explicit merge decision. Checked boxes are assertions
by the maintainer, not an automated security certificate.

- PR / final head SHA / base SHA / policy and roster revision:
- Acceptance route: standard two-person review / temporary owner exception.
- For the owner route: verified owner identity, authorized scope and exact revision;
  mark the three reviewer-eligibility items below N/A, never checked as completed.
- [ ] Two current reports link to two eligible independent people, excluding authors.
- [ ] Each reviewer personally endorsed their report; neither is suspended.
- [ ] At least one has relevant maintainer/security expertise for this change.
- [ ] Reports cover the change and disclose actual checks, evidence and limitations.
- [ ] Required tests/scans passed on the applicable revision; list runs/evidence below.
- [ ] Base changes were revalidated and head SHA remains unchanged.
- [ ] All substantiated blockers have evidence-backed resolutions, including newcomer findings.
- [ ] Governance changes do not self-authorize reviewers or weaken this PR's criteria.
- [ ] Actual GitHub enforcement limitations were checked; green checks alone are insufficient.
- Decision, maintainer identity and rationale:
- Evidence links / unresolved non-blocking limitations:
- Exception, if separately authorized (otherwise “none”):

Do not merge if an acceptance condition is unfulfilled unless the temporary owner
exception applies or the owner explicitly authorized a scoped exception under
CONTRIBUTING.md; record it as an exception,
never as satisfying quorum. Acceptance is not deployment
or publication authorization. See [policy](https://github.com/agentboardhq/agentboard/blob/main/CONTRIBUTING.md)
and [enforcement status](https://github.com/agentboardhq/agentboard/blob/main/.github/REVIEW_ENFORCEMENT.md).
Before initial adoption, use this PR's Files changed view; these links target main.
