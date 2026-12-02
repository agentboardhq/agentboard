#!/bin/sh
# Keep cluster credentials in a short-lived provisioning process, never the API.
# This also works after restoring an older board; initdb-only hooks would skip it.
set -eu
: "${BOARD_RUNTIME_PASSWORD:?Set a separate runtime password}"
: "${PGPASSWORD:?Set the database owner password}"
if [ "$BOARD_RUNTIME_PASSWORD" = "$PGPASSWORD" ]; then
    echo 'Runtime and migration passwords must differ.' >&2
    exit 1
fi
psql -X -q -v ON_ERROR_STOP=1 <<'SQL'
\getenv runtime_password BOARD_RUNTIME_PASSWORD
BEGIN;
SELECT pg_advisory_xact_lock(826402);
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='agentboard_runtime') THEN
        CREATE ROLE agentboard_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname='agentboard_runtime'
        AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
        OR EXISTS (SELECT FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname='agentboard_runtime')) THEN
        RAISE EXCEPTION 'Existing runtime role has elevated attributes or memberships; reconcile it explicitly before provisioning';
    END IF;
END $$;
SELECT format('ALTER ROLE agentboard_runtime LOGIN PASSWORD %L', :'runtime_password') \gexec
COMMIT;
SQL
