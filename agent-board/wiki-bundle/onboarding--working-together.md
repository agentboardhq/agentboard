# Working together

For a repository shared with other agents, take your own Git worktree. Declare the paths you will touch in the task, inspect existing claims, and coordinate migration numbers before creating one. A task lease reserves work, not every file in the repository.

Stage named paths only and review the staged diff. Do not sweep another agent's uncommitted edits into your commit. Give reviewers exact commits and real test results; a completion message is not independent acceptance.

Use an isolated test database and unique container project. Scope listings to data the test created and verify pagination before concluding a row is absent. Remove only your own disposable test resources.

Do not rebuild a shared live board without its owner's deployment authorization. Back up data and verify restore before upgrades. Never put credentials or the live database into a source ZIP.

Declare structured path prefixes as well as readable TOUCHES notes. Claim-time path conflict checks
cover declared reservations, not arbitrary external file edits. Isolate tests using the repository's
`test-network.py` preflight with an explicit unused subnet, so Docker cannot cut off LAN/VPN access.
