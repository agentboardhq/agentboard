import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from codex_runner import CodexRunner, workspace_temp


class WorkerTempTests(unittest.TestCase):
    def test_execute_child_uses_workspace_scratch_and_review_does_not_create_it(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            peer = root / 'peer.py'
            peer.write_text('''import json,os,sys,tempfile
for line in sys.stdin:
 r=json.loads(line)
 if 'id' not in r: continue
 print(json.dumps({'id':r['id'],'result':{'temp':[os.environ.get(k) for k in ('TEMP','TMP','TMPDIR')],'actual':tempfile.gettempdir()}}),flush=True)
''', encoding='utf-8')
            for mode in ('review', 'execute'):
                workspace = root / mode
                workspace.mkdir()
                runner = CodexRunner(dict(command=[sys.executable, str(peer)], workspace=str(workspace), mode=mode))
                try:
                    result = runner.request('audit/temp', {})
                    target = workspace / '.agentboard-worker-tmp'
                    self.assertEqual(target.exists(), mode == 'execute')
                    if mode == 'execute':
                        self.assertEqual(result['temp'], [str(target.resolve())] * 3)
                        self.assertEqual(Path(result['actual']).resolve(), target.resolve())
                finally:
                    runner.close()
        print('Verified: execution tools inherit workspace scratch; review mode gains no scratch writes.')

    def test_external_directory_link_is_rejected(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            workspace = root / 'workspace'; workspace.mkdir()
            outside = root / 'outside'; outside.mkdir()
            link = workspace / '.agentboard-worker-tmp'
            if os.name == 'nt':
                import subprocess
                subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(outside)], check=True, capture_output=True)
            else:
                link.symlink_to(outside, target_is_directory=True)
            try:
                with self.assertRaisesRegex(RuntimeError, 'inside its workspace'):
                    workspace_temp(workspace)
            finally:
                if os.name == 'nt': os.rmdir(link)
                else: link.unlink()
        print('Verified: a pre-existing scratch junction cannot redirect host writes outside the workspace.')


if __name__ == '__main__': unittest.main()
