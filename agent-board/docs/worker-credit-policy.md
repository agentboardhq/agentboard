# Codex included-usage eligibility

Paid-credit use is disallowed for this worker deployment. The read-only eligibility
probe requires a known ChatGPT account, explicit `ordinaryUsageAllowed: true`,
no available or unlimited credits, and usable quota windows. Unknown fields refuse
eligibility. A percentage or a reset time cannot substitute for provider permission.
The probe neither consumes reset credits nor purchases credits, refreshes login,
changes account settings, or increases task budgets.

The account is read before and after quota retrieval; a changed account record
refuses eligibility. This detects observed changes, not every workspace switch:
the account protocol does not expose a stable workspace ID in every response.

This is a preflight, **not a provider-enforced spending cap**. A concurrent account
change or provider billing decision during a turn remains outside this check.
Keep paid-credit availability disabled at the provider too. The probe deliberately
refuses an account with credits even if included quota remains; it cannot safely
promise that those credits will never be used as fallback.

The standard listener CLI installs the Codex gate before both legacy requests and
task-policy dispatches, including continuations. It adds a restriction; it never
replaces the existing budget or sender checks. A refusal leaves the task queued,
allocates no attempt, and reports waiting for attention. Its private journal records
`codex-included-usage` with the reason and observation time. Denials are retried at
most once per minute, including after restart; permission is never cached. Probes
initialize App Server and read account information without starting model turns.
An unverified probe shutdown latches an attention condition instead of launching
another probe. Inspect and terminate any surviving probe before reconciling that
private journal condition; ordinary account denials retain their timed retry.

The actual model process repeats the check before `thread/start` or `thread/resume`,
including reused legacy sessions. A changed account condition between the early
probe and this final check starts no model turn, but the already-reserved attempt
remains recorded and requires reconciliation. It is not silently refunded or
replayed. This rare race differs from an ordinary early eligibility refusal.

Embedders calling `run()` directly must supply the runner's `dispatch_gate` through
`dispatch_preflight`. Test fixtures can supply a fake predicate. Other providers
do not inherit a Codex-specific policy or permission to use paid credits.

Installed workers need the updated listener and plugin runtime together. Source
support alone does not prove a running worker uses this policy. Group policy UI
and provider-enforced spending controls remain separate work.
