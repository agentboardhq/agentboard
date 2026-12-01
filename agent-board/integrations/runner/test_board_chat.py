import json
import queue
import unittest
from unittest.mock import Mock, patch
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "antigravity-worker"))
import test_assignments
from board_chat import BoardChat
from codex_runner import CodexRunner


class ChatTests(unittest.TestCase):
    setUp = test_assignments.AssignmentTests.setUp
    tearDown = test_assignments.AssignmentTests.tearDown
    get = test_assignments.AssignmentTests.get

    def bridge(self, question=False):
        self.posts = []
        def post(path, payload):
            self.posts.append(payload)
            return {'id': 100 + len(self.posts)}
        self.board.request = post
        self.runner = Mock(attempt='attempt', pending_question={'call': 'call', 'question': 'Which format?'} if question else None)
        self.chat = BoardChat(self.store, self.board)
        anchors = self.chat.anchors(self.runner, 7)
        self.target = max(anchors)
        self.message = dict(id=200, replyTo=self.target, recipient='worker', channel='channel',
                            principal='agent:coordinator', givesWork=True, kind='message', body='Use CSV.')
        self.board.fresh = lambda id: self.message
        self.chat.capture({'items': [self.message]}, self.runner, 7)

    def test_local_worker_can_stop_without_claiming_live_steering(self):
        from antigravity_worker.registration import register
        register()
        self.cfg['runner']['harness'] = 'antigravity'
        self.bridge()
        self.assertIn('Live text steering is unavailable', self.posts[0]['body'])
        self.chat.deliver(self.runner, 7)
        self.runner.steer.assert_not_called()
        self.assertIn('not delivered', self.posts[-1]['body'])
        self.message = dict(self.message, id=201, body='/stop')
        self.chat.capture({'items': [self.message]}, self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.runner.interrupt.assert_called_once()
        self.assertIn('Cancellation requested', self.posts[-1]['body'])
        print('Verified: local worker stop uses the same authorized run target; unsupported steering is explicitly refused.')

    def test_listener_asks_then_resumes_one_turn_on_authorized_reply(self):
        from board_listener import run
        self.cfg['board_chat'] = True
        posts, starts, answers = [], [], []
        def post(path, payload):
            posts.append(payload)
            return {'id': 100 + len(posts)}
        self.board.request = post
        test = self
        class Runner:
            attempt = None
            pending_question = None
            def start(self, message, attempt, saved):
                self.attempt = attempt
                starts.append(attempt)
                return 'thread', 'turn'
            def status(self):
                if answers: return 'completed'
                self.pending_question = {'call': 'call', 'question': 'Format?'}
                return 'awaiting-input'
            def answer_question(self, body, call):
                answers.append((body, call))
                self.pending_question = None
            def close(self): pass
        polls = [0]
        reply = dict(id=200, replyTo=102, recipient='worker', channel='channel',
                     principal='agent:coordinator', givesWork=True, kind='message', body='CSV')
        self.board.fresh = lambda id: reply
        def poll(cursor, seconds):
            polls[0] += 1
            if polls[0] == 1: test_assignments.AssignmentTests.assign(test)
            items = [reply] if len(posts) >= 2 and cursor < 200 else []
            return {'items': items, 'nextCursor': 200 if items else cursor}
        self.board.poll = poll
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner(),
            stop=lambda: polls[0] >= 5)
        self.assertEqual(len(starts), 1)
        self.assertEqual(answers, [('CSV', 'call')])
        self.assertEqual(self.store.attempts(), 1)
        self.assertEqual(self.store.summary()['counts'], {'completed': 1})
        print('Verified: listener publishes question, consumes authorized reply and completes the same single attempt.')

    def test_question_answer_once_and_separate_delivery_receipt(self):
        self.bridge(True)
        self.chat.deliver(self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.runner.answer_question.assert_called_once_with('Use CSV.', 'call')
        self.runner.steer.assert_not_called()
        self.assertEqual(len(self.posts), 3)
        self.assertEqual(self.posts[-1]['replyTo'], 200)
        self.assertEqual(self.posts[-1]['meta']['workerControlReceipt'], {
            'version': 1, 'runId': 'attempt', 'taskId': 7,
            'messageId': 200, 'targetMessageId': self.target, 'state': 'answer-sent'})
        print('Verified: correlated clarification sends once and records a distinct board receipt.')

    def test_revocation_spoofed_principal_and_reassignment_refuse(self):
        for change in [{'givesWork': False}, {'principal': 'agent:stranger'}, {'replyTo': 999}]:
            with self.subTest(change=change):
                self.store.db.execute('DELETE FROM worker_chat') if self.store.db.execute("SELECT 1 FROM sqlite_master WHERE name='worker_chat'").fetchone() else None
                self.bridge()
                self.message.update(change)
                self.chat.deliver(self.runner, 7)
                self.runner.steer.assert_not_called()
        print('Verified: fresh revoked, spoofed and mismatched replies cannot steer.')

    def test_uncertain_delivery_never_replays(self):
        self.bridge()
        self.runner.steer.side_effect = RuntimeError('lost acknowledgement')
        with self.assertRaises(RuntimeError): self.chat.deliver(self.runner, 7)
        with self.assertRaises(RuntimeError): self.chat.deliver(self.runner, 7)
        self.runner.steer.assert_called_once()
        self.assertIn('uncertain', self.posts[-1]['body'])
        self.assertEqual(self.posts[-1]['meta']['workerControlReceipt']['state'], 'uncertain')
        print('Verified: lost steering acknowledgement is retained and never automatically replayed.')

    def test_question_retry_freezes_payload_and_redacts_bearer(self):
        self.bridge(True)
        self.runner.pending_question = {'call': 'second', 'question': 'Check Bearer secret-value'}
        seen = []
        def post(path, payload):
            seen.append(payload)
            if len(seen) == 1: raise OSError('lost reply')
            return {'id': 150}
        self.board.request = post
        with self.assertRaises(OSError): self.chat.anchors(self.runner, 7)
        self.chat.anchors(self.runner, 7)
        self.assertEqual(seen[0], seen[1])
        self.assertNotIn('secret-value', seen[0]['body'])
        print('Verified: uncertain question publication retries the identical key and redacted payload.')

    def test_stop_before_delivery_never_sends_answer(self):
        self.bridge(True)
        self.chat.deliver(self.runner, 7, stopped=lambda: True)
        self.runner.answer_question.assert_not_called()
        print('Verified: stop observed before delivery cannot resume the waiting worker.')

    def test_explicit_stop_works_while_waiting_and_is_never_replayed(self):
        self.bridge(True)
        self.message['body'] = '/stop'
        self.chat.deliver(self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.runner.interrupt.assert_called_once()
        self.runner.answer_question.assert_not_called()
        self.runner.steer.assert_not_called()
        self.assertIn('Cancellation requested', self.posts[-1]['body'])
        print('Verified: exact authorized stop cancels instead of answering, with a non-completion receipt and no replay.')

    def test_revoked_stop_does_not_interrupt(self):
        self.bridge(True)
        self.message.update(body='/stop', givesWork=False)
        self.chat.deliver(self.runner, 7)
        self.runner.interrupt.assert_not_called()
        print('Verified: revoked senders cannot stop the worker through chat.')

    def test_wrong_run_cannot_consume_queued_reply(self):
        self.bridge()
        self.runner.attempt = 'new-attempt'
        self.chat.deliver(self.runner, 7)
        self.runner.steer.assert_not_called()
        print('Verified: replies to a previous run never steer its successor.')


class RunnerChatTests(unittest.TestCase):
    def runner(self):
        r = object.__new__(CodexRunner)
        r.cfg = dict(board_chat=True, turn_timeout_seconds=10)
        r.thread, r.turn, r.started = 'thread', 'turn', 10
        r.pending_question = None
        r.wait_started = None
        r.live = {}
        r.send = Mock()
        r.publish_live = Mock()
        r.apply_model_events = Mock()
        r.events = []
        r.incoming = queue.Queue()
        return r

    def test_question_wait_uses_no_model_requests_and_preserves_active_time(self):
        r = self.runner()
        with patch('time.monotonic', return_value=15):
            r.handle(dict(id=4, method='item/tool/call', params=dict(tool='ask_agentboard',
                threadId='thread', turnId='turn', callId='call', arguments={'question': 'Format?'})))
        with patch('time.monotonic', return_value=3615):
            self.assertEqual(r.status(), 'awaiting-input')
            r.send.assert_not_called()
            r.answer_question('CSV', 'call')
        self.assertEqual(r.started, 3610)
        self.assertIsNone(r.pending_question)
        self.assertTrue(r.send.call_args.args[0]['result']['success'])
        print('Verified: an hour waiting performs no model request and resumes the same tool with remaining active time.')

    def test_tool_approval_and_stale_questions_are_not_board_answers(self):
        for method, turn in [('item/commandExecution/requestApproval', 'turn'), ('item/tool/call', 'old')]:
            r = self.runner()
            with self.assertRaises(RuntimeError):
                r.handle(dict(id=4, method=method, params=dict(tool='ask_agentboard', threadId='thread',
                    turnId=turn, callId='call', arguments={'question': 'May I?'})))
            self.assertIn('error', r.send.call_args.args[0])
            self.assertIsNone(r.pending_question)
        print('Verified: tool approvals and stale turn questions cannot enter the board clarification path.')

    def test_steering_requires_matching_active_turn_acknowledgement(self):
        r = self.runner()
        r.request = Mock(return_value={'turnId': 'turn'})
        r.steer('Focus tests', 'command')
        self.assertEqual(r.request.call_args.args[1]['expectedTurnId'], 'turn')
        r.request.return_value = {'turnId': 'wrong'}
        with self.assertRaises(RuntimeError): r.steer('Focus tests', 'command')
        print('Verified: steering targets the active turn and rejects a mismatching acknowledgement.')

    def test_stop_acknowledgement_requires_completion_or_reports_uncertainty(self):
        r = self.runner()
        r.request = Mock(return_value={})
        r.save_result = Mock()
        with patch('time.monotonic', return_value=20):
            r.interrupt()
            self.assertEqual(r.status(), 'running')
        r.request.assert_called_once_with('turn/interrupt', {'threadId': 'thread', 'turnId': 'turn'}, timeout=5)
        self.assertEqual(r.live['status'], 'cancellation-requested')
        with patch('time.monotonic', return_value=31):
            self.assertEqual(r.status(), 'cancellation-unconfirmed')
        r.save_result.assert_called_once_with('needs-attention')
        r.record_model = Mock()
        r.events = [{'method': 'turn/completed', 'params': {'threadId': 'thread',
            'turn': {'id': 'turn', 'status': 'interrupted'}}}]
        self.assertEqual(r.status(), 'cancelled')
        print('Verified: stop acknowledgement alone never claims completion; missing confirmation becomes needs-attention.')
