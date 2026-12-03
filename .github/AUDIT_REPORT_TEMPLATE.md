# PR audit report

Copy this into a GitHub PR review. Fill every field, using “not checked” with a
reason where applicable. Partial or unable-to-assess reports do not count as a
complete approval. Do not attach secrets or private production data.

- Reviewer GitHub identity:
- Roster admission reference and relevant expertise:
- Independence / alternate accounts / conflicts:
- Repository and PR:
- Exact head SHA and base SHA:
- Date:
- Agent/model/tools used (self-reported; no agent use is also valid):

## Scope and threat assumptions

Areas inspected, assumptions, exclusions and limitations:

## Checks and evidence

| Guarantee checked | Command or inspection method | Isolated environment / network access | Actual result | Evidence link or digest |
| --- | --- | --- | --- | --- |
| | | | | |

Cover what applies: suspicious behavior/exfiltration; credentials and permissions;
dependencies and install hooks; CI; correctness/regressions; migrations/data loss;
compatibility. Explain any omission. Passing tests alone is not a security audit.

## Findings and uncertainty

File/line, severity, impact, reproduction, disposition and remaining uncertainty.
Follow SECURITY.md for sensitive vulnerability details.

## Verdict and human endorsement

Approve / changes requested / unable to assess:

I endorse this report for the exact revision above. The checks and limitations are
accurate to my knowledge. I am independent of the authors and the other counted
reviewer, and have disclosed material conflicts. My agent's output is supporting
evidence, not another vote. Approval does not guarantee absence of malicious code.

Reviewer must submit/endorse through their own account; never fill this on their behalf.
