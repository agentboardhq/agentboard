"""Exercise the real migration runner against disposable PostgreSQL databases.

Requires .NET 10, Docker and postgres:17-bookworm. Creates its own loopback-only
container; never accepts a live connection. No application or wiki data is copied.
"""
from pathlib import Path
import os
import subprocess
import tempfile
import time
import uuid

root = Path(__file__).resolve().parents[1]
data = root / 'src/AgentBoard.Api/Data'
container = 'agentboard-baseline-test-' + uuid.uuid4().hex[:12]
password = uuid.uuid4().hex

def run(args, **kwargs):
    return subprocess.run(args, capture_output=True, check=True, **kwargs)

def sql(statement, database='postgres'):
    return run(['docker','exec','-i',container,'psql','-X','-qAt','-U','agentboard',
                '-d',database,'-v','ON_ERROR_STOP=1'], input=statement.encode()).stdout.decode().strip()

def snapshot(database):
    # Row content, legacy ledger timestamps and identity sequence state must survive adoption.
    tables = sql("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'schema_versions' ORDER BY tablename",database).splitlines()
    parts = [f'SELECT \'{t}\' AS name, coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),\'[]\') AS rows FROM "{t}" t' for t in tables]
    rows = [sql('SELECT jsonb_agg(to_jsonb(s) ORDER BY name) FROM ('+' UNION ALL '.join(parts)+') s',database)]
    rows.append(sql("SELECT jsonb_agg(to_jsonb(v) ORDER BY version) FROM schema_versions v WHERE version<>'AgentBoard.Api.Data.Migrations.001_baseline.sql'",database))
    rows.append(sql("SELECT jsonb_agg(to_jsonb(s) ORDER BY sequencename) FROM pg_sequences s WHERE schemaname='public'",database))
    return rows

