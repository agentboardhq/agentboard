"""Board projections use fake harnesses and SQLite, never a model or live credential."""
import json
import sqlite3
import sys
import time
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'worker-runtime'))
from board_activity import ActivityReporter


class BoardActivityTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.db.row_factory = sqlite3.Row
        self.db.executescript("CREATE TABLE task_work(task INTEGER,state TEXT,generation INTEGER); CREATE TABLE task_questions(task INTEGER,generation INTEGER,message INTEGER,state TEXT,payload TEXT NOT NULL DEFAULT '{}');")
        self.store = SimpleNamespace(db=self.db, cfg={'report_activity':True,'board_chat':True,'channel':'test','runner':{'harness':'codex'}}, get=lambda key: json.dumps({'id':99}))
        self.board = Mock()
        self.board.request.side_effect = lambda path, body, **kw: {'accepted':True,'sequence':body['sequence']}
        self.runner = SimpleNamespace(live={'attempt':str(uuid.uuid4()),'status':'running','answer':'','items':[]}, pending_question=None)
        self.reporter = ActivityReporter(self.store, self.board)

    def tearDown(self): self.db.close()

    def test_conversation_controls_never_point_at_legacy_channel_ids(self):
        self.store.cfg['board_chat_transport'] = 'conversation'
        self.store.get = lambda key: json.dumps({'id': 150}) if key.startswith('worker-conversation-post:') else json.dumps({'id': 99})
        self.reporter.tick(self.runner, 4)
        control = self.board.request.call_args.args[1]['control']
        self.assertEqual(control['transport'], 'conversation')
        self.assertEqual(control['messageId'], 150)
        self.assertEqual(control['channel'], '')
        self.runner.pending_question = {'call': 'question', 'question': 'Which file?'}
        self.reporter.next_send = 0
        self.reporter.tick(self.runner, 4)
        self.assertEqual(self.board.request.call_args.args[1]['control']['mode'], 'clarification')
        print('Verified: conversation run/question targets use a distinct namespace without project channel references.')

    def test_opt_in_and_projection_excludes_private_events_and_credentials(self):
        ActivityReporter(SimpleNamespace(cfg={}), self.board).tick(self.runner, 4)
        self.board.request.assert_not_called()
        self.runner.live['items'] = [
            {'kind':'reasoning','event':'completed','at':time.time(),'detail':{'text':'private thought'}},
            {'kind':'commandExecution','event':'completed','at':time.time(),'detail':{'command':'cat .env','stdout':'unlabelled-value'}},
            {'kind':'agentMessage','event':'completed','at':time.time(),'detail':{'text':'Bearer very-private-token'}}]
        self.reporter.tick(self.runner, 4)
        payload = self.board.request.call_args.args[1]
        encoded = json.dumps(payload)
        for secret in ('private thought','unlabelled-value','very-private-token'): self.assertNotIn(secret,encoded)
        self.assertEqual(payload['control']['messageId'],99)
        self.assertEqual(len(payload['events']),2)
        print('Verified: board activity is opt-in and projects only bounded sanitized public events, never private reasoning or sensitive operations.')

    def test_failed_send_replays_exact_snapshot_and_does_not_restart_execution(self):
        self.board.request.side_effect = OSError('offline')
        self.reporter.tick(self.runner, 4)
        first = self.board.request.call_args.args[1]
        self.reporter.next_send = 0
        self.board.request.side_effect = lambda path, body, **kw: {'accepted':True,'sequence':body['sequence']}
        self.reporter.tick(self.runner, 4)
        self.assertEqual(first,self.board.request.call_args.args[1])
        self.runner.live['status']='completed'
        self.reporter.next_send=0
        self.reporter.tick(self.runner,4)
        final=self.board.request.call_args.args[1]
        self.assertEqual(final['sequence'],2)
        self.assertIsNone(final['control'])
        print('Verified: failed activity sends retain exact retry identity; completion advances the sequence and removes active controls.')

    def test_correlated_wait_control_uses_exact_question_and_clears_after_answer(self):
        self.reporter.tick(self.runner,4)
        self.db.execute("INSERT INTO task_work VALUES(4,'waiting',2)")
        self.db.execute("INSERT INTO task_questions(task,generation,message,state) VALUES(4,1,88,'sent')")
        self.db.execute("INSERT INTO task_questions(task,generation,message,state) VALUES(4,2,100,'sent')")
        self.db.commit()
        self.reporter.next_send=0
        self.reporter.tick()
        self.assertEqual(self.board.request.call_args.args[1]['control']['messageId'],100)
        self.assertEqual(self.board.request.call_args.args[1]['control']['mode'],'clarification')
        self.db.execute("UPDATE task_work SET state='ready'");self.db.commit()
        self.reporter.next_send=0;self.reporter.tick()
        self.assertIsNone(self.board.request.call_args.args[1]['control'])
        print('Verified: only the current clarification generation receives a control and answering removes it without consuming a model turn.')

    def test_saved_conversation_question_has_its_own_correlated_activity_without_prior_run(self):
        run = str(uuid.uuid4())
        self.db.execute("INSERT INTO task_work VALUES(4,'waiting',2)")
        self.db.execute("INSERT INTO task_questions VALUES(4,2,100,'sent',?)", (json.dumps(dict(requestId=str(uuid.uuid4()),runId=run,body='Which format?')),))
        self.db.commit()
        self.reporter.tick()
        payload = self.board.request.call_args.args[1]
        self.assertEqual(payload['runId'], run)
        self.assertEqual(payload['control'], dict(messageId=100, channel='', mode='clarification', canSteer=False, transport='conversation'))
        self.assertEqual(payload['answer'], 'Which format?')
        self.db.execute("UPDATE task_work SET state='ready'"); self.db.commit()
        self.reporter.next_send = 0; self.reporter.tick()
        self.assertIsNone(self.board.request.call_args.args[1]['control'])
        print('Verified: saved conversation question creates its own exact target and loses its control after the answer.')

    def test_outbox_stays_bounded(self):
        for _ in range(110):
            self.reporter.save(str(uuid.uuid4()),4,dict(status='completed',events=[],answer='',control=None))
        self.assertEqual(self.db.execute('SELECT count(*) FROM worker_activity_outbox').fetchone()[0],100)
        print('Verified: activity retention is bounded independently of run/task journals.')

    def test_unicode_payload_fits_actual_wire_budget(self):
        content=dict(status='completed',answer='😺'*15900,control=None,events=[dict(kind='status',text='😺'*1900,at=None) for _ in range(60)])
        self.reporter.save(str(uuid.uuid4()),4,content)
        body=self.db.execute('SELECT payload FROM worker_activity_outbox').fetchone()[0]
        self.assertLess(len(body.encode('utf-8')),140000)
        self.assertIn('omitted',body)
        print('Verified: escaped Unicode snapshots fit the request byte limit and disclose truncation.')

    def test_permanent_rejection_does_not_starve_newer_runs(self):
        self.reporter.capture(self.runner,4)
        self.runner.live['attempt']=str(uuid.uuid4())
        self.reporter.capture(self.runner,5)
        class Rejected(Exception): status=413
        self.board.request.side_effect=Rejected()
        self.reporter.tick()
        self.assertEqual(self.db.execute('SELECT count(*) FROM worker_activity_outbox WHERE sent=-1').fetchone()[0],1)
        self.board.request.side_effect=lambda path, body, **kw: {'accepted':True,'sequence':body['sequence']}
        self.reporter.next_send=0;self.reporter.tick()
        self.assertEqual(self.board.request.call_args.args[1]['taskId'],5)
        print('Verified: permanently rejected telemetry is retained locally without blocking newer run reports.')

if __name__ == '__main__': unittest.main()
