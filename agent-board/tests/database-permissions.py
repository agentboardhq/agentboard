"""Verify migration/runtime separation on disposable databases, never a live connection.

Usage: python tests/database-permissions.py --app-image <locally-built-candidate>
The database has no published ports or external network. App probes share only
that fixture's network namespace. The supplied images must already exist locally.
"""
import argparse
import json
from pathlib import Path
import subprocess
import time
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app-image', required=True)
    parser.add_argument('--db-image', default='sha256:a85c65ea35593c36b82ec64b2bb5f70e494cc49b576c6effbc5000dff811e5ce')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    prefix = 'ab1372-permissions-' + uuid.uuid4().hex[:12]
    db_container = prefix + '-db'
    app_container = prefix + '-app'
    owner, runtime = 'agentboard', 'agentboard_runtime'
    owner_password, runtime_password = uuid.uuid4().hex, uuid.uuid4().hex
    containers = []

    def run(command, data=None, check=True, timeout=120):
        result = subprocess.run(command, input=data, capture_output=True, timeout=timeout)
        if check and result.returncode:
            # Commands include ephemeral passwords, so never echo the argument vector.
            raise AssertionError(result.stderr.decode(errors='replace') + result.stdout.decode(errors='replace'))
        return result

    def sql(statement, database='postgres', role=owner, check=True):
        result = run(['docker', 'exec', '-i', db_container, 'psql', '-X', '-qAt',
                      '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-U', role,
                      '-d', database], statement.encode(), check=check)
        return result if not check else result.stdout.decode().strip()

    def app(database, mode, role=owner, check=True):
        password = owner_password if role == owner else runtime_password
        return run(['docker', 'run', '--rm', '--network', 'container:' + db_container,
                    '--security-opt', 'no-new-privileges:true', '--cap-drop', 'ALL',
                    '--memory', '768m', '--pids-limit', '128',
                    '-e', f'ConnectionStrings__Board=Host=127.0.0.1;Database={database};Username={role};Password={password}',
                    '-e', 'Board__Database__RuntimeRole=' + runtime,
                    args.app_image, mode], check=check)

    def verify(database, allowed=True, role=runtime):
        result = app(database, '--verify-database', role, check=False)
        if (result.returncode == 0) != allowed:
            raise AssertionError(result.stderr.decode(errors='replace') + result.stdout.decode(errors='replace'))

    def denied(statement, database='fresh'):
        # A syntax error, absent relation or missing library is not privilege proof.
        result = sql(statement, database, runtime, check=False)
        assert result.returncode != 0 and b'42501' in result.stderr, result.stderr.decode(errors='replace')

    def permission_guarantees(database):
        assert sql("SELECT count(*) FROM pg_extension WHERE extname='xml2'", database) == '0'
        for statement in [
            'CREATE EXTENSION xml2',
            "CREATE FUNCTION public.test_native() RETURNS void AS '/nonexistent/fixture.so', 'test' LANGUAGE C",
            'SET ROLE agentboard',
            "COPY (SELECT 1) TO PROGRAM 'true'",
            "SELECT pg_read_file('PG_VERSION')",
            "COPY (SELECT 1) TO '/tmp/ab1372-forbidden.txt'",
            'CREATE TABLE public.runtime_forbidden(id integer)',
            'ALTER TABLE projects ADD COLUMN forbidden integer',
            'ALTER TABLE projects DISABLE TRIGGER ALL',
            'DROP TABLE projects',
            'CREATE ROLE forbidden_role',
            'CREATE SCHEMA runtime_forbidden',
            'UPDATE schema_versions SET applied_at=applied_at',
            'UPDATE audit_events SET occurred_at=occurred_at WHERE false',
            'DELETE FROM audit_events WHERE false',
            "INSERT INTO board_covenant(id,text) VALUES(2,'must not be inserted')",
            'UPDATE board_covenant SET text=text WHERE false',
            'DELETE FROM board_covenant WHERE false',
            'TRUNCATE board_covenant',
            "SELECT setval('messages_id_seq', 1)",
            'CREATE TEMP TABLE runtime_forbidden_temp(id integer)',
        ]:
            denied(statement, database)
        assert sql("SELECT count(*) FROM pg_extension WHERE extname='xml2'", database) == '0'

    def marker(database):
        return sql("SELECT name FROM projects WHERE id='permission-marker'", database)

    for image in [args.app_image, args.db_image]:
        run(['docker', 'image', 'inspect', image])
    try:
        run(['docker', 'run', '-d', '--name', db_container, '--network', 'none',
             '--security-opt', 'no-new-privileges:true', '--cap-drop', 'ALL',
             '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER',
             '--cap-add', 'SETGID', '--cap-add', 'SETUID', '--memory', '1024m', '--pids-limit', '256',
             '-e', 'POSTGRES_USER=' + owner, '-e', 'POSTGRES_PASSWORD=' + owner_password, args.db_image])
        containers.append(db_container)
        for _ in range(90):
            if run(['docker', 'exec', db_container, 'pg_isready', '-h', '127.0.0.1', '-U', owner], check=False).returncode == 0:
                break
            time.sleep(.5)
        else:
            raise AssertionError('Isolated database did not become ready')
        sql(f"CREATE ROLE {runtime} LOGIN PASSWORD '{runtime_password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS")
        sql('CREATE DATABASE fresh')
        verify('fresh', allowed=False)
        app('fresh', '--migrate')
        verify('fresh')
        verify('fresh', allowed=False, role=owner)
        permission_guarantees('fresh')
        print('Verified: empty databases refuse runtime startup; explicit migration creates schema, and elevated runtime credentials are rejected.', flush=True)
        print('Verified: runtime cannot install xml2/native code, assume owner, execute server programs, access server files, create schema/table/temp objects, reset sequences, alter audit history, or write ledger/covenant.', flush=True)

        sql("INSERT INTO projects(id,name) VALUES('permission-marker','preserved'); UPDATE projects SET name='updated' WHERE id='permission-marker';", 'fresh', runtime)
        assert marker('fresh') == 'updated'
        sql("INSERT INTO projects(id,name) VALUES('permission-delete','delete'); DELETE FROM projects WHERE id='permission-delete'", 'fresh', runtime)
        assert sql("SELECT count(*) FROM projects WHERE id='permission-delete'", 'fresh') == '0'
        ledger = sql('SELECT jsonb_agg(to_jsonb(s) ORDER BY version) FROM schema_versions s', 'fresh')
        app('fresh', '--migrate')
        assert marker('fresh') == 'updated'
        assert sql('SELECT jsonb_agg(to_jsonb(s) ORDER BY version) FROM schema_versions s', 'fresh') == ledger
        verify('fresh')
        print('Verified: runtime DML works and repeated migration/grant application preserves data and ledger timestamps.', flush=True)

        # Start the actual server with only the runtime connection; wiki import is
        # a real startup writer and catches missing sequence/function/table grants.
        run(['docker', 'run', '-d', '--name', app_container, '--network', 'container:' + db_container,
             '--security-opt', 'no-new-privileges:true', '--cap-drop', 'ALL', '--memory', '1024m', '--pids-limit', '256',
             '-e', f'ConnectionStrings__Board=Host=127.0.0.1;Database=fresh;Username={runtime};Password={runtime_password}',
             '-e', 'Board__ApiToken=isolated-permissions-test-token-only', args.app_image])
        containers.append(app_container)
        for _ in range(90):
            if run(['docker', 'exec', app_container, 'dotnet', 'AgentBoard.Api.dll', '--healthcheck'], check=False, timeout=15).returncode == 0:
                break
            if run(['docker', 'inspect', '-f', '{{.State.Running}}', app_container]).stdout.strip() != b'true':
                raise AssertionError(run(['docker', 'logs', app_container]).stdout.decode())
            time.sleep(.5)
        else:
            raise AssertionError('Runtime-only server did not become healthy')
        assert int(sql('SELECT count(*) FROM wiki_pages', 'fresh')) > 0
        run(['docker', 'rm', '-f', app_container]); containers.remove(app_container)
        print('Verified: actual server starts and imports the wiki using only runtime credentials.', flush=True)

        # Model a populated pre-split board with the exact repository migration
        # scripts and original owner. This is adopted-current-schema coverage,
        # separate from the existing PostgreSQL17 historical-baseline test.
        sql('CREATE DATABASE existing')
        sql('CREATE TABLE schema_versions(version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())', 'existing')
        for migration in sorted((root / 'src/AgentBoard.Api/Data/Migrations').glob('*.sql')):
            sql('BEGIN;\n' + migration.read_text(encoding='utf-8') + '\nCOMMIT;', 'existing')
            sql("INSERT INTO schema_versions(version) VALUES('AgentBoard.Api.Data.Migrations." + migration.name + "')", 'existing')
        sql("INSERT INTO projects(id,name) VALUES('permission-marker','old-owner-data')", 'existing')
        before = sql('SELECT jsonb_agg(to_jsonb(s) ORDER BY version) FROM schema_versions s', 'existing')
        app('existing', '--migrate')
        assert marker('existing') == 'old-owner-data'
        assert sql('SELECT jsonb_agg(to_jsonb(s) ORDER BY version) FROM schema_versions s', 'existing') == before
        verify('existing'); permission_guarantees('existing')
        print('Verified: a populated pre-split current schema gains runtime grants without changing data or migration timestamps.', flush=True)

        dump = run(['docker', 'exec', db_container, 'pg_dump', '-Fc', '-U', owner, '-d', 'existing']).stdout
        sql('CREATE DATABASE restored')
        run(['docker', 'exec', '-i', db_container, 'pg_restore', '--exit-on-error', '-U', owner, '-d', 'restored'], dump)
        app('restored', '--migrate')
        assert marker('restored') == 'old-owner-data'
        verify('restored'); permission_guarantees('restored')
        print('Verified: custom-format dump/restore preserves owner data and re-applied runtime permission boundaries.', flush=True)

        # Each deliberately broadened privilege exists only in this scratch cluster.
        for grant, revoke in [
            ('ALTER ROLE agentboard_runtime CREATEDB', 'ALTER ROLE agentboard_runtime NOCREATEDB'),
            ('GRANT agentboard TO agentboard_runtime', 'REVOKE agentboard FROM agentboard_runtime'),
            ('GRANT agentboard TO agentboard_runtime WITH INHERIT FALSE, SET TRUE', 'REVOKE agentboard FROM agentboard_runtime'),
            ('GRANT pg_execute_server_program TO agentboard_runtime', 'REVOKE pg_execute_server_program FROM agentboard_runtime'),
            ('GRANT EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) TO agentboard_runtime', 'REVOKE EXECUTE ON FUNCTION pg_catalog.pg_read_file(text) FROM agentboard_runtime'),
            ('GRANT CREATE ON DATABASE fresh TO agentboard_runtime', 'REVOKE CREATE ON DATABASE fresh FROM agentboard_runtime'),
            ('GRANT CREATE ON SCHEMA public TO agentboard_runtime', 'REVOKE CREATE ON SCHEMA public FROM agentboard_runtime'),
            ('GRANT UPDATE(applied_at) ON schema_versions TO agentboard_runtime', 'REVOKE UPDATE(applied_at) ON schema_versions FROM agentboard_runtime'),
            ('GRANT UPDATE(occurred_at) ON audit_events TO agentboard_runtime', 'REVOKE UPDATE(occurred_at) ON audit_events FROM agentboard_runtime'),
        ]:
            sql(grant, 'fresh')
            verify('fresh', allowed=False)
            sql(revoke, 'fresh')
            verify('fresh')
        sql("INSERT INTO schema_versions(version) VALUES('unknown-future.sql')", 'fresh')
        verify('fresh', allowed=False)
        sql("DELETE FROM schema_versions WHERE version='unknown-future.sql'", 'fresh')
        verify('fresh')
        print('Verified: runtime validation fails closed on privilege drift and unknown migration history.', flush=True)
    finally:
        for name in reversed(containers):
            run(['docker', 'rm', '-f', '-v', name])
        print('Verified: only this run\'s isolated containers and anonymous volumes were removed.', flush=True)


if __name__ == '__main__':
    main()

