import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from board_listener import Board, BoardUnavailable, ListenerError, Store, fresh_refusal, run


class AssignmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.cfg = dict(version=1, board_url='http://localhost', board_id='test', agent_id='worker',
            project='project', channel='channel', senders=['agent:coordinator'], initial_cursor=0,
            state_file=str(Path(self.temp.name)/'inbox.db'), token_env='TEST_TOKEN',
            listen_assignments=True, lifetime_turn_limit=1,
            runner=dict(enabled=True, command=['fake'], workspace=self.temp.name, max_turns=2,
                        turn_timeout_seconds=30, mode='execute', task_ids=[7]))
        self.store = Store(self.cfg)
        self.task = dict(id=7, version=1, state='claimed', assignee='worker', channel='channel',
                         assignedBy='agent:coordinator', givesWork=True)
        self.events = [dict(id=10, taskId=7, event='assigned', principal='agent:coordinator')]
        self.board = object.__new__(Board)
        self.board.cfg = self.cfg
        self.board.get = self.get
        self.board.verify = lambda: None
        self.board.poll = lambda cursor, seconds: dict(items=[], nextCursor=cursor)
        self.actions = []
        def action(task, action, *args, **kwargs):
            self.actions.append(action)
            self.task['version'] += 1
            return copy.deepcopy(self.task)
        self.board.task_action = action

    def get(self, path):
        if path.endswith('/events'): return copy.deepcopy(self.events)
        if path.startswith('/tasks?'): return dict(items=[copy.deepcopy(self.task)])
        return copy.deepcopy(self.task)

    def assign(self, epoch=11):
        self.task['version'] += 1
        self.events.append(dict(id=epoch, taskId=7, event='assigned', principal='agent:coordinator'))
        return self.board.assignment(7)

    def tearDown(self):
        self.store.db.close()
        self.temp.cleanup()

    def test_restart_keeps_pending_assignment_but_recorded_opt_out_rebaselines(self):
        self.store.activate_assignments([self.board.assignment(7)])
        self.store.ingest_assignment(self.assign())
        self.store.db.close()
        self.store = Store(self.cfg)
        self.store.activate_assignments([self.board.assignment(7)])
        self.assertEqual(self.store.pending()['id'], -11)
        self.assertEqual(self.store.attempts(), 0)
        self.cfg['listen_assignments'] = False
        self.store.activate_assignments([])
        self.cfg['listen_assignments'] = True
        self.store.activate_assignments([self.assign(12)])
        self.assertIsNone(self.store.pending())
        self.store.ingest_assignment(self.assign(13))
        self.assertEqual(self.store.pending()['id'], -13)
        print('Verified: ordinary restart preserves queued assignments; recorded opt-out establishes a fresh baseline.')

    def test_persistent_idle_survives_outage_without_model_calls_and_stops(self):
        from unittest.mock import Mock
        polls = [0]
        clock = [0.0]
        def tick():
            clock[0] += 60
            return clock[0]
        def poll(cursor, seconds):
            polls[0] += 1
            self.assertLessEqual(seconds, 25)
            if polls[0] <= 7:
                raise BoardUnavailable(503, None)
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        factory = Mock()
        with patch('board_listener.time.monotonic', side_effect=tick):
            run(self.cfg, self.store, self.board, 1, execute=True, runner_factory=factory,
                stop=lambda: polls[0] >= 10, stay_listening=True)
        factory.assert_not_called()
        self.assertEqual(polls[0], 10)
        self.assertEqual(self.store.attempts(), 0)
        print('Verified: persistent idle outlasts its old deadline and seven outages without model calls, then honors stop.')

    def test_persistent_listening_never_renews_execution_budget(self):
        from unittest.mock import Mock
        self.store.db.execute("INSERT INTO inbox(board,id,payload,status,attempt) VALUES ('test',1,'{}','completed','used')")
        self.store.db.commit()
        polls = [0]
        def poll(cursor, seconds):
            polls[0] += 1
            if polls[0] == 1: self.assign()
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        factory = Mock()
        run(self.cfg, self.store, self.board, 1, execute=True, runner_factory=factory,
            stop=lambda: polls[0] >= 10, stay_listening=True)
        factory.assert_not_called()
        self.assertEqual(self.store.attempts(), 1)
        self.assertEqual(self.store.pending()['id'], -11)
        print('Verified: persistent listening retains queued work and consumed budget without starting a model.')

    def test_assigned_event_is_intake_and_heartbeat_is_not_new_work(self):
        self.store.baseline_assignments([self.board.assignment(7)])
        self.store.ingest_assignment(self.assign())
        row = self.store.pending()
        self.assertEqual(row['id'], -11)
        self.board.prepare_task(json.loads(row['payload']))
        self.store.ingest_assignment(self.board.assignment(7))
        self.assertEqual(self.store.summary()['counts'], {'pending': 1})
        self.assertEqual(self.actions, ['heartbeat'])
        print('Verified: actual assigned events trigger intake; lease adoption preserves assigner and heartbeat does not duplicate it.')

    def test_baseline_and_reenable_never_replay_old_assignments_or_reset_budget(self):
        self.store.baseline_assignments([self.board.assignment(7)])
        self.store.ingest_assignment(self.board.assignment(7))
        self.assertIsNone(self.store.pending())
        self.store.ingest_assignment(self.assign())
        self.store.update(-11, 'completed', attempt='used')
        self.store.ingest_assignment(self.assign(12))
        self.store.baseline_assignments([self.assign(13)])
        self.assertIsNone(self.store.pending())
        self.assertEqual(self.store.attempts(), 1)
        self.assertEqual(self.store.summary()['counts'], {'completed': 1, 'refused': 1})
        print('Verified: activation skips historical and opt-out work, retires queued assignments and preserves attempts.')

    def test_restart_and_duplicate_replay_preserve_history(self):
        self.store.baseline_assignments([self.board.assignment(7)])
        self.store.ingest_assignment(self.assign())
        self.store.update(-11, 'dispatched', attempt='used')
        self.store.db.close()
        self.store = Store(self.cfg)
        self.store.baseline_assignments([self.board.assignment(7)])
        self.store.ingest_assignment(self.board.assignment(7))
        self.assertEqual(self.store.summary()['counts'], {'needs-attention': 1})
        self.assertEqual(self.store.attempts(), 1)
        print('Verified: restart quarantines interrupted assignment and replay cannot redispatch or erase budget.')

    def test_fresh_revocation_reassignment_cancellation_and_expiry_refuse(self):
        self.store.baseline_assignments([self.board.assignment(7)])
        self.store.ingest_assignment(self.assign())
        for field, value in [('givesWork', False), ('assignee', 'other'), ('state', 'cancelled'), ('state', 'open'), ('assignedBy', 'operator')]:
            original = self.task[field]
            self.task[field] = value
            self.assertIsNotNone(fresh_refusal(self.store, self.board.assignment(7), -11), field)
            self.task[field] = original
        self.assertEqual(fresh_refusal(self.store, self.assign(12), -11), 'unverified')
        print('Verified: fresh permission revocation, cancellation, expired effective lease and replacement assignment refuse old work.')

    def test_project_scope_and_mixed_snapshot_fail_closed(self):
        original = self.board.get
        self.board.get = lambda path: {'items': []} if path.startswith('/tasks?') else original(path)
        self.assertFalse(self.board.assignment(7)['assignment_live'])
        self.board.get = original
        count = [0]
        def changing(path):
            value = original(path)
            if path == '/tasks/7':
                count[0] += 1
                value['version'] = count[0]
            return value
        self.board.get = changing
        with self.assertRaises(BoardUnavailable): self.board.assignment(7)
        print('Verified: configured project membership and coherent task versions are required.')

    def exercise(self, revoke=False, budget=False):
        calls = []
        test = self
        class Runner:
            def start(self, message, attempt, thread):
                calls.append(message)
                if revoke: test.task['givesWork'] = False
                return 'thread', 'turn'
            def status(self): return 'completed'
            def close(self): calls.append('closed')
        polls = [0]
        def poll(cursor, seconds):
            polls[0] += 1
            if polls[0] == 1: self.assign()
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        if budget:
            self.store.db.execute("INSERT INTO inbox(board,id,payload,status,attempt) VALUES ('test',1,'{}','completed','used')")
            self.store.db.commit()
        clock = [0.0]
        def tick():
            clock[0] += 0.1
            return clock[0]
        with patch('board_listener.time.monotonic', side_effect=tick):
            run(self.cfg, self.store, self.board, 6, execute=True, runner_factory=lambda cfg: Runner(),
                capacity_provider=lambda *args, **kwargs: True)
        return calls

    def test_one_dispatch_then_execution_complete_is_not_acceptance(self):
        calls = self.exercise()
        self.assertEqual(len([c for c in calls if isinstance(c, dict)]), 1)
        self.assertEqual(self.store.summary()['counts'], {'completed': 1})
        self.assertEqual(self.actions, ['heartbeat'])
        self.assertEqual(self.task['state'], 'claimed')
        print('Verified: one dispatch per assignment, no task completion/acceptance or unsafe release; lease expires independently.')

    def test_exhausted_budget_cannot_be_overridden_by_capacity_provider(self):
        self.assertEqual(self.exercise(budget=True), [])
        self.assertEqual(self.actions, [])
        print('Verified: exhausted local budget prevents invocation and lease adoption even with available account capacity.')

    def test_running_revocation_interrupts_without_releasing_replacement(self):
        with self.assertRaises(ListenerError): self.exercise(revoke=True)
        self.assertEqual(self.store.summary()['counts'], {'needs-attention': 1})
        self.assertNotIn('release', self.actions)
        print('Verified: running authorization revocation interrupts and retains attention state without unsafe release.')

    def test_assignment_negative_ids_do_not_collide_with_messages_or_emit_fake_replies(self):
        self.cfg['report_results'] = True
        self.store.baseline_assignments([self.board.assignment(7)])
        self.store.ingest_assignment(self.assign())
        self.store.ingest(dict(nextCursor=11, items=[dict(id=11, recipient='worker', sender='coordinator',
            principal='agent:coordinator', givesWork=True, channel='channel', kind='handoff', body='Do #7')]))
        self.store.update(-11, 'completed', attempt='assignment')
        self.assertEqual(self.store.pending()['id'], 11)
        self.assertEqual(self.store.reports_pending(), 0)
        print('Verified: synthetic assignment IDs coexist with old message inbox and never become invalid message replies.')

