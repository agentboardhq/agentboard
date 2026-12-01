"""Deterministic cache race regression. Owns a fresh, portless Compose fixture.

Run through scripts/test-network.py --subnet <unused-private-/24>
--command python tests/cache-invalidation-regression.py. Never accepts production targets.
A temporary view delays only the directory SELECT; all data and schema instrumentation
are discarded in finally. Waiting for PgSleep proves revocation overlaps that snapshot.
"""
import json
import os
import re
from pathlib import Path
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
PROJECT = os.environ['COMPOSE_PROJECT_NAME']
NETWORK = os.environ['AGENTBOARD_TEST_NETWORK']
if not re.fullmatch(r'abtest-[0-9a-f]{32}', PROJECT) or NETWORK != PROJECT + '-network':
    raise ValueError('Use the disposable test-network runner, not an existing project or network.')
COMPOSE = ['docker', 'compose', '-p', PROJECT, '-f', str(ROOT / 'compose.test.yaml')]

def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, **kwargs).stdout

def sql(query):
    return run(['docker','exec','-i',PROJECT+'-db-1','psql','-U','agentboard','-d','agentboard','-At','-v','ON_ERROR_STOP=1'],input=query)

with tempfile.TemporaryDirectory(prefix=PROJECT) as scratch:
    scratch = Path(scratch)
    node = ['docker','run','--rm','--network',NETWORK,
            '-e','BOARD_URL=http://app:8080','-e','BOARD_API_TOKEN=test-workspace-token-not-for-deployment',
            '-v',str(ROOT/'tests')+':/tests:ro','-v',str(scratch)+':/probe', 'node:24-bookworm-slim','node']
    probe = None
    try:
        run(COMPOSE+['up','-d','--build','app'])
        (scratch/'seed.mjs').write_text('''
import {admin,newAgent,waitForReady} from '/tests/helpers.mjs';
import {writeFileSync} from 'node:fs';
await waitForReady();const p=await newAgent(admin(),'cache-race');
writeFileSync('/probe/fixture.json',JSON.stringify({id:p.id,token:p.token}));
''')
        run(node+['/probe/seed.mjs'])
        sql('''ALTER TABLE agents RENAME TO audit_agents;
CREATE FUNCTION audit_delay() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
BEGIN IF current_query() LIKE '%UNION ALL%' THEN PERFORM pg_sleep(5); END IF; RETURN true; END $$;
CREATE VIEW agents AS SELECT * FROM audit_agents WHERE audit_delay();''')
        (scratch/'probe.mjs').write_text('''
import {admin,api,pause} from '/tests/helpers.mjs';
import {readFileSync,existsSync} from 'node:fs';
const p=JSON.parse(readFileSync('/probe/fixture.json'));
const pending=api(p.token).status('/whoami');
const deadline=Date.now()+15000;
while(!existsSync('/probe/go')) {if(Date.now()>deadline)throw Error('Snapshot gate timeout');await pause(10);}
await admin().expect(204,`/agents/${p.id}`,'DELETE');
const inFlight=await pending;
const after=await api(p.token).status('/whoami');
console.log(JSON.stringify({inFlight,after}));
''')
        probe_command=node.copy()
        probe_command[2:2]=['--name',PROJECT+'-probe']
        probe=subprocess.Popen(probe_command+['/probe/probe.mjs'],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        deadline=time.monotonic()+15
        while time.monotonic()<deadline:
            observed=sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event='PgSleep' AND query LIKE '%UNION ALL%' AND pid<>pg_backend_pid();")
            if int(observed.strip())>0:break
            time.sleep(.05)
        else:raise AssertionError('Did not observe an in-flight authentication snapshot')
        (scratch/'go').touch()
        out,err=probe.communicate(timeout=30)
        if probe.returncode:raise AssertionError('Synthetic probe failed: '+err)
        result=json.loads(out.strip())
        assert result['after']==401, 'Stale snapshot restored revoked authority: '+json.dumps(result)
        print('Verified: invalidation during snapshot loading cannot restore a revoked credential; '+json.dumps(result))
    finally:
        if probe is not None and probe.poll() is None:
            probe.terminate()
            probe.wait(timeout=10)
        subprocess.run(['docker','rm','-f',PROJECT+'-probe'],capture_output=True)
        run(COMPOSE+['down','-v'])
