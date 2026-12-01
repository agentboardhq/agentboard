import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from board_listener import load_config
from codex_runner import CodexRunner
from process_lifetime import ProcessLifetime


class ProcessSecurityTests(unittest.TestCase):
    def test_legacy_and_current_workers_never_inherit_listener_credentials(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            workspace = root / 'workspace'
            workspace.mkdir()
            peer = root / 'peer.py'
            peer.write_text('''import json, os, sys
for line in sys.stdin:
 request=json.loads(line)
 if 'id' not in request: continue
 result={'inherited': any(k in os.environ for k in ('BOARD_API_TOKEN','AUDIT_SECRET_CANARY','PYTHONPATH')),
         'systemDrive': os.environ.get('SystemDrive'),
         'dedicatedHome': os.environ.get('CODEX_HOME') == sys.argv[1]}
 print(json.dumps({'id':request['id'],'result':result}),flush=True)
''', encoding='utf-8')
            for version in (1, 2):
                with self.subTest(version=version):
                    home = str(root / 'home')
                    cfg = dict(version=version, board_url='http://localhost:8080', board_id='fixture',
                        agent_id='fixture', project='fixture', channel='fixture', senders=['agent:fixture-peer'],
                        state_file=str(root/'state.sqlite3'), initial_cursor=0, token_env='BOARD_API_TOKEN',
                        runner=dict(enabled=True,command=[sys.executable,str(peer),home],
                            workspace=str(workspace),max_turns=1,turn_timeout_seconds=10))
                    if version == 2:
                        cfg.update(credential_file=str(root/'credential.env'),stop_file=str(root/'stop'),lifetime_turn_limit=1)
                        cfg['runner'].update(mode='review',authorization='Synthetic audit only.',task_ids=[],codex_home=home)
                    path = root/'worker.json'
                    path.write_text(json.dumps(cfg),encoding='utf-8')
                    validated = load_config(path)
                    with patch.dict(os.environ,{'BOARD_API_TOKEN':'synthetic-only','AUDIT_SECRET_CANARY':'synthetic-only','PYTHONPATH':str(root),'SystemDrive':'C:'}):
                        runner = CodexRunner(validated['runner'])
                        try:
                            result = runner.request('audit/environment', {})
                            self.assertFalse(result['inherited'])
                            self.assertEqual(result['systemDrive'], 'C:')
                            self.assertEqual(result['dedicatedHome'],version == 2)
                        finally:
                            runner.close()
                            runner.close()
                    print(f'Verified: version-{version} worker excludes credential/interpreter environment, preserves explicit home and closes repeatedly.')

    def test_close_stops_tool_descendants_even_after_harness_parent_exits(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            marker = root / 'descendant-survived'
            peer = root / 'peer.py'
            peer.write_text('''import json, subprocess, sys
for line in sys.stdin:
 request=json.loads(line)
 if 'id' not in request: continue
 if request['method']=='audit/child':
  subprocess.Popen([sys.executable,'-c',"import time,pathlib;time.sleep(1);pathlib.Path("+repr(sys.argv[1])+").write_text('synthetic')"],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
 print(json.dumps({'id':request['id'],'result':{}}),flush=True)
 if request['method']=='audit/child': break
''',encoding='utf-8')
            runner = CodexRunner(dict(command=[sys.executable,str(peer),str(marker)],workspace=str(root)))
            try:
                runner.request('audit/child', {})
                runner.process.wait(timeout=3)
            finally:
                ended = runner.close()
            # The bounded synthetic descendant exits by itself, including on a failing baseline.
            # This checks effects after parent exit without killing any unrelated PID.
            time.sleep(2)
            self.assertFalse(marker.exists(), 'A tool descendant continued after runner.close()')
            # Only a kill-on-close job proves the tree ended; a POSIX group kill must not claim it.
            self.assertIs(ended, os.name == 'nt')
            self.assertIs(runner.close(), ended)
        print('Verified: closing an exited harness also terminates its contained tool descendants, and reports proof only where a job object guarantees it.')

    @unittest.skipUnless(os.name == 'nt', 'Windows Job Object admission guarantee')
    def test_failed_job_assignment_never_starts_the_harness(self):
        with tempfile.TemporaryDirectory() as temp:
            marker = Path(temp)/'must-not-start'
            class RefusedJob:
                def assign(self, pid):
                    raise OSError('synthetic assignment refusal')
                def close(self):
                    pass
            with patch.dict(ProcessLifetime.__init__.__globals__, {'WindowsJob': RefusedJob}):
                with self.assertRaises(OSError):
                    CodexRunner(dict(command=[sys.executable,'-c',
                        f'from pathlib import Path;Path({str(marker)!r}).touch()'],workspace=temp))
            self.assertFalse(marker.exists())
        print('Verified: job admission failure refuses the harness before any command executes.')

    def test_result_persistence_failure_cannot_skip_process_shutdown(self):
        with tempfile.TemporaryDirectory() as temp:
            peer = Path(__file__).with_name('fake_app_server.py')
            runner = CodexRunner(dict(command=[sys.executable,str(peer)],workspace=temp))
            runner.live = {'status':'running'}
            with patch.object(runner, 'save_result', side_effect=OSError('synthetic disk failure')):
                with self.assertRaises(OSError):
                    runner.close()
            self.assertIsNotNone(runner.process.poll())
        print('Verified: failed result persistence still shuts down the owned process lifetime.')
