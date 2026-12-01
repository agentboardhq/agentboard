# Shared listener advisory capacity provider

The canonical Python listener exports `CAPACITY_PROVIDER_VERSION = 1` and accepts
`run(..., *, capacity_provider=None)`. Existing callers retain their persisted
`lifetime_turn_limit` gate. There is no new config or CLI switch in the listener.

An embedding host can supply a callable with this signature:

```python
def capacity_provider(message, *, attempts, lifetime_limit):
    return True  # Only after the host validates its separately approved capacity.
```

The callback replaces only the lifetime gate for execution-mode dispatch. It runs
for the oldest eligible pending request after the existing execute, session-limit,
attention, active-turn and pending-report gates. `message` is a fresh decoded copy;
mutating it cannot rewrite the persisted or dispatched request. `attempts` is the
existing durable attempt count and `lifetime_limit` is the original configured cap.
Neither is reset or rebound by this interface.

Only literal booleans are accepted. False leaves the request pending without an
attempt, task claim or runner construction. An exception or invalid return fails
closed with a sanitized error before attempt allocation. Dry runs never invoke it.
The listener rechecks cancellation/deadline after the callback and immediately
before runner start; hosts must also check their deadline/stop state inside any
slow guarded start before invoking the model.

## Authority remains in the host

Availability is advisory and can race revocation or other consumers. A True result
is not an execution reservation. The embedding host must hold the listener lock,
validate current runtime and local state, reserve server authority, persist its
receipt, recheck authority/stop and persist a launch-consumed marker before starting
its model. The local allowance host requires version 1 and `max_turns == 1` for this
opt-in path. It cannot mix additional-turn and legacy dispatch in one session.

A refusal after the listener allocates an attempt preserves that attempt and marks
it needs-attention; the lease is released and no automatic retry is performed.
A pending false result can be checked again on a later poll without consuming work.
This interface neither creates grants nor installs runtimes or starts live workers.

Regression coverage: `integrations/runner/test_capacity.py`, alongside the existing
worker suite. Run from that directory with `python -m unittest discover -p 'test_*.py'`.