if __name__ == '__main__': unittest.main()

class AssignmentViewCompatibilityTests(unittest.TestCase):
    def test_old_viewer_reads_negative_ids_and_status_resolves_message_task(self):
        import importlib.util
        import sys
        plugin = Path(__file__).resolve().parents[1] / 'codex-plugin/agentboard'
        sys.path.insert(0, str(plugin/'runtime'))
        def module(name, path):
            spec = importlib.util.spec_from_file_location(name, path)
            value = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(value)
            return value
        view = module('assignment_view_test', plugin/'runtime/live_view.py')
        worker = module('assignment_worker_test', plugin/'scripts/worker.py')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cfg = dict(board_id='test', board_url='http://localhost', agent_id='worker', project='project',
                channel='channel', senders=['agent:coordinator'], initial_cursor=0, token_env='TEST',
                state_file=str(root/'inbox.db'), stop_file=str(root/'stop'), lifetime_turn_limit=2,
                listen_assignments=True, runner=dict(command=['fake'], workspace=directory,
                    codex_home=directory, mode='execute', task_ids=[7]))
            store = Store(cfg)
            try:
                store.db.execute("INSERT INTO inbox(board,id,payload,status,attempt) VALUES (?,?,?,?,?)",
                    ('test', -11, json.dumps(dict(assignment_task_id=7, body='Do #7', sender='agent:coordinator')),
                     'dispatched', 'used'))
                store.db.commit()
                snapshot = view.snapshot(cfg)
                self.assertEqual(snapshot['current_request']['id'], -11)
                self.assertEqual(snapshot['requests'][0]['id'], -11)
                self.assertEqual(worker.status(cfg)['active_task'], 7)
                store.update(-11, 'completed')
                store.ingest(dict(nextCursor=11, items=[dict(id=11, recipient='worker', sender='coordinator',
                    principal='agent:coordinator', givesWork=True, channel='channel', kind='handoff', body='Do #7')]))
                store.update(11, 'dispatched', attempt='message')
                status = worker.status(cfg)
                self.assertEqual(status['active_task'], 7)
                self.assertEqual(status['remaining_local_turns'], 0)
            finally:
                store.db.close()
        print('Verified: old viewer reads synthetic IDs; status resolves active tasks for assignments and messages separately from allowance.')
