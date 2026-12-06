"""Read-only quota collection through a fake App Server, never a live account."""
import io
import importlib.util
import zipfile
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch, MagicMock

RUNTIME=Path(__file__).resolve().parents[1]/'codex-plugin/agentboard/runtime'
sys.path.insert(0,str(RUNTIME))
from worker_usage import collect, sanitize, publish, mask_email
from process_lifetime import ProcessLifetime, WindowsJob

BUCKET={'limitId':'codex','primary':{'usedPercent':25,'windowDurationMins':300,'resetsAt':1800000000},
        'secondary':{'usedPercent':42,'windowDurationMins':10080,'resetsAt':None},'email':'private@example.invalid','credits':{'balance':'secret'}}


class UsageTests(unittest.TestCase):
    def test_email_mask_keeps_domain_but_hides_local_name(self):
        self.assertEqual(mask_email('luke@gmail.com'), 'lu***@gmail.com')
        self.assertEqual(mask_email('a@b.c'), '***@b.c')
        self.assertEqual(mask_email('ab@example.com'), 'a***@example.com')
        self.assertEqual(mask_email('a.person@GMAIL.COM'), 'ap***@gmail.com')
        for value in (None, '', 'not-email', 'a@@example.com', 'a@localhost', 'a@bad domain.com'):
            self.assertIsNone(mask_email(value))
        print('Verified: email mask retains the domain and hides at least one local-name character.')

    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);(self.root/'home').mkdir();(self.root/'workspace').mkdir()
        self.cfg={'runner':{'command':[sys.executable,'app-server','--stdio'],'codex_home':str(self.root/'home'),'workspace':str(self.root/'workspace')}}
        self.seen=[]

    def fake(self, body):
        script=self.root/'server.py';script.write_text(body,encoding='utf-8')
        def launch(command,**kwargs):
            self.seen.append((command,kwargs))
            self.life=ProcessLifetime([sys.executable,'-I',str(script)],**kwargs)
            return self.life
        return launch

    def protocol(self, signed_out=False, unsupported=False, notification=False):
        return '''import sys,json
for line in sys.stdin:
 m=json.loads(line)
 if m['method']=='initialized':continue
 if m['method']=='initialize':result={}
 elif m['method']=='account/read':
  assert m['params']=={'refreshToken':False}
  result={'account':ACCOUNT}
 elif m['method']=='account/rateLimits/read':
  if UNSUPPORTED:
   print(json.dumps({'id':m['id'],'error':{'code':-32601,'message':'sensitive error'}}),flush=True);continue
  if NOTIFICATION:print(json.dumps({'method':'account/rateLimits/updated','params':{'rateLimits':BUCKET}}),flush=True)
  result={'rateLimitsByLimitId':{'codex':BUCKET},'accountEmail':'private@example.invalid'}
 else:raise RuntimeError('Mutation attempted: '+m['method'])
 print(json.dumps({'id':m['id'],'result':result}),flush=True)
'''.replace('ACCOUNT',repr(None if signed_out else {'type':'chatgpt','email':'private@example.invalid'})).replace('UNSUPPORTED',repr(unsupported)).replace('NOTIFICATION',repr(notification)).replace('BUCKET',repr(BUCKET))

    def test_only_read_requests_are_sent_in_isolated_home_and_output_is_sanitized(self):
        with patch.dict(os.environ,{'OPENAI_API_KEY':'private','BOARD_API_TOKEN':'private','CODEX_HOME':'other','PYTHONPATH':'injection'}):
            value=collect(self.cfg,lifetime_factory=self.fake(self.protocol(notification=True)))
        self.assertEqual(value['status'],'available');self.assertEqual(len(value['windows']),2)
        self.assertEqual(value['maskedEmail'],'pr***@example.invalid')
        self.assertNotIn('private',json.dumps(value));self.assertNotIn('credits',json.dumps(value))
        env=self.seen[0][1]['env'];self.assertEqual(env['CODEX_HOME'],str((self.root/'home').resolve()))
        for key in ('OPENAI_API_KEY','BOARD_API_TOKEN','PYTHONPATH'):self.assertNotIn(key,env)
        self.assertTrue(self.life.closed);self.assertIsNotNone(self.life.process.poll())
        print('Verified: quota probe uses only account reads, dedicated home and sanitized windows; owned process is closed.')

    def test_signed_out_and_unsupported_are_not_zero_usage(self):
        for arguments,status in [({'signed_out':True},'signed-out'),({'unsupported':True},'unsupported')]:
            value=collect(self.cfg,lifetime_factory=self.fake(self.protocol(**arguments)))
            self.assertEqual(value['status'],status);self.assertEqual(value['windows'],[])
            self.assertNotIn('maskedEmail',value)
        print('Verified: signed-out and unsupported remain explicit unknown states, never zero consumption.')

    def test_job_shutdown_waits_for_members_and_refuses_unconfirmed_exit(self):
        for outcome, error in ((0, None), (258, TimeoutError), (0xffffffff, OSError)):
            with self.subTest(outcome=outcome):
                job = WindowsJob.__new__(WindowsJob)
                job.handle = 10
                job.api = MagicMock()
                job.api.WaitForSingleObject.return_value = outcome
                job._member_handles = lambda: [20]
                if error:
                    with self.assertRaises(error):
                        job.close()
                else:
                    job.close()
                calls = job.api.mock_calls
                self.assertEqual(calls[0].args, (10,))
                self.assertEqual(calls[1][0], 'WaitForSingleObject')
                self.assertEqual(calls[1].args[0], 20)
                self.assertLessEqual(calls[1].args[1], 3000)
                self.assertEqual(calls[2].args, (20,))
                self.assertIsNone(job.handle)
                job.close()
                self.assertEqual(len(job.api.mock_calls), 3)
        print('Verified: job cleanup waits for captured members, rejects timeout/failure and releases handles once.')

    def test_timeout_and_oversized_protocol_close_the_owned_process_without_raw_errors(self):
        for body in ('import time;time.sleep(30)', 'print("private"*50000,flush=True)'):
            start=time.monotonic();value=collect(self.cfg,timeout=.5,lifetime_factory=self.fake(body))
            self.assertEqual(value['status'],'unavailable');self.assertLess(time.monotonic()-start,4)
            self.assertTrue(self.life.closed);self.assertNotIn('private',json.dumps(value))
            self.assertIsNotNone(self.life.process.poll())
            # Removing the cwd immediately detects an asynchronously terminating child.
            (self.root/'home').rmdir();(self.root/'home').mkdir()
        print('Verified: stalled or oversized output is bounded, sanitized and cleaned up.')

    def test_missing_home_never_falls_back_to_interactive_account(self):
        self.cfg['runner'].pop('codex_home')
        factory=MagicMock();self.assertEqual(collect(self.cfg,lifetime_factory=factory)['status'],'unavailable');factory.assert_not_called()
        print('Verified: missing explicit home never probes the interactive account.')

    def test_task_comparison_requires_stable_identity_and_never_retains_account_fields(self):
        for stable in (False, True):
            script = self.protocol()
            if stable:
                script = script.replace("'type': 'chatgpt'", "'type': 'chatgpt', 'id': 'account-private'")
            value = collect(self.cfg, comparison_key='task-salt', lifetime_factory=self.fake(script))
            self.assertEqual('_account' in value, stable)
            self.assertNotIn('private', json.dumps(value))
            if stable:
                other = collect(self.cfg, comparison_key='another-task', lifetime_factory=self.fake(script))
                self.assertNotEqual(value['_account'], other['_account'])
        print('Verified: task-local comparison hashes require a stable account identifier and disclose no account fields.')

    def test_mapping_prefers_multibucket_bounds_and_deduplicates(self):
        buckets={f'bucket{i}':BUCKET for i in range(10)}
        value=sanitize({'rateLimitsByLimitId':buckets,'rateLimits':BUCKET})
        self.assertEqual(len(value['windows']),8)
        self.assertNotIn('codex',[w['limitId'] for w in value['windows']])
        bad=dict(BUCKET,primary={'usedPercent':float('nan'),'windowDurationMins':True})
        self.assertEqual(sanitize({'rateLimitsByLimitId':{'private@example.invalid':BUCKET,'ok':bad}})['windows'],[dict(limitId='ok',windowDurationMins=10080,usedPercent=42,resetsAt=None)])
        duplicate=dict(BUCKET,secondary=BUCKET['primary'])
        self.assertEqual(len(sanitize({'rateLimits':duplicate})['windows']),1)
        print('Verified: multi-bucket preference, strict numeric/id validation, eight-window bound and deduplication.')

    def test_publish_verifies_identity_and_restores_token_environment(self):
        from board_listener import ListenerError
        cfg={'token_env':'BOARD_API_TOKEN'};value=sanitize({'rateLimits':BUCKET})
        with patch.dict(os.environ,{'BOARD_API_TOKEN':'prior'}),patch('board_listener.load_credential',side_effect=lambda cfg:os.environ.update(BOARD_API_TOKEN='temporary')),patch('board_listener.Board') as board:
            board.return_value.request.return_value={'schemaVersion':1,'accepted':True}
            publish(cfg,value)
            board.return_value.verify.assert_called_once()
            board.return_value.request.assert_called_once_with('/agents/me/worker-usage',value)
            self.assertEqual(os.environ['BOARD_API_TOKEN'],'prior')
            board.return_value.verify.side_effect=ListenerError('raw private error')
            with self.assertRaisesRegex(ListenerError,'not confirmed'):publish(cfg,value)
            self.assertEqual(os.environ['BOARD_API_TOKEN'],'prior')
        print('Verified: explicit publishing verifies board identity and never leaves credentials in environment.')

    def test_cli_does_not_publish_without_explicit_option(self):
        spec=importlib.util.spec_from_file_location('usage_worker_cli',RUNTIME.parent/'scripts/worker.py')
        cli=importlib.util.module_from_spec(spec);spec.loader.exec_module(cli)
        value=sanitize({'rateLimits':BUCKET})
        for publish_flag in (False,True):
            args=['worker','usage','--config','explicit.json']+(['--publish'] if publish_flag else [])
            with patch.object(sys,'argv',args),patch.object(cli,'load_config',return_value=dict(self.cfg,version=2)),patch('worker_usage.collect',return_value=value),patch('worker_usage.publish') as post,patch('sys.stdout',new_callable=io.StringIO) as output:
                self.assertEqual(cli.main(),0)
                self.assertEqual(json.loads(output.getvalue()),value)
                self.assertEqual(post.call_count,int(publish_flag))
        print('Verified: usage command remains read-only unless --publish is explicitly supplied.')

    def test_release_contains_collector_and_owned_process_dependency(self):
        root=Path(__file__).resolve().parents[2]
        spec=importlib.util.spec_from_file_location('usage_release_builder',root/'integrations/plugin-distribution/build_release.py')
        builder=importlib.util.module_from_spec(spec);spec.loader.exec_module(builder)
        catalog=builder.build(root,self.root/'release')
        prefix='integrations/codex-plugin/agentboard/'
        with zipfile.ZipFile(self.root/'release'/(catalog['release']+'.zip')) as archive:
            for name in ('runtime/worker_usage.py','runtime/process_lifetime.py','runtime/activity_events.py','assets/live-view.js','assets/live-view.html','assets/vendor/dompurify.js','scripts/worker.py'):
                self.assertIn(prefix+name,catalog['files'])
                self.assertEqual(archive.read(prefix+name),(RUNTIME.parent/name).read_bytes())
        print('Verified: managed plugin artifact and hashed file catalog include collector, CLI and process lifetime dependency.')


if __name__=='__main__':unittest.main()
