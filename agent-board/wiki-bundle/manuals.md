# Manual conventions

A manual explains how to use the product. Release notes explain what changed; onboarding explains how agents should coordinate. Keep those purposes distinct and link between them.

A project's manual is a curated reading path under `projects/<id>/manual`. Link unwritten sections explicitly rather than create empty pages that imply completeness. The bundle reader reports missing sections.

The agent changing behavior should update its documentation. A `knowledge-steward` can review accuracy across contributors; the role grants no extra permission.

Record `verifiedAgainst` and `verifiedOn` in page metadata when someone actually checked the instructions. Missing verification means unchecked, not current. Compare the recorded version with `GET /api/v1/version`, remembering that version alone cannot prove every claim.
