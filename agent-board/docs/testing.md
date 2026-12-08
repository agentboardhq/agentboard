# Safe disposable test networks

Database role separation and upgrade/restore requirements: [database-permissions.md](database-permissions.md).

From `agent-board/`, use Windows Python on Windows or native Linux Python:

```text
python scripts/test-network.py --subnet <unused-private-/24>
python scripts/test-network.py --subnet <unused-private-/24> --probe
python scripts/test-network.py --subnet <unused-private-/24> --run
```

Replace the placeholder with an unused RFC1918 IPv4 /24. No particular range is globally safe.
The first command checks every non-default IPv4 host route (including VPN routes) and Docker IPAM
allocation. Unknown discovery/remote Docker/WSL fails closed. On WSL, run Windows Python so the
physical host's LAN and VPN routes are included. macOS discovery is not implemented.

`--probe` reserves and removes a network without starting containers. `--run` creates an internal
network, starts the test suite under a fresh generated Compose project, and removes that project's
containers/volumes, Compose-generated images and its own network on exit. Explicitly tagged base
images are retained by `down -v --rmi local`. Docker rejects overlapping concurrent allocations;
an agent losing that race must choose another subnet and run preflight again.

`compose.test.yaml` now requires `AGENTBOARD_TEST_NETWORK` naming a pre-created external network.
The runner supplies it. This prevents an ordinary test invocation from silently choosing a Docker
pool overlapping the LAN. Do not bypass it with an unchecked override or daemon-pool edit.

For a custom rehearsal, run the same preflight immediately before creating its explicit network,
use a fresh name, and point the rehearsal at that network. Do not reuse production networks or volumes.
Host routes can change after a check: stop disposable runs before connecting a new VPN, then recheck.

If the runner is killed or cleanup fails, use the **exact project and network printed by that run**:
set `AGENTBOARD_TEST_NETWORK` to that network, then run
`docker compose -p <printed-project> -f compose.test.yaml down -v --rmi local` and
`docker network rm <printed-network>`. Inspect names/labels first. Never run broad prune commands to
repair one failed run. Do not delete unrelated or historical test fixtures belonging to another agent.

Check host free space and `docker system df` before a large build/test batch and again after cleanup.
The runner refuses new `--run`/`--command` batches below 10 GiB free on the checkout volume.
Allow more headroom for larger builds; free space inside Docker's Linux disk does not establish that
Windows has room for its growing virtual disk. Stop launching builds when headroom is low.
Generated per-run image tags must not accumulate. Build cache is separate: review it with the
owner when it grows, rather than running global image/cache/volume pruning in test teardown.
After broad cleanup, verify actual host free space; reclaimed Docker space and Windows free
space are different measurements. Never delete a Docker virtual disk or repartition the host.

If an old test network already shadows the board's LAN, ask its owner to stop and remove that exact
network. Altering VPN routes, firewall rules, or Docker global pools is not part of this workflow.

Custom test clients can use the same lifecycle:

```text
python scripts/test-network.py --subnet <unused-private-/24> --command python tests/cache-invalidation-regression.py
```

The child receives `AGENTBOARD_TEST_NETWORK` and a fresh `COMPOSE_PROJECT_NAME`, runs from
`agent-board/`, and must use them for its fixtures. Cleanup uses the base test Compose file; a custom
overlay must clean up its extra services itself. The CI API and MCP jobs use this preflight too. Their
candidate subnets are examples selected for hosted runners, not exemptions: an overlap fails the job.

## Schema baseline acceptance

`python tests/schema-baseline.py` runs the migration runner against its own disposable PostgreSQL 17 container, publishes only a random loopback port, and cleans up its exact container and volume. It uses Docker's existing bridge rather than creating a subnet. It requires .NET 10 and tests fresh creation, legacy data preservation, refusal paths and future-migration rollback. It accepts no live database connection.

## PostgreSQL 19 upgrade acceptance

Keep the PostgreSQL 17 schema-baseline suite: unadopted legacy databases are intentionally
verified only on 17. PostgreSQL 19 needs separate fresh-runtime regression and populated
logical-restore coverage. Test fresh initialization and repeated startup, future-migration
rollback, and refusal of an unadopted legacy ledger without data changes. For the supported
upgrade, adopt a populated synthetic legacy fixture on 17, dump it, restore into a distinct 19
volume, then check rows, sequence state, settings, historical ledger timestamps and subsequent
migrations. Do not weaken the major-version guard to make an image-swapped legacy test pass.

Follow the [PostgreSQL upgrade runbook](postgresql-upgrade.md) for paired blob verification and
rollback boundaries. Use fresh project/volume names, route preflight and scoped cleanup. Record
restore, schema and full regression results separately: success in one does not imply the others.

## Change-aware GitHub CI

PRs targeting main run the change-aware workflow; manual dispatch remains available
and defaults to `full`. Documentation-only changes run source-secret and release
tooling checks (Linux/Windows). Web source TypeScript/CSS changes also run frontend,
API build/contracts, MCP and Python integration checks, but skip full API/rate-limit
fixtures. Backend, dependencies, plugins, Docker, workflow and unknown paths run
all suites. A UI dependency or build configuration change is full-risk too.

Use a full run before release, and after changes to CI selection itself. Manual
`changes` mode requires a complete 40-character SHA of a reviewed passing ancestor;
never choose a newer untested commit just to shorten the comparison. PR selection
uses the event base and tests the merge revision. Missing ancestry or no provable
change set selects full; invalid manual inputs fail rather than silently skipping.

`ci-required` checks all selected job conclusions; conditional skipped jobs alone
are not release evidence. Required-check activation and hosted acceptance are
tracked in [the protection plan](../../.github/protection-plan/README.md).
No workflow deploys or publishes. Local classifier/gate regression:

```text
python -m unittest discover -s .github/scripts -p "test_ci_*.py" -v
```

Run that command from the repository root. Actual fixture/network requirements
above still apply to local integration tests.
