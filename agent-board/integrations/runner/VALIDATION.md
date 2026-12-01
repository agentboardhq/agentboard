# Historical worker validation

These are scoped September 2026 records, not a claim that the current release has
passed every acceptance gate. Repeat tests for the selected release and deployment.

## Recorded checks

- The packaged extension regression run passed 21 tests. Plugin manifest and worker
  skill validators passed. Running status and a requested stop were checked separately.
- A real model turn started after a 90-second delay using synthetic board data in
  an isolated profile. It wrote and read back a fixed fixture marker and released
  the fixture claim for review. An initial approval request failed closed; the later
  run preserved the user's existing sandbox selection rather than weakening policy.
- Direct synthetic hook execution returned metadata with hashed filenames and no
  continuation output. This did not establish native host hook activation.
- An earlier 15-test run covered transactional cursors, deduplication, binding
  rejection, restart quarantine, cross-process exclusion, identity verification,
  dry-run behavior, simulated idle time, intake during a turn, failure blocking,
  retries, malformed pages and subprocess notification ordering.
- Read-only intake and the App Server initialize handshake were exercised separately;
  those checks did not start a model or mutate board data.
- A delayed loopback fixture produced exactly one fake App Server review. A fake
  server proves transport behavior, not model behavior.

## Limits

These records do not establish a wall-clock two-hour production soak, installed
plugin pickup in a fresh host session, actual logon-trigger execution, or unattended
production task execution. A synthetic real-model fixture is not a live deployment
acceptance test. Startup registration was previewed, not installed. Native hook
trust review and permission checks remain necessary.

Use the current runner README and test suite for configuration and verification.
Never infer permission to enable a worker from this historical validation record.
