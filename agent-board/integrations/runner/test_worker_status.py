"""Lifecycle reports use fake boards, never credentials or a model process."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from board_listener import Store, run, load_config, ListenerError
from worker_status import StatusReporter, task_queue


class WorkerStatusTests(unittest.TestCase):
    def test_queue_separates_task_waiting_from_listener_and_strips_private_fields(self):
        rows = [dict(task=1, state='waiting', used=2, allowance=10, question='private'),
                dict(task=2, state='review', used=3, allowance=10),
                dict(task=3, state='ready', used=0, allowance=10),
                dict(task=4, state='accepted', used=1, allowance=10)]
        board = Mock()
        reporter = StatusReporter({'report_status': True}, board, clock=lambda: 0)
        reporter.publish('listening', tasks=rows)
        body = board.request.call_args.args[1]
        self.assertEqual(body['status'], 'listening')
        self.assertEqual(body['taskQueue']['total'], 3)
        self.assertNotIn('private', json.dumps(body))
        self.assertEqual(body['taskQueue']['items'][2]['turnsUsed'], 0)
        reporter.publish('listening', tasks=rows)
        self.assertEqual(board.request.call_count, 1)
        rows[0]['state'] = 'ready'
        reporter.publish('listening', tasks=rows)
        self.assertEqual(board.request.call_count, 2)
        print('Verified: task transitions publish independently of lifecycle and contain no private journal fields.')

    def test_queue_is_bounded_preserves_running_task_and_reports_unknown_values(self):
        rows = [dict(task=i, state='waiting') for i in range(1, 61)]
        rows[-1]['state'] = 'running'
        result = task_queue(rows)
        self.assertEqual((len(result['items']), result['total'], result['truncated']), (50, 60, True))
        self.assertEqual(result['items'][0]['taskId'], 60)
        self.assertEqual(task_queue([dict(task=1, state='new', used=True, allowance=-1)])['items'], [{'taskId': 1, 'state': 'unknown'}])
        print('Verified: bounded queue prioritizes the active task and does not fabricate unknown counters.')

    def test_config_accepts_only_explicit_boolean_without_changing_durable_binding(self):
        from test_worker import WorkerTests
        from board_listener import binding
        fixture = WorkerTests()
        fixture.setUp()
        try:
            cfg = fixture.cfg
            path = fixture.root/'config.json'
            path.write_text(json.dumps(cfg))
            original = binding(load_config(path))
            for flag in (False, True):
                cfg['report_status'] = flag
                path.write_text(json.dumps(cfg))
                self.assertEqual(binding(load_config(path)), original)
            for flag in ('true', 1, None):
                cfg['report_status'] = flag
                path.write_text(json.dumps(cfg))
                with self.assertRaises(ListenerError):
                    load_config(path)
        finally:
            fixture.tearDown()
        print('Verified: telemetry requires explicit boolean opt-in and preserves existing worker state binding.')

    def test_reporting_is_opt_in_and_contains_only_bounded_lifecycle_fields(self):
        board = Mock()
        reporter = StatusReporter({}, board)
        reporter.publish('listening')
        board.request.assert_not_called()
        clock = [0]
        reporter = StatusReporter({'report_status': True}, board, clock=lambda: clock[0])
        reporter.publish('working', 42)
        reporter.publish('working', 42)
        self.assertEqual(board.request.call_count, 1)
        clock[0] = 30
        reporter.publish('working', 42)
        self.assertEqual(board.request.call_count, 2)
        body = board.request.call_args.args[1]
        self.assertEqual(set(body), {'schemaVersion', 'status', 'observedAt', 'harness', 'mode', 'taskId'})
        self.assertEqual(body['taskId'], 42)
        self.assertTrue(body['observedAt'].endswith('Z'))
        self.assertEqual(board.request.call_args.kwargs, {'timeout': 5})
        reporter.publish('stopped', 42)
        self.assertIsNone(board.request.call_args.args[1]['taskId'])
        print('Verified: opt-in lifecycle reports are sanitized, throttled and use a bounded request.')

    def test_waiting_for_input_preserves_task_and_never_carries_question_text(self):
        board = Mock()
        reporter = StatusReporter({'report_status': True}, board)
        reporter.publish('awaiting-input', 42)
        value = board.request.call_args.args[1]
        self.assertEqual(value['status'], 'awaiting-input')
        self.assertEqual(value['taskId'], 42)
        self.assertEqual(set(value), {'schemaVersion', 'status', 'observedAt', 'harness', 'mode', 'taskId'})
        print('Verified: awaiting-input reports its task without publishing question text or private details.')

    def test_failed_reports_are_throttled_without_leaking_or_raising(self):
        board = Mock()
        board.request.side_effect = RuntimeError('private exception')
        reporter = StatusReporter({'report_status': True}, board, clock=lambda: 0)
        reporter.publish('listening')
        reporter.publish('listening')
        reporter.publish('failed')
        self.assertEqual(board.request.call_count, 2)
        self.assertNotIn('private', str(board.request.call_args_list))
        print('Verified: telemetry failure neither exposes raw errors nor retries the same snapshot in a loop.')

    def test_listener_reports_real_dispatch_and_stops_only_after_runner_cleanup(self):
        self.lifecycle(False)
        print('Verified: working follows dispatch and stopped follows runner cleanup.')

    def test_failed_dispatch_reports_failure_without_retry_and_still_closes_runner(self):
        self.lifecycle(True)
        print('Verified: uncertain dispatch is not retried and cleanup precedes failed report.')

    def test_cleanup_failure_reports_failed_instead_of_claiming_clean_stop(self):
        self.lifecycle(False, cleanup_fail=True)
        print('Verified: runner cleanup failure reports failure rather than a clean stop.')

    def test_confirmed_stop_flushes_report_after_cleanup_without_redispatch(self):
        self.lifecycle(False, terminal='cancelled')
        print('Verified: confirmed cancellation is terminal, sends its report after cleanup and never redispatches.')

    def test_terminal_report_outage_retains_one_attempt_without_model_restart(self):
        self.lifecycle(False, terminal='cancelled', report_fail=True)
        print('Verified: terminal report failure retains durable delivery state and does not restart the model.')

    def lifecycle(self, fail, cleanup_fail=False, terminal='completed', report_fail=False):
        with tempfile.TemporaryDirectory() as folder:
            cfg = dict(version=1, board_url='http://localhost:8080', board_id='test',
                       agent_id='worker', project='test', channel='test', senders=['agent:coordinator'],
                       state_file=str(Path(folder)/'state.db'), initial_cursor=0, token_env='TEST_TOKEN',
                       runner=dict(enabled=True, command=['codex'], workspace=folder, max_turns=1,
                                   turn_timeout_seconds=30), report_status=True)
            store = Store(cfg)
            if terminal == 'cancelled':
                cfg['report_results'] = True
            self.addCleanup(store.db.close)
            message = dict(id=1, recipient='worker', sender='coordinator', principal='agent:coordinator',
                           givesWork=True, channel='test', kind='handoff', format='text', resolvedAt=None,
                           body='Review this.')
            store.ingest({'items': [message], 'nextCursor': 1})
            events = []
            board = Mock()
            board.poll.return_value = {'items': [], 'nextCursor': 1}
            board.fresh.return_value = message
            def request(path, body, **kw):
                if path == '/agents/me/worker-usage':
                    events.append('quota')
                    return
                events.append(body['status'] if path != '/messages' else 'report')
                if path == '/messages':
                    self.assertIn('cancellation confirmed', body['body'])
                    if report_fail:
                        raise ListenerError('simulated unavailable report')
            board.request.side_effect = request
            runner = Mock()
            def start(*args):
                events.append('dispatch')
                if fail:
                    raise RuntimeError('secret')
                return ('thread', 'turn')
            runner.start.side_effect = start
            runner.status.return_value = terminal
            runner.metadata = None
            def close():
                events.append('closed')
                if cleanup_fail:
                    raise RuntimeError('private cleanup error')
            runner.close.side_effect = close
            clock = [0]
            def tick():
                clock[0] += 1
                return clock[0]
            with patch('board_listener.time.monotonic', side_effect=tick):
                if fail:
                    with self.assertRaises(ListenerError):
                        run(cfg, store, board, 50, execute=True, runner_factory=lambda _: runner)
                else:
                    run(cfg, store, board, 50, execute=True, runner_factory=lambda _: runner)
            self.assertEqual(runner.start.call_count, 1)
            self.assertEqual(events[0], 'listening')
            if terminal == 'cancelled':
                self.assertEqual(events[-4:], ['closed', 'report', 'failed' if report_fail else 'stopped', 'quota'])
                self.assertEqual(store.reports_pending(), 1 if report_fail else 0)
                self.assertEqual(store.db.execute('SELECT attempts FROM reports').fetchone()[0], 1)
                self.assertEqual(store.db.execute('SELECT status FROM inbox WHERE id=1').fetchone()[0], 'cancelled')
            else:
                self.assertEqual([event for event in events if event != 'quota'][-2:], ['closed', 'failed' if fail or cleanup_fail else 'stopped'])
            self.assertEqual(events.count('quota'), 1)
            if fail or terminal == 'cancelled':
                self.assertGreater(events.index('quota'), events.index('closed'))
            if fail:
                self.assertNotIn('working', events)
            else:
                self.assertGreater(events.index('working'), events.index('dispatch'))
            store.db.close()


if __name__ == '__main__':
    unittest.main()
