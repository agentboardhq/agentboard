import copy
import json
import unittest
from unittest.mock import Mock
import test_assignments
import test_task_policy
from board_conversation import BoardConversation
import test_worker
from board_listener import load_config, ListenerError


class ConversationConfigTests(unittest.TestCase):
    setUp = test_worker.WorkerTests.setUp
    tearDown = test_worker.WorkerTests.tearDown

    def test_saved_transport_configuration_loads_without_relaxing_unknown_field_validation(self):
        path = self.root / 'config.json'
        for transport in ('channel', 'conversation'):
            cfg = copy.deepcopy(self.cfg)
            cfg.update(board_chat=True, board_chat_transport=transport)
            path.write_text(json.dumps(cfg))
            self.assertEqual(load_config(path)['board_chat_transport'], transport)
        for extra in ({'board_chat_transport': 'invalid'}, {'board_chat': False}, {'unknown_permission': True}):
            invalid = {**cfg, **extra}
            path.write_text(json.dumps(invalid))
            with self.assertRaises(ListenerError): load_config(path)
        print('Verified: saved conversation configuration loads; invalid transports, disabled chat and unknown policy fields remain rejected.')


class SavedQuestionTests(unittest.TestCase):
    setUp = test_task_policy.TaskPolicyTests.setUp
    tearDown = test_task_policy.TaskPolicyTests.tearDown
    add = test_task_policy.TaskPolicyTests.add
    post = test_task_policy.TaskPolicyTests.post

    def collision(self, conversation_first, deliver_conversation=True):
        for task, conversation in ((7, conversation_first), (8, not conversation_first)):
            self.cfg.update(board_chat=True, board_chat_transport='conversation' if conversation else 'channel')
            self.add(task)
            self.tasks.wait(task, 'waiting', 'Choose format')
            self.tasks.publish(self.board)
        self.cfg['board_chat_transport'] = 'conversation'
        with self.store.db:
            self.store.db.execute('UPDATE task_questions SET message=101')
            self.store.db.execute('UPDATE task_work SET used=2')
        questions = self.store.db.execute('SELECT * FROM task_questions ORDER BY task').fetchall()
        conv = next(q for q in questions if 'requestId' in json.loads(q['payload']))
        legacy = next(q for q in questions if 'requestId' not in json.loads(q['payload']))
        command = dict(id=400, principal='operator', givesWork=True, entry=dict(kind='command', action='answer', replyTo=101,
            taskId=conv['task'], runId=json.loads(conv['payload'])['runId'], body='Conversation answer'))
        reply = dict(id=300, replyTo=101, principal='operator', givesWork=True, recipient='worker', channel='test',
            kind='message', format='text', body=f"/resume #{legacy['task']} Legacy answer")
        self.board.fresh = lambda identity: copy.deepcopy(reply)
        self.board.get = lambda path: dict(items=[copy.deepcopy(command)] if deliver_conversation and int(path.split('after=')[1].split('&')[0]) < 400 else [])
        self.tasks.decisions(self.board, {'items': [reply]}, lambda: False)
        self.assertEqual(self.tasks.row(conv['task'])['answer'], 'Conversation answer' if deliver_conversation else None)
        self.assertEqual(self.tasks.row(legacy['task'])['answer'], 'Legacy answer')
        self.assertEqual(self.tasks.row(conv['task'])['state'], 'ready' if deliver_conversation else 'waiting')
        self.assertEqual(self.tasks.row(legacy['task'])['state'], 'ready')
        self.assertTrue(all(self.tasks.row(task)['used'] == 2 for task in (7, 8)))
        print('Verified: equal channel/conversation question IDs resolve within their own transport without losing answers or spent turns.')

    def test_channel_question_id_cannot_shadow_conversation_question(self):
        self.collision(False)

    def test_conversation_question_id_cannot_shadow_channel_question(self):
        self.collision(True, False)

    def prepare(self):
        self.cfg.update(board_chat=True, board_chat_transport='conversation')
        self.add()
        self.tasks.wait(7, 'waiting', 'Which format?')
        self.tasks.publish(self.board)
        self.question = self.store.db.execute('SELECT * FROM task_questions').fetchone()
        saved = json.loads(self.question['payload'])
        self.command = dict(id=300, principal='operator', givesWork=True, entry=dict(kind='command', action='answer',
            replyTo=self.question['message'], taskId=7, runId=saved['runId'], body='CSV'))
        def get(path):
            if 'worker-conversation?' in path:
                after = int(path.split('after=')[1].split('&')[0])
                return dict(items=[copy.deepcopy(self.command)] if after < 300 else [])
            raise AssertionError(path)
        self.board.get = get

    def test_saved_answer_resumes_exact_task_once_and_keeps_spent_budget(self):
        self.prepare()
        with self.store.db: self.store.db.execute('UPDATE task_work SET used=3 WHERE task=7')
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        row = self.tasks.row(7)
        self.assertEqual((row['state'], row['answer'], row['used'], row['allowance']), ('ready', 'CSV', 3, 10))
        self.assertEqual(len(self.posts), 2)
        self.assertEqual(self.posts[-1]['receiptState'], 'answer-sent')
        self.assertTrue(all('channel' not in post for post in self.posts))
        print('Verified: saved conversation answer resumes only its task once without resetting spent turns or channel posts.')

    def test_revoked_or_wrong_generation_answer_cannot_resume(self):
        for change in ('permission', 'run', 'task', 'principal'):
            with self.subTest(change=change):
                self.prepare()
                if change == 'permission': self.command['givesWork'] = False
                elif change == 'principal': self.command['principal'] = 'agent:coordinator'
                else: self.command['entry'][{'run': 'runId', 'task': 'taskId'}[change]] = 'wrong'
                self.tasks.decisions(self.board, {'items': []}, lambda: False)
                self.assertEqual(self.tasks.row(7)['state'], 'waiting')
                self.assertEqual(self.posts[-1]['receiptState'], 'refused')
                with self.store.db:
                    self.store.db.execute('DELETE FROM task_conversation_decisions')
                    self.store.db.execute('DELETE FROM task_questions')
                    self.store.set('task-conversation-cursor', '0')
                    self.store.db.execute("DELETE FROM settings WHERE key LIKE 'worker-conversation-post:%'")
        print('Verified: revoked consent, wrong run/task and unauthorized decision makers cannot resume a saved question.')

    def test_lost_receipt_retry_does_not_repeat_decision_or_reset_budget(self):
        self.prepare()
        from board_listener import BoardUnavailable
        self.board.request = Mock(side_effect=BoardUnavailable(0, None))
        with self.assertRaises(BoardUnavailable): self.tasks.decisions(self.board, {'items': []}, lambda: False)
        frozen = copy.deepcopy(self.board.request.call_args.args[1])
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        with self.store.db: self.store.db.execute("UPDATE task_work SET state='running',used=4 WHERE task=7")
        self.board.request = self.post
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.assertEqual(self.posts[-1], frozen)
        self.assertEqual((self.tasks.row(7)['state'], self.tasks.row(7)['used']), ('running', 4))
        print('Verified: uncertain receipt retry preserves its exact payload without reapplying a scheduler decision.')

    def test_answer_cannot_approve_host_permission_or_extend_exhausted_allowance(self):
        self.prepare()
        with self.store.db: self.store.db.execute("UPDATE task_work SET state='permission' WHERE task=7")
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.assertEqual(self.tasks.row(7)['state'], 'permission')
        self.assertEqual(self.tasks.row(7)['allowance'], 10)
        self.assertEqual(self.posts[-1]['receiptState'], 'refused')
        print('Verified: a chat answer never approves host permission or increases a task allowance.')