with tempfile.TemporaryDirectory(prefix='agentboard-baseline-') as work:
    work = Path(work)
    project = root / 'tests/SchemaBaseline/SchemaBaseline.csproj'
    for variant in ['base','future','current']:
        result = run(['dotnet','build',str(project),'-o',str(work/variant),'-v','quiet',f'-p:IncludeFuture={str(variant=="future").lower()}',f'-p:IncludeCurrent={str(variant=="current").lower()}'])
        print(result.stdout.decode().strip(),flush=True)
    started = False
    try:
        run(['docker','run','-d','--name',container,'-p','127.0.0.1::5432',
             '-e','POSTGRES_USER=agentboard','-e','POSTGRES_PASSWORD='+password,'postgres:17-bookworm'])
        started = True
        # The image's initialization server accepts Unix sockets before restarting.
        # Wait for TCP so a fast CI runner cannot migrate against that temporary server.
        for _ in range(60):
            if subprocess.run(['docker','exec',container,'pg_isready','-h','127.0.0.1','-U','agentboard'],capture_output=True).returncode==0: break
            time.sleep(0.5)
        else: raise RuntimeError('Test database did not start')
        port = run(['docker','port',container,'5432']).stdout.decode().strip().split(':')[-1]
        sql('CREATE ROLE baseline_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT')
        def migrate(db, variant='base', fail=False, expect=True):
            env=os.environ.copy()
            env['BASELINE_TEST_CONNECTION']=f'Host=127.0.0.1;Port={port};Database={db};Username=agentboard;Password={password}'+(';Options=-c agentboard.test_fail=on' if fail else '')
            result=subprocess.run(['dotnet',str(work/variant/'SchemaBaseline.dll')],env=env,capture_output=True,timeout=90)
            if (result.returncode==0)!=expect: raise AssertionError(result.stderr.decode())

        sql('CREATE DATABASE baseline_fresh')
        migrate('baseline_fresh')
        assert sql('SELECT count(*) FROM schema_versions','baseline_fresh')=='1'
        assert sql("SELECT state FROM upload_policy",'baseline_fresh')=='unconfigured'
        assert sql("SELECT state FROM first_agent_setup",'baseline_fresh')=='pending'
        assert sql("SELECT string_agg(id,',' ORDER BY id) FROM projects",'baseline_fresh')=='agentboard,board,unassigned'
        assert sql('SELECT count(*) FROM wiki_pages','baseline_fresh')=='0'
        before=snapshot('baseline_fresh');migrate('baseline_fresh');assert snapshot('baseline_fresh')==before
        print('Verified: fresh baseline seeds only system defaults, leaves wiki to Markdown and is idempotent.',flush=True)

        sql('CREATE DATABASE baseline_legacy TEMPLATE baseline_fresh')
        legacy=(data/'Baseline/legacy-versions.txt').read_text().splitlines()
        sql('TRUNCATE schema_versions;'+''.join("INSERT INTO schema_versions(version,applied_at) VALUES ('"+v+"','2026-01-01');" for v in legacy),'baseline_legacy')
        sql("INSERT INTO projects(id,name) VALUES('customer-project','Customer project'); INSERT INTO channels(name,project_id) VALUES('customer-channel','customer-project'); INSERT INTO messages(channel,sender,body,kind,client_message_id) VALUES('customer-channel','fixture','preserve this record','message','00000000-0000-0000-0000-000000000099'); UPDATE upload_policy SET state='disabled';",'baseline_legacy')
        before=snapshot('baseline_legacy')
        migrate('baseline_legacy')
        assert snapshot('baseline_legacy')==before
        assert sql('SELECT count(*) FROM schema_versions','baseline_legacy')=='58'
        migrate('baseline_legacy');assert snapshot('baseline_legacy')==before
        print('Verified: legacy adoption preserves all rows, settings, sequence state and 57 historical ledger timestamps.',flush=True)

        for name,change in [
            ('partial',"DELETE FROM schema_versions WHERE version LIKE '%056_%'"),
            ('drift','ALTER TABLE messages ADD COLUMN unexpected text'),
            ('unknown',"INSERT INTO schema_versions(version) VALUES('unrecognized.sql')"),
            ('untracked','TRUNCATE schema_versions')]:
            db='baseline_'+name
            sql(f'CREATE DATABASE {db} TEMPLATE baseline_legacy')
            sql("DELETE FROM schema_versions WHERE version LIKE '%001_baseline.sql';"+change,db)
            before=snapshot(db);migrate(db,expect=False);assert snapshot(db)==before
            assert sql("SELECT count(*) FROM schema_versions WHERE version LIKE '%001_baseline.sql'",db)=='0'
        print('Verified: incomplete history, unknown migrations, schema drift and untracked databases are refused without data changes.',flush=True)

        for name, template in [('baseline_current_fresh','baseline_fresh'),('baseline_current_adopted','baseline_legacy')]:
            sql(f'CREATE DATABASE {name} TEMPLATE {template}')
            if name == 'baseline_current_adopted':
                sql("DELETE FROM schema_versions WHERE version LIKE '%001_baseline.sql'",name)
            # Existing tasks must keep their execution state and original create deadline when planning
            # becomes mutable. Include every stored state and both dated/undated rows before migration.
            sql("""
                INSERT INTO channels(name,project_id) VALUES ('planning-upgrade','unassigned');
                INSERT INTO tasks(channel,title,body,state,assignee,lease_expires_at,created_by,client_task_id,
                                  version,not_before,due_at,path_prefixes)
                SELECT 'planning-upgrade','Preserve '||s,'existing brief',s,
                       CASE WHEN s='claimed' THEN 'fixture-holder' END,
                       CASE WHEN s='claimed' THEN '2099-01-01'::timestamptz END,
                       'fixture-creator',gen_random_uuid(),7,'2027-01-01'::timestamptz,
                       CASE WHEN s<>'open' THEN '2027-02-01T10:30:00+02:00'::timestamptz END,
                       ARRAY['fixture/reserved/']
                FROM unnest(ARRAY['open','claimed','done','cancelled']) s;
                """,name)
            tasks_before=sql("SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM tasks t WHERE channel='planning-upgrade'",name)
            migrate(name,'current')
            tasks_after=sql("SELECT jsonb_agg(to_jsonb(t)-'estimated_work_hours'-'planned_start_at'-'creation_planning'-'creation_parent_id' ORDER BY id) FROM tasks t WHERE channel='planning-upgrade'",name)
            assert tasks_after==tasks_before
            assert sql("""
                SELECT count(*) FROM tasks WHERE channel='planning-upgrade'
                AND estimated_work_hours IS NULL AND planned_start_at IS NULL
                AND (creation_planning->>'dueAt')::timestamptz IS NOT DISTINCT FROM due_at
                AND creation_planning ?& ARRAY['estimatedWorkHours','plannedStartAt','dueAt']
                AND creation_planning->>'estimatedWorkHours' IS NULL
                AND creation_planning->>'plannedStartAt' IS NULL
                """,name)=='4'
            # Participation must not reinterpret a current executor or owner as a collaborator.
            # These tables remain empty even when the upgrade fixtures include claimed tasks.
            for table in ['task_participation','task_participant_actors','task_participant_teams','task_participation_events','task_participation_receipts']:
                assert sql(f'SELECT count(*) FROM {table}',name)=='0'
            assert sql("SELECT condeferrable AND condeferred FROM pg_constraint WHERE conname='task_participation_explicit_lead'",name)=='t'
            assert sql('SELECT count(*) FROM project_teams',name)=='0'
            assert sql('SELECT count(*) FROM projects WHERE teams_version<>0',name)=='0'
            if name == 'baseline_current_adopted':
                assert sql("SELECT body FROM messages WHERE channel='customer-channel'",name)=='preserve this record'
                assert sql('SELECT state FROM upload_policy',name)=='disabled'
            current=snapshot(name);migrate(name,'current');assert snapshot(name)==current
        print('Verified: current migrations preserve existing task states, leases, gates, deadlines and reservations on baseline/adopted databases; planning starts unset with original-deadline snapshots and reruns are idempotent.',flush=True)

        print('Verified: participation migration preserves all existing task fields, leaves selections/history empty and defers the explicit-lead constraint for atomic replacements on baseline/adopted databases.',flush=True)
        sql('CREATE DATABASE baseline_rollback TEMPLATE baseline_legacy')
        sql("DELETE FROM schema_versions WHERE version LIKE '%001_baseline.sql'",'baseline_rollback')
        before=snapshot('baseline_rollback')
        migrate('baseline_rollback','future',fail=True,expect=False)
        assert snapshot('baseline_rollback')==before
        assert sql("SELECT to_regclass('baseline_test_probe') IS NULL",'baseline_rollback')=='t'
        assert sql("SELECT count(*) FROM schema_versions WHERE version LIKE '%001_baseline.sql'",'baseline_rollback')=='0'
        for db in ['baseline_fresh','baseline_rollback']:
            migrate(db,'future');migrate(db,'future')
            assert sql('SELECT count(*) FROM baseline_test_probe',db)=='1'
        print('Verified: later numbered migrations work on fresh/adopted boards; a failure rolls back DDL and baseline adoption together.',flush=True)
    finally:
        if started: run(['docker','rm','-f','-v',container])
