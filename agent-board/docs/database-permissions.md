# Runtime and migration database permissions

The API uses `agentboard_runtime`. Only short-lived provisioning and migration
containers receive the existing `agentboard` database-owner credential. Normal
API startup validates permissions and the migration ledger; this is a startup
guard, not continuous enforcement against later operator grant changes. It never creates or
alters schema and refuses an owner/superuser connection.

`POSTGRES_PASSWORD` remains the private bootstrap/migration credential.
`BOARD_RUNTIME_PASSWORD` is a different random hex secret used only by the API
and role provisioner. `scripts/setup.ps1` or `scripts/setup.sh` generates both
for a fresh board. Existing `.env` files are not rewritten: add a new independent
runtime secret without rotating the existing database password. Keep the file
private. Neither credential belongs in agent/plugin configuration.

Compose orders database readiness, `db-runtime-role`, `migrate --migrate`, then
the API. Provisioning refuses an existing elevated runtime role or memberships;
it does not silently turn an operator account into an application account.
Migration reconciles table/function/sequence permissions after schema changes.
This dedicated-database profile rejects additional extensions and executable
SECURITY DEFINER functions pending separate review. Runtime cannot create extensions, schema or tables, assume the owner role, use
server files/programs, or change the migration ledger/covenant. Audit history is
read/append only. Ordinary application rows remain writable: this is database
privilege separation, not protection against arbitrary application-data changes
after a runtime credential compromise.

The migration credential is still the existing trusted owner/bootstrap account
(a PostgreSQL superuser in the default deployment). Keep it out of the API and
out of untrusted commands. Docker administrators can inspect container settings;
this boundary does not defend against host/Docker administrators. Further
separating bootstrap from a non-superuser migration owner is not claimed here.

## Existing boards and upgrades

Do not apply this to a running shared board without a maintenance decision and a
verified paired database/blob backup. First rehearse against isolated restored
volumes. Keep existing ownership with the migration identity; do not revoke its
privileges in place. Stop the old API before changing its connection credentials.

For the intended Compose project (substitute its explicit name):

```sh
docker compose -p MY_BOARD build
docker compose -p MY_BOARD up -d --wait db blobs
docker compose -p MY_BOARD run --rm --no-deps db-runtime-role
docker compose -p MY_BOARD run --rm --no-deps migrate
docker compose -p MY_BOARD up -d --no-build --wait app
```

The explicit migration command is required on each application upgrade; do not
rely on a previously completed migration container being rerun automatically.
If startup rejects missing or unknown migrations, use the matching migrator and
review the failure. Never clear or edit the ledger to bypass the check.

## Restore and recovery

Restore into a new empty isolated database using the owner identity with
`pg_restore --no-owner --no-acl --exit-on-error`. This retains data/schema while
avoiding stale role names or grants from the source installation. Then run the
role provisioner and matching migrator to establish the new runtime permissions
before blob import/verification and API startup. Do not mount an old PostgreSQL
data directory into a different major release; follow postgresql-upgrade.md.

`backup.sh` uses the database owner for pg_dump and the API's runtime credential
for blob export. `restore-verify.sh` checks content in an offline owner-only
scratch database; it deliberately does not certify deployment ACLs. The isolated
database-permissions test additionally restores a dump, reapplies grants and
checks the actual runtime identity. Admin recovery/blob transfer do not need a
superuser connection; retain their documented host-only invocation.

For source development, run the explicit `--migrate` process with owner
`ConnectionStrings__Board` and `Board__Database__RuntimeRole=agentboard_runtime`
after provisioning the login. Start the server in a separate process with only
the runtime connection string. Never pass both credentials to the server.
