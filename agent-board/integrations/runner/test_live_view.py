import importlib.util
import json
import hashlib
import re
import sys
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch
import test_worker as fixtures
PLUGIN=fixtures.PLUGIN
sys.path.insert(0,str(PLUGIN/"runtime"))
from board_listener import Store, exclusive_lock
from codex_runner import CodexRunner

spec=importlib.util.spec_from_file_location('worker_live_view',PLUGIN/'runtime/live_view.py')
view=importlib.util.module_from_spec(spec)
spec.loader.exec_module(view)

class LiveViewTests(unittest.TestCase):
    setUp=fixtures.WorkerTests.setUp
    tearDown=fixtures.WorkerTests.tearDown

    def test_explicit_registry_distinguishes_two_workers_and_historical_state_is_never_live(self):
        store = Store(self.cfg)
        store.ingest({'items': [dict(id=1, channel='test', sender='coordinator', principal='agent:coordinator', givesWork=True, recipient='worker',
            kind='handoff', body='Do #7', references=[dict(kind='task', target='7', exists=True, label='Task seven')])], 'nextCursor': 1})
        registry_path = self.root/'viewer-registry.json'
        registry_path.write_text(json.dumps({'version': 1, 'workers': [dict(id='previous', agent_id='old-worker',
            state_file=self.cfg['state_file'], codex_home=self.cfg['runner']['codex_home'],
            stop_file=self.cfg['stop_file'], board_url=self.cfg['board_url'], historical=True)]}))
        workers = view.registry(self.cfg, registry_path)
        self.assertEqual(set(workers), {'current', 'previous'})
        with exclusive_lock(self.cfg['state_file']):
            self.assertEqual(view.snapshot(workers['current'])['status'], 'Listening')
            self.assertEqual(view.snapshot(workers['previous'])['status'], 'Historical')
            store.update(1, 'dispatched', attempt='first')
            current = view.snapshot(workers['current'], detail=False)
            self.assertEqual(current['status'], 'Working')
            self.assertEqual(current['current_request']['references'][0]['token'], '#7')
            Path(self.cfg['stop_file']).touch()
            self.assertEqual(view.snapshot(workers['current'])['status'], 'Stop requested')
            Path(self.cfg['stop_file']).unlink()
            store.update(1, 'needs-attention')
            self.assertEqual(view.snapshot(workers['current'])['status'], 'Needs attention')
            store.update(1, 'completed')
            self.assertEqual(view.snapshot(workers['current'])['status'], 'Budget exhausted')
        self.assertEqual(view.snapshot(workers['current'])['status'], 'Stopped')
        self.assertEqual(view.snapshot(workers['previous'])['agent'], 'old-worker')
        store.db.close()
        print('Verified: explicit registry entries stay distinct; listener, work, stop, attention and budget states follow local evidence, and history never claims to be live.')

    def test_handled_pages_retain_answers_and_interrupt_stale_runs_without_modifying_records(self):
        store = Store(self.cfg)
        messages = [dict(id=i, channel='test', sender='coordinator', principal='agent:coordinator', givesWork=True, recipient='worker', kind='handoff', body='Do #7') for i in range(1, 26)]
        store.ingest({'items': messages, 'nextCursor': 25})
        for i in range(1, 25): store.update(i, 'completed', attempt='attempt-'+str(i))
        store.update(24, 'needs-attention')
        store.db.close()
        root = self.root/'home'/'agentboard-results'; root.mkdir()
        result = root/(hashlib.sha256(b'attempt-24').hexdigest()+'.json')
        result.write_text(json.dumps({'status': 'running', 'answer': 'Saved answer token=fixture-secret'}))
        original = result.read_bytes()
        page = view.snapshot(self.cfg, 'handled')
        self.assertEqual(len(page['requests']), 20)
        self.assertTrue(page['has_more'])
        self.assertEqual(page['requests'][0]['id'], 24)
        self.assertEqual(page['requests'][0]['run']['status'], 'interrupted')
        self.assertIn('Saved answer', page['requests'][0]['answer'])
        self.assertNotIn('fixture-secret', json.dumps(page))
        older = view.snapshot(self.cfg, 'handled', page['next_before'])
        self.assertEqual([r['id'] for r in older['requests']], [4, 3, 2, 1])
        self.assertFalse(older['has_more'])
        self.assertEqual([r['id'] for r in view.snapshot(self.cfg, 'pending')['requests']], [25])
        self.assertEqual([r['id'] for r in view.snapshot(self.cfg, 'attention')['requests']], [24])
        self.assertNotIn(24, [r['id'] for r in view.snapshot(self.cfg, 'completed')['requests']])
        self.assertEqual(result.read_bytes(), original)
        print('Verified: active and handled pages are separate, pagination is bounded, legacy answers are redacted on read and stale runs are marked interrupted without rewriting history.')

    def test_cancelled_history_pages_preserve_redacted_results_without_dispatch_or_state_changes(self):
        store = Store(self.cfg)
        store.ingest({'items': [self.request(i) for i in range(1, 7)], 'nextCursor': 6})
        for i, status in enumerate(('cancelled', 'completed', 'needs-attention', 'cancelled', 'pending', 'cancelled'), 1):
            store.update(i, status, attempt='attempt-'+str(i) if status != 'pending' else None)
        original_rows = store.db.execute('SELECT * FROM inbox ORDER BY id').fetchall()
        records = {}
        for directory, source in (('agentboard-results', 4), ('agentboard-runs', 6)):
            root = self.root/'home'/directory
            root.mkdir()
            path = root/(hashlib.sha256(('attempt-'+str(source)).encode()).hexdigest()+'.json')
            path.write_text(json.dumps(dict(status='cancelled', source=source, started_at=10,
                ended_at=20, answer='Cancelled output token=fixture-secret', items=[])))
            records[path] = path.read_bytes()
        with patch.object(CodexRunner, '__init__', side_effect=AssertionError('viewer must not create a runner')):
            page = view.snapshot(self.cfg, 'cancelled', limit=2)
            self.assertEqual([r['id'] for r in page['requests']], [6, 4])
            self.assertTrue(page['has_more'])
            self.assertEqual(page['next_before'], 4)
            self.assertEqual(page['status'], 'Stopped')
            for request in page['requests']:
                self.assertEqual(request['status'], 'cancelled')
                self.assertEqual(request['run']['status'], 'cancelled')
                self.assertEqual(request['run']['timing'], dict(wall_seconds=10, counting=False))
                self.assertIn('Cancelled output', request['answer'])
            self.assertNotIn('fixture-secret', json.dumps(page))
            older = view.snapshot(self.cfg, 'cancelled', before=page['next_before'], limit=2)
            self.assertEqual([r['id'] for r in older['requests']], [1])
            self.assertIsNone(older['requests'][0]['run'])
            self.assertFalse(older['has_more'])
            self.assertIsNone(older['next_before'])
            for filter_name, ids in (('completed', [2]), ('attention', [3]), ('active', [5]),
                                     ('handled', [6, 4, 3, 2, 1])):
                self.assertEqual([r['id'] for r in view.snapshot(self.cfg, filter_name)['requests']], ids)
        self.assertEqual(store.db.execute('SELECT * FROM inbox ORDER BY id').fetchall(), original_rows)
        store.db.close()
        for path, original in records.items(): self.assertEqual(path.read_bytes(), original)
        print('Verified: cancelled inbox history pages independently of completed and attention history, retains redacted current and legacy results, and neither dispatches nor rewrites saved state.')

    def test_registry_refuses_workspace_state_duplicate_ids_and_credential_bearing_origins(self):
        entry = dict(id='old', agent_id='worker', state_file=self.cfg['state_file'],
            codex_home=self.cfg['runner']['codex_home'], stop_file=self.cfg['stop_file'], board_url=self.cfg['board_url'])
        path = self.root/'registry.json'
        for bad in (dict(entry, id='current'), dict(entry, historical='false'),
                    dict(entry, board_url='https://user:secret@example.test'),
                    dict(entry, state_file=str(self.root/'workspace'/'state.sqlite3'))):
            path.write_text(json.dumps({'version': 1, 'workers': [bad]}))
            with self.assertRaises(view.ListenerError): view.registry(self.cfg, path)
        print('Verified: registry configuration cannot register workspace state, duplicate identity, ambiguous historical flags or credential-bearing links.')

    def test_snapshot_is_read_only_and_excludes_credentials(self):
        store=Store(self.cfg)
        store.ingest({'items':[dict(id=1,channel='test',sender='coordinator', principal='agent:coordinator', givesWork=True,recipient='worker',kind='handoff',body='<script>untrusted</script>')], 'nextCursor':1})
        store.db.close()
        with exclusive_lock(self.cfg['state_file']):
            state=view.snapshot(self.cfg)
        self.assertTrue(state['running'])
        self.assertEqual(state['attempts'],0)
        self.assertEqual(state['requests'][0]['body'],'<script>untrusted</script>')
        serialized=json.dumps(state)
        self.assertNotIn('credential_file',serialized)
        self.assertNotIn('token_env',serialized)
        self.assertFalse(view.snapshot(self.cfg)['running'])
        print('Verified: observing the live inbox neither dispatches nor exposes credentials and detects stopped listeners.')

    def test_http_requires_token_and_rejects_foreign_hosts_and_origins(self):
        store=Store(self.cfg);store.db.close()
        server=view.make_server(self.cfg,0,'private-test-key')
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        url='http://127.0.0.1:'+str(server.server_port)
        try:
            for headers,code in [({},401),({'Authorization':'Bearer wrong'},401),
                    ({'Authorization':'Bearer private-test-key','Origin':'https://evil.example'},403),
                    ({'Authorization':'Bearer private-test-key','Host':'evil.example'},403)]:
                for route in ('/api/state', '/api/events'):
                    with self.assertRaises(urllib.error.HTTPError) as caught:
                        urllib.request.urlopen(urllib.request.Request(url+route,headers=headers))
                    self.assertEqual(caught.exception.code,code)
            req=urllib.request.Request(url+'/api/state',headers={'Authorization':'Bearer private-test-key'})
            with urllib.request.urlopen(req) as response:
                self.assertEqual(response.headers['Cache-Control'],'no-store')
                self.assertEqual(json.load(response)['agent'],'worker')
            with urllib.request.urlopen(url+'/?worker=current&view=handled') as response:
                page=response.read().decode()
                self.assertNotIn('innerHTML',page)
                self.assertNotIn('private-test-key',page)
                policy = dict(part.strip().split(" ", 1) for part in response.headers['Content-Security-Policy'].split(";"))
                self.assertEqual(policy['script-src'], "'self'")
                self.assertEqual(policy['frame-ancestors'], "'none'")
                self.assertEqual(policy['style-src'], "'unsafe-inline'")
                self.assertEqual(re.findall(r'<script\b[^>]*>([\s\S]*?)</script>', page), ["", "", "", ""])
                self.assertNotRegex(page, r'\son[a-z]+\s*=')
            for asset in ('marked.js','dompurify.js','render-markdown.js','live-view.js'):
                with urllib.request.urlopen(url+'/assets/'+asset) as response:
                    self.assertTrue(response.headers['Content-Type'].startswith('text/javascript'))
                    self.assertGreater(len(response.read()),100)
            for route in ('/worker.json','/assets/../worker.json','/assets/vendor/versions.json'):
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    urllib.request.urlopen(url+route)
                self.assertEqual(caught.exception.code,404)
        finally:
            server.shutdown();server.server_close();thread.join()
        print('Verified: live data requires a private token; foreign hosts/origins and arbitrary file access are refused.')

    def test_complete_visible_messages_redact_secrets_without_persisting_partial_deltas(self):
        runner=CodexRunner.__new__(CodexRunner)
        runner.cfg=self.cfg['runner']
        runner.live={'attempt':'fixture','status':'running','answer':'','items':[]}
        runner.observe({'method':'item/agentMessage/delta','params':{'delta':'First streamed text'}})
        path=Path(runner.cfg['codex_home'])/'agentboard-live.json'
        self.assertFalse(path.exists())
        runner.observe({'method':'item/completed','params':{'item':{'type':'agentMessage','text':'First visible message'}}})
        self.assertEqual(json.loads(path.read_text())['answer'],'First visible message')
        runner.observe({'method':'item/reasoning/textDelta','params':{'delta':'PRIVATE REASONING'}})
        runner.observe({'method':'item/started','params':{'item':{'type':'commandExecution','command':'echo --password sensitive-value'}}})
        runner.observe({'method':'turn/completed','params':{'turn':{'status':'completed'}}})
        text=path.read_text()
        self.assertNotIn('PRIVATE REASONING',text)
        self.assertNotIn('sensitive-value',text)
        self.assertIn('[REDACTED]',text)
        self.assertEqual(json.loads(text)['status'],'completed')
        print('Verified: complete visible messages appear before turn completion; secrets and reasoning do not enter persisted detail.')

    def test_sensitive_start_protects_commandless_completion_and_analysis_cannot_replace_answer(self):
        runner = CodexRunner.__new__(CodexRunner)
        runner.cfg = self.cfg['runner']; runner.answer = 'Public answer'; runner.attempt = 'fixture'
        runner.thread = 'thread'; runner.turn = 'turn'; runner.metadata = {'model': 'observed'}
        runner.live = {'attempt': 'fixture', 'status': 'running', 'answer': 'Public answer', 'items': []}
        runner.handle({'method': 'item/started', 'params': {'item': {'type': 'commandExecution', 'id': 'read1', 'command': 'cat auth.json'}}})
        runner.handle({'method': 'item/completed', 'params': {'item': {'type': 'commandExecution', 'id': 'read1', 'aggregatedOutput': 'opaque-fixture-secret'}}})
        runner.handle({'method': 'item/completed', 'params': {'item': {'type': 'agentMessage', 'channel': 'analysis', 'text': 'private-thought'}}})
        runner.handle({'method': 'item/completed', 'params': {'threadId': 'other-thread', 'item': {'type': 'agentMessage', 'text': 'unrelated-answer'}}})
        runner.save_result('completed')
        for path in (self.root/'home').rglob('*.json'):
            content = path.read_text()
            self.assertNotIn('opaque-fixture-secret', content)
            self.assertNotIn('private-thought', content)
            self.assertNotIn('unrelated-answer', content)
            if path.name != 'index.json': self.assertIn('Public answer', content)
        record = view.run_record(view.read_json(self.root/'home'/'agentboard-runs'/(hashlib.sha256(b'fixture').hexdigest()+'.json')))
        self.assertEqual(record['status'], 'completed')
        self.assertIn('ended_at', record)
        runner.save_result('completed')
        self.assertEqual(len(list((self.root/'home'/'agentboard-runs').glob('?'*64+'.json'))), 1)
        print('Verified: sensitive commands suppress later opaque output, analysis cannot replace saved answers, and repeated result persistence retains one durable run.')

    def test_selected_run_recovers_sanitized_detail_after_missed_notification(self):
        store = Store(self.cfg)
        self.addCleanup(store.db.close)
        store.ingest({'items': [self.request()], 'nextCursor': 1})
        store.update(1, 'dispatched', attempt='streamed')
        store.db.close()
        server = view.make_server(self.cfg, 0, 'fixture-key')
        self.addCleanup(server.server_close)
        runner = CodexRunner.__new__(CodexRunner)
        runner.cfg = self.cfg['runner']; runner.metadata = {}
        runner.thread = 'thread'; runner.turn = 'turn'
        runner.attempt = 'streamed'; runner.answer = 'Public answer token=fixture-secret'
        runner.live = dict(attempt='streamed', source=1, status='running', items=[], started_at=10)
        cursor = server.events.cursor()
        runner.save_result('completed')
        self.assertNotEqual(server.events.wait(cursor, 2), cursor)
        key = hashlib.sha256(b'streamed').hexdigest()
        detail = view.snapshot(self.cfg, before=2, run_key=key)['requests'][0]['run']
        self.assertEqual(detail['status'], 'completed')
        self.assertIn('Public answer', detail['answer'])
        self.assertNotIn('fixture-secret', json.dumps(detail))
        # A reconnect does not require replaying an ephemeral notification to find this run.
        self.assertEqual(view.snapshot(self.cfg, before=2, run_key=key)['requests'][0]['run'], detail)
        print('Verified: real runner publication wakes the viewer and selected-run recovery reads durable redacted detail.')

    def test_retry_attempts_keep_separate_readable_run_records_with_bounded_index(self):
        store = Store(self.cfg)
        store.ingest({'items':[dict(id=1,channel='test',sender='coordinator', principal='agent:coordinator', givesWork=True,recipient='worker',kind='handoff',body='Do #7')], 'nextCursor':1})
        runner = CodexRunner.__new__(CodexRunner)
        runner.cfg = self.cfg['runner']; runner.metadata = {}; runner.thread = 'thread'; runner.turn = 'turn'
        for attempt, outcome in [('failed-first', 'failed'), ('verified-second', 'completed')]:
            runner.attempt = attempt; runner.answer = outcome+' answer'
            runner.live = dict(attempt=attempt, source=1, label='Task #7 · Request ^1', status='running', items=[], started_at=10)
            runner.save_result(outcome)
            store.update(1, 'completed', attempt=attempt)
        store.db.close()
        first_key = hashlib.sha256(b'failed-first').hexdigest()
        current = view.snapshot(self.cfg)['requests'][0]
        self.assertEqual(current['run']['status'], 'completed')
        self.assertEqual(len(current['runs']), 2)
        previous = view.snapshot(self.cfg, run_key=first_key)['requests'][0]
        self.assertEqual(previous['run']['status'], 'failed')
        self.assertEqual(previous['answer'], 'failed answer')
        traversal = view.snapshot(self.cfg, run_key='../auth')['requests'][0]
        self.assertEqual(traversal['run']['status'], 'completed')
        print('Verified: failed and successful attempts remain separate and selectable; the local run selector cannot address arbitrary files.')


    # #102: timers read from recorded transitions. What must never happen is a clock that keeps running for
    # a worker that is not there, or a duration made up where nothing was recorded.
    def request(self, id=1):
        return dict(id=id, channel='test', sender='coordinator', principal='agent:coordinator', givesWork=True,
                    recipient='worker', kind='handoff', body='Do #7')

    def test_timers_follow_recorded_transitions_and_never_tick_for_a_stopped_worker(self):
        self.cfg['lifetime_turn_limit'] = 5
        clock = {'now': 1000.0}
        home = Path(self.cfg['runner']['codex_home'])
        live = lambda **fields: (home/'agentboard-live.json').write_text(json.dumps(dict(attempt='a', source=1, items=[], **fields)))
        with patch('time.time', side_effect=lambda: clock['now']):
            store = Store(self.cfg)
            store.ingest({'items': [self.request()], 'nextCursor': 1})
            clock['now'] = 1030.0; store.update(1, 'starting', attempt='a')
            clock['now'] = 1031.0; store.update(1, 'dispatched')
            live(status='running', started_at=1030.0, updated_at=1090.0)
            clock['now'] = 1100.0
            with exclusive_lock(self.cfg['state_file']):
                working = view.snapshot(self.cfg)
            stopped = view.snapshot(self.cfg)
            clock['now'] = 1200.0; store.update(1, 'completed')
            live(status='completed', started_at=1030.0, updated_at=1200.0, ended_at=1200.0)
            clock['now'] = 1500.0
            with exclusive_lock(self.cfg['state_file']):
                idle = view.snapshot(self.cfg)
            after = view.snapshot(self.cfg)
        store.db.close()
        self.assertEqual(working['status'], 'Working')
        self.assertEqual((working['timers']['working_since'], working['timers']['working_seconds']), (1030.0, 70.0))
        timing = working['requests'][0]['timing']
        self.assertEqual((timing['received_at'], timing['started_at'], timing['queued_seconds'], timing['wall_seconds'], timing['counting']),
                         (1000.0, 1030.0, 30.0, 70.0, True))
        self.assertEqual(working['live']['timing'], dict(wall_seconds=70.0, counting=True))
        # Same files, listener not running: nothing counts, and the lost run reports only what was seen.
        self.assertEqual(stopped['status'], 'Stopped')
        self.assertEqual((stopped['timers']['working_seconds'], stopped['timers']['idle_seconds']), (None, None))
        self.assertEqual(stopped['live']['timing'], dict(wall_seconds=None, at_least_seconds=60.0, counting=False))
        self.assertEqual((stopped['requests'][0]['timing']['wall_seconds'], stopped['requests'][0]['timing']['counting']), (None, False))
        # Finished: a fixed duration, and idle counted from the finish, not from whenever someone looked.
        self.assertEqual(idle['status'], 'Listening')
        self.assertEqual((idle['timers']['idle_since'], idle['timers']['idle_seconds'], idle['timers']['working_seconds']), (1200.0, 300.0, None))
        finished = idle['requests'][0]['timing']
        self.assertEqual((finished['finished_at'], finished['wall_seconds'], finished['counting']), (1200.0, 170.0, False))
        self.assertEqual(idle['live']['timing'], dict(wall_seconds=170.0, counting=False))
        self.assertEqual(after['timers']['idle_seconds'], None, 'a stopped worker is not idle, it is stopped')
        print('Verified: working, finished and idle timers come from recorded transitions; a stopped worker shows last-known values and nothing counts.')

    def test_the_attempt_total_counts_overlapping_time_once_and_flags_an_attempt_with_no_recorded_end(self):
        store = Store(self.cfg)
        store.ingest({'items': [self.request()], 'nextCursor': 1})
        store.update(1, 'completed', attempt='last')
        runs = Path(self.cfg['runner']['codex_home'])/'agentboard-runs'
        runs.mkdir(parents=True, exist_ok=True)
        index = [dict(key=k*64, source=1, label=k, status=s, started_at=a, ended_at=b) for k, s, a, b in
                 (('a', 'failed', 100.0, 160.0), ('b', 'completed', 150.0, 200.0), ('c', 'completed', 300.0, 330.0))]
        (runs/'index.json').write_text(json.dumps(index))
        timing = view.snapshot(self.cfg)['requests'][0]['timing']
        self.assertEqual((timing['attempts'], timing['attempts_wall_seconds'], timing['attempts_incomplete']), (3, 130.0, False),
                         '100-200 overlapped is 100 seconds once, plus 30: never the 140 a plain sum gives')
        (runs/'index.json').write_text(json.dumps(index + [dict(key='d'*64, source=1, label='d', status='running', started_at=400.0)]))
        timing = view.snapshot(self.cfg)['requests'][0]['timing']
        self.assertEqual((timing['attempts'], timing['attempts_wall_seconds'], timing['attempts_incomplete']), (4, 130.0, True),
                         'an attempt with no recorded end is flagged, not counted to now')
        store.db.close()
        print('Verified: retried attempts total their wall-clock time with overlaps counted once; an unended attempt is flagged, not guessed.')

if __name__=='__main__': unittest.main()