class ReviewDecisionTests(unittest.TestCase):
    setUp = test_task_policy.TaskPolicyTests.setUp
    tearDown = test_task_policy.TaskPolicyTests.tearDown
    add = test_task_policy.TaskPolicyTests.add
    post = test_task_policy.TaskPolicyTests.post

    def prepare(self):
        self.cfg.update(board_chat=True, board_chat_transport='conversation')
        self.add()
        self.run = self.tasks.reserve(7)
        self.tasks.finish(7, self.run, '{"outcome":"complete"}')
        self.result = dict(id=200, principal='agent:worker', entry=dict(kind='result', resultState='review', taskId=7, runId=self.run))
        self.command = dict(id=300, principal='operator', givesWork=True, entry=dict(kind='command', action='accept-review', replyTo=200, taskId=7, runId=self.run, body='Reviewed changes and integrated them.'))
        self.board_state = 'done'
        def get(path):
            if path == '/tasks/7': return dict(id=7, state=self.board_state)
            after = int(path.split('after=')[1].split('&')[0])
            if after == 199: return dict(items=[copy.deepcopy(self.result)])
            return dict(items=[copy.deepcopy(self.command)] if after < 300 else [])
        self.board.get = get

    def test_review_acceptance_clears_only_exact_review_and_preserves_spent_turns(self):
        self.prepare()
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.assertEqual((self.tasks.row(7)['state'], self.tasks.row(7)['used']), ('accepted', 1))
        self.assertEqual(self.posts[-1]['receiptState'], 'review-accepted')
        self.assertEqual(len(self.posts), 1)
        print('Verified: exact reviewer acceptance clears the local barrier once without resetting spent turns.')

    def test_review_acceptance_refuses_unfinished_board_task(self):
        self.prepare(); self.board_state = 'claimed'
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        self.assertEqual(self.posts[-1]['receiptState'], 'refused')
        print('Verified: conversation acceptance cannot complete an unfinished board task.')

    def test_review_acceptance_requires_current_permission_and_exact_result(self):
        self.prepare(); self.command['givesWork'] = False
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        self.assertEqual(self.posts[-1]['receiptState'], 'refused')
        print('Verified: revoked board consent cannot clear a local review barrier.')

    def test_review_acceptance_lost_receipt_retries_without_repeating_transition(self):
        self.prepare()
        from board_listener import BoardUnavailable
        self.board.request = Mock(side_effect=BoardUnavailable(0, None))
        with self.assertRaises(BoardUnavailable): self.tasks.decisions(self.board, {'items': []}, lambda: False)
        frozen = copy.deepcopy(self.board.request.call_args.args[1])
        self.assertEqual(self.tasks.row(7)['state'], 'accepted')
        self.board.request = self.post
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        self.assertEqual(self.posts[-1], frozen)
        self.assertEqual(self.posts[-1]['receiptState'], 'review-accepted')
        print('Verified: lost acceptance receipt retries the same successful decision instead of refusing or replaying it.')

    def test_wrong_reviewer_or_result_and_quarantine_cannot_be_accepted(self):
        self.prepare()
        original_result = copy.deepcopy(self.result)
        original_command = copy.deepcopy(self.command)
        self.command['givesWork'] = False
        self.tasks.decisions(self.board, {'items': []}, lambda: False)
        for change in ('reviewer', 'author', 'run', 'state', 'quarantine'):
            with self.subTest(change=change):
                self.command = copy.deepcopy(original_command); self.result = copy.deepcopy(original_result)
                with self.store.db:
                    self.store.db.execute('DELETE FROM task_conversation_decisions')
                    self.store.db.execute("DELETE FROM settings WHERE key LIKE 'worker-conversation-post:%'")
                    self.store.set('task-conversation-cursor', '0')
                    self.store.db.execute("UPDATE task_work SET state='review' WHERE task=7")
                if change == 'reviewer': self.command['principal'] = 'agent:coordinator'
                elif change == 'author': self.result['principal'] = 'operator'
                elif change == 'run': self.result['entry']['runId'] = 'old-run'
                elif change == 'state': self.result['entry']['resultState'] = 'cancelled'
                else:
                    with self.store.db: self.store.db.execute("UPDATE task_work SET state='quarantined' WHERE task=7")
                self.tasks.decisions(self.board, {'items': []}, lambda: False)
                self.assertNotEqual(self.tasks.row(7)['state'], 'accepted')
                self.assertEqual(self.tasks.row(7)['used'], 1)
                self.assertEqual(self.posts[-1]['receiptState'], 'refused')
        print('Verified: other reviewers, forged/stale results and quarantine cannot be accepted through conversation.')


