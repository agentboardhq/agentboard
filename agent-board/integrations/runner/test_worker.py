import copy
import json
import os
import re
from pathlib import Path
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch, Mock

from board_listener import Board, BoardUnavailable, ListenerError, Store, load_config, run, exclusive_lock

PLUGIN = Path(__file__).resolve().parents[1]/'codex-plugin/agentboard'


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root/'workspace').mkdir()
        (self.root/'home').mkdir()
        self.cfg = dict(version=2, board_url='http://localhost:8080', board_id='test', agent_id='worker',
            project='test', channel='test', senders=['agent:coordinator'], state_file=str(self.root/'state.sqlite3'),
            initial_cursor=0, token_env='TEST_TOKEN', credential_file=str(self.root/'credential.env'),
            stop_file=str(self.root/'stop'), lifetime_turn_limit=1, runner=dict(enabled=True,
            command=['codex','app-server','--stdio'], workspace=str(self.root/'workspace'), max_turns=2,
            turn_timeout_seconds=60, mode='execute', authorization='Change fixture only.', task_ids=[7],
            codex_home=str(self.root/'home')))

    def tearDown(self):
        self.temp.cleanup()

    def test_writable_workspace_cannot_contain_credentials_policy_or_state(self):
        path = self.root/'config.json'
        for key in ('credential_file','state_file','stop_file'):
            cfg = copy.deepcopy(self.cfg)
            cfg[key] = str(self.root/'workspace'/key)
            path.write_text(json.dumps(cfg))
            with self.assertRaises(ListenerError): load_config(path)
        cfg = copy.deepcopy(self.cfg)
        cfg['runner']['task_ids'] = []
        path.write_text(json.dumps(cfg))
        with self.assertRaises(ListenerError): load_config(path)
        print('Verified: execution requires local task authorization and policy outside the writable tree.')

    def test_only_one_allowed_open_task_is_claimed(self):
        with patch.dict(os.environ, {'TEST_TOKEN':'synthetic'}): board=Board(self.cfg)
        with patch.object(board,'get',return_value={'id':7,'channel':'test','state':'open'}), patch.object(board,'task_action') as action:
            for body in ('Do #8', 'Do #7 and #8', 'No task'):
                with self.assertRaises(ListenerError): board.prepare_task({'body':body})
            action.assert_not_called()
            board.prepare_task({'body':'Do #7'})
            action.assert_called_once_with(7,'claim')
        with patch.object(board,'get',return_value={'id':7,'channel':'test','state':'done'}), patch.object(board,'task_action') as action:
            with self.assertRaises(ListenerError): board.prepare_task({'body':'Do #7'})
            action.assert_not_called()
        print('Verified: wrong, ambiguous and completed tasks cannot acquire a worker claim.')

    def test_restarting_worker_does_not_reset_its_total_turn_budget(self):
        store=Store(self.cfg)
        first=dict(id=1,channel='test',sender='coordinator', principal='agent:coordinator', givesWork=True,recipient='worker',kind='handoff',body='Do #7')
        second=dict(first,id=2)
        store.ingest({'items':[first,second],'nextCursor':2})
        store.update(1,'completed',attempt='already-spent')
        store.db.close()
        store=Store(self.cfg)
        clock=[0]
        class FakeBoard:
            def fresh(self, id): return dict(id=id, channel='test', sender='coordinator', principal='agent:coordinator', givesWork=True, recipient='worker', kind='handoff', format='text', resolvedAt=None, body='Do #7')
            def verify(self): pass
            def poll(self,*args):
                clock[0]+=1
                return {'items':[],'nextCursor':2}
        def factory(cfg): raise AssertionError('budget must prevent runner creation')
        try:
            with patch('board_listener.time.monotonic',side_effect=lambda:clock[0]):
                run(self.cfg,store,FakeBoard(),5,True,factory)
            self.assertEqual(store.attempts(),1)
        finally:store.db.close()
        print('Verified: persisted dispatch budget survives process restarts.')

    def test_hook_writes_only_metadata_and_never_requests_continuation(self):
        env=dict(os.environ,PLUGIN_DATA=str(self.root/'data'))
        for event in ('SessionStart','Stop','SessionEnd'):
            result=subprocess.run([sys.executable,str(PLUGIN/'hooks/checkpoint.py')],
                input=json.dumps({'session_id':'../../unsafe','hook_event_name':event,'last_assistant_message':'secret peer text'}),
                capture_output=True,text=True,env=env)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertEqual(json.loads(result.stdout),{})
        files=list((self.root/'data/checkpoints').glob('*.json'))
        self.assertEqual(len(files),1)
        self.assertNotIn('secret peer text',files[0].read_text())
        self.assertEqual(json.loads(files[0].read_text())['event'],'SessionEnd')
        print('Verified: hooks contain metadata only, hash filenames, and cannot create a Stop loop.')

    def test_status_can_observe_another_process_holding_the_lock(self):
        store=Store(self.cfg)
        store.db.close()
        path=self.root/'config.json'
        path.write_text(json.dumps(self.cfg))
        with exclusive_lock(self.cfg['state_file']):
            result=subprocess.run([sys.executable,str(PLUGIN/'scripts/worker.py'),'status','--config',str(path)],capture_output=True,text=True)
            self.assertEqual(result.returncode,0,result.stdout+result.stderr)
            self.assertTrue(json.loads(result.stdout)['running'])
        print('Verified: status reads a running worker without acquiring or breaking its lock.')

    def test_losing_board_during_execution_closes_runner_and_releases_claim(self):
        store=Store(self.cfg)
        actions=[]
        message=dict(id=1,channel='test',sender='coordinator', principal='agent:coordinator', givesWork=True,recipient='worker',kind='handoff',body='Do #7')
        class FakeBoard:
            def fresh(self, id): return dict(id=id, channel='test', sender='coordinator', principal='agent:coordinator', givesWork=True, recipient='worker', kind='handoff', format='text', resolvedAt=None, body='Do #7')
            def verify(self): pass
            def poll(self,cursor,seconds):
                if cursor: raise BoardUnavailable(503,None)
                return {'items':[message],'nextCursor':1}
            def prepare_task(self,message): return {'id':7}
            def task_action(self,id,action,*args,**kwargs): actions.append(action)
        class FakeRunner:
            def __init__(self,cfg): pass
            def start(self,*args): return 'thread','turn'
            def close(self): actions.append('closed')
        try:
            with self.assertRaises(ListenerError): run(self.cfg,store,FakeBoard(),10,True,FakeRunner)
            self.assertEqual(actions,['closed','release'])
            self.assertEqual(store.attention(),1)
        finally: store.db.close()
        print('Verified: board loss stops the active runner and releases the lease instead of retrying through it.')

    def reporting_store(self):
        self.cfg['report_results'] = True
        store = Store(self.cfg)
        store.ingest({'items':[dict(id=1,channel='test',sender='coordinator', principal='agent:coordinator', givesWork=True,recipient='worker',
            kind='handoff',body='Do #7; private peer content must not be published')], 'nextCursor':1})
        store.update(1,'dispatched',attempt='fixed-attempt',thread_id='thread',turn_id='turn')
        return store

    def test_report_satisfies_actual_api_required_fields_and_uses_verified_identity(self):
        contract=(Path(__file__).resolve().parents[2]/'src/AgentBoard.Api/Messages/Contracts.cs').read_text(encoding='utf-8')
        contract=contract.split('public sealed class PostMessageRequest',1)[1].split('public sealed class CreateChannelRequest',1)[0]
        required=re.findall(r'\[Required[^\n]*public string (\w+) ',contract)
        self.assertIn('Sender',required)
        store=self.reporting_store()
        try:
            store.update(1,'completed')
            payload=json.loads(store.db.execute('SELECT payload FROM reports').fetchone()[0])
            for name in required:
                field=name[0].lower()+name[1:]
                self.assertIsInstance(payload.get(field),str,name)
                self.assertTrue(payload[field].strip(),name)
            self.assertEqual(payload['sender'],self.cfg['agent_id'])
            self.assertNotEqual(payload['sender'],payload['recipient'])
        finally:store.db.close()
        print('Verified: report covers the actual API Required fields and Sender is the configured worker, not the requesting peer.')

    def test_lost_report_response_retries_identical_payload_after_restart_without_model_run(self):
        store = self.reporting_store()
        meta = {'harness':'codex', 'producer':'listener', 'attribution':'worker-turn',
                'configuredModel':'preferred', 'model':'runtime-model', 'modelSource':'runtime-thread'}
        store.update(1,'completed',report_meta=meta,note='secret model answer')
        meta['model'] = 'mutated-after-queue'
        board = Mock()
        board.request.side_effect = BoardUnavailable(503,None)
        with self.assertRaises(ListenerError): store.flush_report(board)
        first = board.request.call_args
        store.db.close()
        self.cfg['runner']['configured_model'] = 'changed-after-restart'
        store = Store(self.cfg)
        try:
            store.queue_report(1,'needs-attention',{'model':'must-not-replace'})
            board.request.side_effect = None
            with patch('board_listener.time.time',return_value=9999999999): store.flush_report(board)
            self.assertEqual(board.request.call_args,first)
            self.assertEqual(store.attempts(),1)
            self.assertEqual(store.reports_pending(),0)
            payload = first.args[1]
            self.assertEqual(payload['meta']['model'],'runtime-model')
            self.assertEqual(payload['meta']['configuredModel'],'preferred')
            self.assertEqual(payload['recipient'],'coordinator')
            self.assertEqual(payload['replyTo'],1)
            self.assertIn('#7',payload['body'])
            self.assertNotIn('secret model answer',json.dumps(payload))
            self.assertNotIn('private peer content',json.dumps(payload))
            store.flush_report(board)
            self.assertEqual(board.request.call_count,2)
        finally: store.db.close()
        print('Verified: uncertain report delivery replays one immutable idempotency key without model redispatch or raw content leakage.')

    def test_report_retry_budget_survives_restarts_and_uncertain_dispatch_is_reported(self):
        store = self.reporting_store()
        store.db.close()
        board = Mock()
        board.request.side_effect = BoardUnavailable(429,30)
        for _ in range(6):
            store = Store(self.cfg)
            try:
                with patch('board_listener.time.time',return_value=1000+_ * 31):
                    with self.assertRaises(ListenerError): store.flush_report(board)
                self.assertEqual(store.attention(),1)
            finally: store.db.close()
        self.assertEqual(board.request.call_count,5)
        self.assertIn('execution needs attention',board.request.call_args.args[1]['body'])
        print('Verified: crash recovery reports uncertainty and a persistent five-attempt ceiling prevents retry storms.')

    def test_report_retry_after_survives_restart_without_early_delivery(self):
        store = self.reporting_store()
        store.update(1,'completed')
        board=Mock()
        board.request.side_effect=BoardUnavailable(429,90)
        with patch('board_listener.time.time',return_value=1000):
            with self.assertRaises(ListenerError): store.flush_report(board)
        store.db.close()
        store=Store(self.cfg)
        try:
            with patch('board_listener.time.time',return_value=1089):
                with self.assertRaises(ListenerError): store.flush_report(board)
            self.assertEqual(board.request.call_count,1)
            board.request.side_effect=None
            with patch('board_listener.time.time',return_value=1090): store.flush_report(board)
            self.assertEqual(store.reports_pending(),0)
        finally: store.db.close()
        print('Verified: report Retry-After survives restart and prevents an early retry.')

    def test_terminal_state_and_report_are_one_transaction(self):
        store = self.reporting_store()
        try:
            store.db.execute("CREATE TRIGGER reject_report BEFORE INSERT ON reports BEGIN SELECT RAISE(ABORT,'test'); END")
            with self.assertRaises(sqlite3.IntegrityError): store.update(1,'completed')
            self.assertEqual(store.db.execute('SELECT status FROM inbox').fetchone()[0],'dispatched')
            self.assertEqual(store.reports_pending(),0)
        finally: store.db.close()
        print('Verified: reporting persistence failure cannot commit completion without its outbox entry.')

    def test_dry_run_cannot_publish_pending_reports(self):
        store = self.reporting_store()
        store.update(1,'completed')
        clock = [0]
        board = Mock()
        def poll(*args):
            clock[0] += 1
            return {'items':[],'nextCursor':1}
        board.poll.side_effect = poll
        try:
            with patch('board_listener.time.monotonic',side_effect=lambda:clock[0]):
                run(self.cfg,store,board,3,False)
            board.request.assert_not_called()
            self.assertEqual(store.reports_pending(),1)
        finally: store.db.close()
        print('Verified: intake-only mode never publishes durable reports.')

    def test_completed_turn_releases_task_and_publishes_one_report_without_accepting_work(self):
        self.cfg['report_results']=True
        store=Store(self.cfg)
        board=Mock()
        clock=[0]
        message=dict(id=1,channel='test',sender='coordinator', principal='agent:coordinator', givesWork=True,recipient='worker',kind='handoff',body='Do #7')
        def poll(cursor,seconds):
            clock[0]+=1
            return {'items':[message] if cursor==0 else [],'nextCursor':1}
        board.poll.side_effect=poll
        board.fresh.side_effect=lambda id: message
        board.prepare_task.return_value={'id':7}
        runner=Mock()
        runner.start.return_value=('thread','turn')
        runner.status.return_value='completed'
        runner.metadata={'harness':'codex','producer':'listener','attribution':'worker-turn',
                         'model':'actual','modelSource':'runtime-thread','configuredModel':'preferred'}
        try:
            with patch('board_listener.time.monotonic',side_effect=lambda:clock[0]):
                run(self.cfg,store,board,8,True,lambda cfg:runner)
            runner.start.assert_called_once()
            self.assertEqual(sum(call.args[0] == "/messages" for call in board.request.call_args_list), 1)
            self.assertEqual(sum(call.args[0] == "/agents/me/worker-usage" for call in board.request.call_args_list), 1)
            self.assertEqual(board.request.call_args.args[0],'/messages')
            self.assertIn('execution finished; awaiting review',board.request.call_args.args[1]['body'])
            report_meta = board.request.call_args.args[1]['meta']
            self.assertEqual(report_meta['dispatchCorrelation'], store.db.execute('SELECT attempt FROM inbox WHERE id=1').fetchone()[0])
            self.assertEqual({k:v for k,v in report_meta.items() if k != 'dispatchCorrelation'},runner.metadata)
            self.assertEqual(board.task_action.call_args.kwargs['worker_meta'],runner.metadata)
            self.assertEqual([call.args[1] for call in board.task_action.call_args_list],['release'])
            self.assertEqual(store.reports_pending(),0)
        finally:store.db.close()
        print('Verified: one completed model turn releases for review and reports exactly once without completing the task.')

    def test_listener_actions_and_recovery_never_claim_model_authorship_or_usage(self):
        self.cfg['runner']['configured_model']='preferred'
        board=Board.__new__(Board)
        board.cfg=self.cfg
        board.request=Mock()
        for action in ('claim','heartbeat','release'):
            board.task_action(7,action,worker_meta={'model':'actual','modelSource':'runtime-turn','inputTokens':99})
            meta=board.request.call_args.args[1]['meta']
            self.assertEqual(meta,{'harness':'codex','producer':'listener','configuredModel':'preferred',
                                   'workerModel':'actual','workerModelSource':'runtime-turn'})
        store=self.reporting_store()
        store.db.close()
        store=Store(self.cfg)
        try:
            meta=json.loads(store.db.execute('SELECT payload FROM reports').fetchone()[0])['meta']
            self.assertEqual(meta,{'harness':'codex','producer':'listener','configuredModel':'preferred',
                                   'dispatchCorrelation':'fixed-attempt'})
        finally: store.db.close()
        print('Verified: listener task events carry context without model authorship or duplicate usage; recovery never guesses.')

    def test_legacy_report_without_model_remains_unchanged_after_configuration_change(self):
        store=self.reporting_store()
        store.update(1,'completed')
        original=store.db.execute('SELECT payload FROM reports').fetchone()[0]
        self.assertNotIn('model',json.loads(original)['meta'])
        store.db.close()
        self.cfg['runner']['configured_model']='new-preference'
        store=Store(self.cfg)
        try:
            store.queue_report(1,'completed',{'model':'new-model'})
            self.assertEqual(store.db.execute('SELECT payload FROM reports').fetchone()[0],original)
        finally: store.db.close()
        print('Verified: pending reports with absent model metadata are never retroactively attributed.')

    def test_custom_ca_preserves_hostname_checks_and_rejects_writable_or_invalid_trust(self):
        cfg = copy.deepcopy(self.cfg)
        cfg['board_url']='https://board.example'
        ca=self.root/'root.crt'
        ca.write_text('not a certificate')
        cfg['ca_file']=str(ca)
        path=self.root/'config.json'
        path.write_text(json.dumps(cfg))
        with self.assertRaises(ListenerError): load_config(path)
        cfg['ca_file']=str(self.root/'workspace/root.crt')
        Path(cfg['ca_file']).write_text('not a certificate')
        path.write_text(json.dumps(cfg))
        with self.assertRaises(ListenerError): load_config(path)
        cfg['ca_file']=str(ca)
        context=ssl.create_default_context()
        with patch.dict(os.environ,{'TEST_TOKEN':'synthetic'}), patch('board_listener.ssl.create_default_context',return_value=context) as create:
            board=Board(cfg)
            create.assert_called_once_with(cafile=str(ca))
        self.assertTrue(context.check_hostname)
        self.assertEqual(context.verify_mode,ssl.CERT_REQUIRED)
        print('Verified: scoped CA loading preserves full TLS checks and refuses malformed or worker-writable trust.')


    def test_configure_refuses_a_bare_sender_and_names_the_principal_to_use(self):
        # #512: a new configuration names exact board principals; a bare id would match nothing, forever.
        import argparse, importlib.util
        script = Path(__file__).resolve().parents[1]/'codex-plugin'/'agentboard'/'scripts'/'worker.py'
        spec = importlib.util.spec_from_file_location('worker_script', script)
        worker = importlib.util.module_from_spec(spec); spec.loader.exec_module(worker)
        workspace = self.root/'ws'; workspace.mkdir()
        env = self.root/'agent.env'; env.write_text('')
        codex = self.root/'codex.exe'; codex.write_text('')
        args = argparse.Namespace(state_dir=str(self.root/'state'), workspace=str(workspace), env_file=str(env),
                                  codex=str(codex), sender=['coordinator', 'agent:peer'])
        with self.assertRaises(worker.ListenerError) as refused:
            worker.configure(args)
        self.assertIn('--sender agent:peer --sender agent:coordinator', str(refused.exception))
        self.assertFalse((self.root/'state').exists(), 'nothing was written')
        print('Verified: configure refuses a bare --sender before writing anything, and says what to pass instead.')

if __name__=='__main__': unittest.main()