class ConversationTests(unittest.TestCase):
    setUp = test_assignments.AssignmentTests.setUp
    tearDown = test_assignments.AssignmentTests.tearDown
    get = test_assignments.AssignmentTests.get

    def test_listener_uses_conversation_transport_for_one_active_turn(self):
        from board_listener import run
        self.cfg.update(board_chat=True, board_chat_transport='conversation')
        self.entries, self.posts = [], []
        answers, starts, polls = [], [], [0]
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
        def post(path, payload):
            self.assertTrue(path.endswith('/worker-conversation'))
            self.posts.append(payload)
            identity = 100 + len(self.posts)
            if payload['kind'] == 'question':
                self.entries.append(dict(id=200, principal='agent:coordinator', givesWork=True,
                    entry=dict(kind='command', action='answer', body='CSV', replyTo=identity,
                               taskId=7, runId=payload['runId'])))
            return {'id': identity}
        def get(path):
            if '/worker-conversation?' not in path: return test_assignments.AssignmentTests.get(test, path)
            after = int(path.split('after=')[1].split('&')[0])
            return {'items': copy.deepcopy([i for i in self.entries if i['id'] > after])}
        def poll(cursor, seconds):
            polls[0] += 1
            if polls[0] == 1: test_assignments.AssignmentTests.assign(test)
            return {'items': [], 'nextCursor': cursor}
        self.board.request, self.board.get, self.board.poll = post, get, poll
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner(),
            stop=lambda: polls[0] >= 6)
        self.assertEqual(len(starts), 1)
        self.assertEqual(answers, [('CSV', 'call')])
        self.assertEqual(self.store.attempts(), 1)
        self.assertEqual(self.store.summary()['counts'], {'completed': 1})
        self.assertEqual(self.posts[-1]['receiptState'], 'answer-sent')
        print('Verified: listener answers via dedicated conversation and completes the same attempt without channel traffic.')

    def test_listener_conversation_stop_cancels_same_attempt_without_another_turn(self):
        from board_listener import run
        self.cfg.update(board_chat=True, board_chat_transport='conversation')
        entries, posts, starts, interrupts = [], [], [], []
        polls = [0]
        test = self
        class Runner:
            attempt = None
            pending_question = None
            def start(self, message, attempt, saved):
                self.attempt = attempt
                starts.append(attempt)
                return 'thread', 'turn'
            def status(self):
                return 'cancelled' if interrupts else 'running'
            def interrupt(self):
                interrupts.append(self.attempt)
            def close(self): pass
        def post(path, payload):
            self.assertTrue(path.endswith('/worker-conversation'))
            posts.append(copy.deepcopy(payload))
            identity = 100 + len(posts)
            if payload['kind'] == 'run':
                entries.append(dict(id=200, principal='agent:coordinator', givesWork=True,
                    entry=dict(kind='command', action='stop', body='', replyTo=identity,
                               taskId=7, runId=payload['runId'])))
            return {'id': identity}
        def get(path):
            if '/worker-conversation?' not in path:
                return test_assignments.AssignmentTests.get(test, path)
            after = int(path.split('after=')[1].split('&')[0])
            return {'items': copy.deepcopy([i for i in entries if i['id'] > after])}
        def poll(cursor, seconds):
            polls[0] += 1
            if polls[0] == 1: test_assignments.AssignmentTests.assign(test)
            return {'items': [], 'nextCursor': cursor}
        self.board.request, self.board.get, self.board.poll = post, get, poll
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner(),
            stop=lambda: polls[0] >= 6)
        self.assertEqual(len(starts), 1)
        self.assertEqual(interrupts, starts)
        self.assertEqual(self.store.attempts(), 1)
        self.assertEqual(self.store.summary()['counts'], {'cancelled': 1})
        self.assertEqual(posts[-1]['receiptState'], 'stop-requested')
        self.assertTrue(all('channel' not in post for post in posts))
        print('Verified: conversation stop cancels the same listener attempt with one interrupt and no extra turn or channel chat.')

    def test_transport_factory_never_falls_back_after_conversation_failure(self):
        from board_chat import create_chat, BoardChat
        self.assertIsInstance(create_chat(self.store, self.board), BoardChat)
        self.cfg['board_chat_transport'] = 'conversation'
        chat = create_chat(self.store, self.board)
        self.assertIsInstance(chat, BoardConversation)
        self.board.request = Mock(side_effect=RuntimeError('unavailable'))
        with self.assertRaises(RuntimeError): chat.post('one', 'hello')
        self.assertTrue(self.board.request.call_args.args[0].endswith('/worker-conversation'))
        self.cfg['board_chat_transport'] = 'invalid'
        with self.assertRaises(ValueError): create_chat(self.store, self.board)
        print('Verified: conversation failure cannot silently revert to noisy project-channel chat.')

    def bridge(self, question=False):
        self.entries, self.posts = [], []
        self.runner = Mock(attempt='b8221598-f4de-4324-8da0-589e541a1111',
                           pending_question={'call': 'call', 'question': 'Which format?'} if question else None)
        def post(path, payload):
            self.assertTrue(path.endswith('/worker-conversation'))
            self.posts.append(copy.deepcopy(payload))
            identity = 100 + len(self.posts)
            return {'id': identity}
        def get(path):
            if path.startswith('/tasks/'): return copy.deepcopy(self.task)
            after = int(path.split('after=')[1].split('&')[0])
            limit = int(path.split('limit=')[1])
            return {'items': copy.deepcopy([i for i in self.entries if i['id'] > after][:limit])}
        self.board.request, self.board.get = post, get
        self.chat = BoardConversation(self.store, self.board)
        self.target = max(self.chat.anchors(self.runner, 7))
        self.command = dict(id=200, principal='agent:coordinator', givesWork=True,
            entry=dict(kind='command', action='answer' if question else 'steer',
                body='Use CSV.', replyTo=self.target, runId=self.runner.attempt, taskId=7))
        self.entries = [self.command]

    def test_exact_conversation_answer_is_sent_once_without_channel_posts(self):
        self.bridge(True)
        self.chat.capture({'items': [{'id': 99999}]}, self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.runner.answer_question.assert_called_once_with('Use CSV.', 'call')
        self.assertEqual(self.posts[-1]['receiptState'], 'answer-sent')
        self.assertEqual(self.posts[-1]['replyTo'], 200)
        self.assertTrue(all('channel' not in p for p in self.posts))
        print('Verified: exact conversation answer delivers once; channel pages cannot supply its commands.')

    def test_fresh_revocation_and_reassignment_refuse_queued_commands(self):
        for change in ('board', 'host', 'task', 'run'):
            with self.subTest(change=change):
                self.bridge()
                self.store.db.execute('DELETE FROM worker_conversation_commands')
                self.store.set('worker-conversation-cursor', '0')
                self.chat.capture({}, self.runner, 7)
                if change == 'board': self.command['givesWork'] = False
                if change == 'host': self.command['principal'] = 'agent:stranger'
                if change == 'task': self.task['assignee'] = 'someone-else'
                if change == 'run': self.command['entry']['runId'] = 'different'
                self.chat.deliver(self.runner, 7)
                self.runner.steer.assert_not_called()
                self.assertEqual(self.posts[-1]['receiptState'], 'refused')
                self.task['assignee'] = 'worker'
                # Each subcase needs its own outbound receipt, as real attempts do.
                self.store.db.execute("DELETE FROM settings WHERE key LIKE 'worker-conversation-post:%'")
        print('Verified: capture grants no authority; fresh gates and exact run ownership control dispatch.')

    def test_lost_harness_ack_is_never_replayed_after_reopening_bridge(self):
        self.bridge()
        self.chat.capture({}, self.runner, 7)
        self.runner.steer.side_effect = RuntimeError('lost acknowledgement')
        with self.assertRaises(RuntimeError): self.chat.deliver(self.runner, 7)
        reopened = BoardConversation(self.store, self.board)
        with self.assertRaises(RuntimeError): reopened.deliver(self.runner, 7)
        self.runner.steer.assert_called_once()
        self.assertEqual(self.posts[-1]['receiptState'], 'uncertain')
        print('Verified: uncertain harness delivery survives restart without a second call.')

    def test_lost_post_response_reuses_frozen_payload_and_id(self):
        self.bridge()
        attempts = []
        def failing(path, payload):
            attempts.append(copy.deepcopy(payload))
            if len(attempts) == 1: raise RuntimeError('lost response')
            return {'id': 500}
        self.board.request = failing
        with self.assertRaises(RuntimeError): self.chat.post('retry', 'Bearer secret-value')
        self.assertEqual(self.chat.post('retry', 'changed body'), 500)
        self.assertEqual(attempts[0], attempts[1])
        self.assertNotIn('secret-value', attempts[0]['body'])
        print('Verified: uncertain posts retain one idempotency key and redacted immutable payload.')

    def test_stop_prevents_later_commands_and_does_not_claim_cancelled(self):
        self.bridge()
        self.command['entry'].update(action='stop', body='')
        later = copy.deepcopy(self.command)
        later['id'] = 201
        later['entry'].update(action='steer', body='Continue')
        self.entries.append(later)
        self.chat.capture({}, self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.runner.interrupt.assert_called_once()
        self.runner.steer.assert_not_called()
        self.assertEqual(self.posts[-1]['receiptState'], 'stop-requested')
        print('Verified: stop is idempotent, prevents subsequent guidance and only reports requested.')

    def test_capture_rolls_back_bad_cursor_and_ignores_unrelated_chat(self):
        self.bridge()
        self.entries.append(copy.deepcopy(self.command))
        with self.assertRaises(RuntimeError): self.chat.capture({}, self.runner, 7)
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM worker_conversation_commands').fetchone()[0], 0)
        self.assertIsNone(self.store.get('worker-conversation-cursor'))
        self.entries = [dict(self.command, entry=dict(self.command['entry'], kind='message'))]
        self.chat.capture({}, self.runner, 7)
        self.chat.deliver(self.runner, 7)
        self.runner.steer.assert_not_called()
        print('Verified: malformed pages cannot skip work; ordinary conversation never dispatches commands.')
