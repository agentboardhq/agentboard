"""Task policy guarantees using isolated SQLite journals and fake board/harnesses."""
import copy
import json
import time
from datetime import datetime, timezone
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

from board_listener import Store, ListenerError, BoardUnavailable, load_config, run, refresh_terminal_usage
from task_policy import Tasks, scoped, discover
import test_worker


class TaskPolicyTests(unittest.TestCase):
    def setUp(self):
        from task_usage import TaskUsage
        self.probe = Mock(return_value={})
        probe_patch = patch.dict(TaskUsage.begin.__globals__, probe=self.probe)
        probe_patch.start()
        self.addCleanup(probe_patch.stop)
        quota_patch = patch('board_listener.refresh_terminal_usage')
        self.quota = quota_patch.start()
        self.addCleanup(quota_patch.stop)
        self.fixture = test_worker.WorkerTests()
        self.fixture.setUp()
        self.cfg = self.fixture.cfg
        self.cfg.update(listen_assignments=True, task_policy=dict(paths=['src/'], decision_principal='operator'))
        self.cfg['senders'].append('operator')
        self.cfg['runner'].update(task_ids=[], max_turns=20)
        self.store = Store(self.cfg)
        self.tasks = Tasks(self.store)
        self.tasks.intake([])
        self.messages = {}
        self.posts, self.actions = [], []
        self.board = Mock(cfg=self.cfg)
        self.board.assignment = lambda task: copy.deepcopy(self.messages[task])
        self.board.request = self.post
        self.board.task_action = lambda task, action: self.actions.append((task, action))
        self.board.get = lambda path: dict(items=[m['authorized_task'] for m in self.messages.values()], hasMore=False)
        self.board.verify = lambda: None

    def tearDown(self):
        self.store.db.close()
        self.fixture.tearDown()

    def post(self, path, payload):
        self.posts.append(copy.deepcopy(payload))
        return {'id': len(self.posts) + 100}

    def enable_reports(self):
        # Select a new test binding rather than altering a running worker's policy.
        self.store.db.close()
        self.cfg['report_results'] = True
        self.cfg['state_file'] = str(self.fixture.root / 'report-inbox.sqlite3')
        self.store = Store(self.cfg)
        self.tasks = Tasks(self.store)
        self.tasks.intake([])

    def add(self, task=7, path=None):
        message = dict(id=-task, assignment_task_id=task, assignment_epoch=task,
            assignment_live=True, principal='agent:coordinator', givesWork=True,
            recipient='worker', channel='test', body=f'Execute #{task}.',
            authorized_task=dict(id=task, state='claimed', assignee='worker', channel='test', pathPrefixes=[path or f'src/{task}/']))
        self.messages[task] = message
        self.tasks.intake([message])
        return message

    def test_reviewed_interrupted_plan_never_reserves_edit_paths(self):
        self.add(7, 'src/shared/')
        self.add(8, 'src/shared/')
        with self.store.db:
            self.store.db.execute("UPDATE task_work SET phase='plan' WHERE task=7")
        attempt = self.tasks.reserve(7)
        self.tasks.end(7, attempt, 'uncertain', 'quarantined')
        self.tasks.review_quarantine(7, 'Reviewed interrupted read-only plan.')
        with self.store.db:
            self.store.db.execute("UPDATE task_work SET state='blocked',phase='execute' WHERE task=7")
        self.restart()
        self.assertEqual(self.tasks.next()['task'], 8)
        with self.store.db:
            self.store.db.execute("UPDATE task_attempts SET phase='execute' WHERE attempt=?", (attempt,))
        self.assertIsNone(self.tasks.next())
        print('Verified: persisted read-only attempt phase survives later scope planning; unknown execution remains an overlap barrier.')

    def test_revision_preserves_budget_and_requires_same_scope_and_sender(self):
        self.add(7)
        attempt = self.tasks.reserve(7)
        self.tasks.finish(7, attempt, '{"outcome":"complete"}')
        self.messages[7]['authorized_task']['pathPrefixes'] = ['src/other/']
        with self.assertRaises(ListenerError): self.tasks.request_revision(self.board, 7, 'Correct output')
        self.messages[7]['authorized_task']['pathPrefixes'] = ['src/7/']
        self.messages[7]['givesWork'] = False
        with self.assertRaises(ListenerError): self.tasks.request_revision(self.board, 7, 'Correct output')
        self.messages[7]['givesWork'] = True
        self.messages[7]['assignment_epoch'] = 8
        self.tasks.request_revision(self.board, 7, 'Correct output')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertEqual(self.tasks.row(7)['epoch'], 8)
        with self.assertRaises(ListenerError): self.tasks.request_revision(self.board, 7, 'Duplicate')
        print('Verified: revision preserves spent turns, validates fresh scope/authority and cannot replay.')

    def test_revision_feedback_survives_restart_and_reaches_runner(self):
        self.add(7)
        attempt = self.tasks.reserve(7)
        self.tasks.finish(7, attempt, '{"outcome":"complete"}')
        with self.store.db:
            self.store.db.execute("UPDATE task_work SET answer='obsolete clarification' WHERE task=7")
        self.tasks.request_revision(self.board, 7, 'Reply to the current structured question.')
        self.restart()
        with self.store.db:
            self.store.db.execute("UPDATE task_work SET answer='Later clarification' WHERE task=7")
        seen, polls = [], [0]
        class Runner:
            permission_requested = False
            def start(inner, message, attempt, saved):
                seen.append(copy.deepcopy(message))
                return 'thread', attempt
            def status(inner):
                inner.answer = '{"outcome":"complete"}'
                return 'completed'
            def close(inner): pass
        def poll(cursor, seconds):
            polls[0] += 1
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        run(self.cfg, self.store, self.board, 60, execute=True,
            runner_factory=lambda cfg: Runner(), stop=lambda: polls[0] >= 4)
        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0]['task_decision'], 'Later clarification')
        self.assertEqual(seen[0]['task_revision'], 'Reply to the current structured question.')
        self.assertEqual(self.tasks.row(7)['used'], 2)
        self.assertEqual(self.tasks.row(7)['allowance'], 10)
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        print('Verified: revision feedback survives restart, replaces stale clarification and reaches one counted runner dispatch.')

    def test_reviewed_scope_narrowing_preserves_counters_and_rejects_expansion(self):
        self.add(7, 'src/')
        attempt = self.tasks.reserve(7)
        self.tasks.end(7, attempt, 'uncertain', 'quarantined')
        with self.assertRaises(ListenerError): self.tasks.narrow_reviewed_scope(self.board, 7, ['src/report.md'])
        self.tasks.review_quarantine(7, 'Reviewed saved effects.')
        self.messages[7]['authorized_task']['version'] = 1
        def update(path, payload, method):
            self.messages[7]['authorized_task']['pathPrefixes'] = payload['pathPrefixes']
        self.board.request = update
        with self.assertRaises(ListenerError): self.tasks.narrow_reviewed_scope(self.board, 7, ['other/'])
        self.tasks.narrow_reviewed_scope(self.board, 7, ['src/report.md'])
        self.tasks.resume_reviewed(self.board, 7)
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(7)['allowance'], 10)
        print('Verified: only reviewed inactive scope can narrow, with fresh ownership and spent counters retained.')

    def test_stopped_work_requires_explicit_review_before_resume(self):
        self.add()
        attempt = self.tasks.reserve(7)
        self.tasks.finish(7, attempt, '{"outcome":"stop"}')
        with self.assertRaises(ListenerError):
            self.tasks.resume_reviewed(self.board, 7)
        self.tasks.review_quarantine(7, 'Confirmed no effects; coordinator requested continuation after resolving blocker.')
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        self.tasks.resume_reviewed(self.board, 7)
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        print('Verified: stopped tasks never auto-resume; explicit local review and fresh authority preserve spent turns.')

    def test_dispatch_clears_old_blocking_notice(self):
        self.add()
        self.tasks.notice(7, 'blocked: waiting for integrated review')
        self.tasks.reserve(7)
        self.assertIsNone(self.store.db.execute('SELECT reason FROM task_intake_status WHERE task=7').fetchone())
        print('Verified: running task status never retains a superseded blocking notice.')

    def test_review_acceptance_requires_done_and_preserves_history(self):
        self.add(7, 'src/shared/')
        self.add(8, 'src/shared/')
        attempt = self.tasks.reserve(7)
        self.tasks.finish(7, attempt, '{"outcome":"complete"}')
        self.assertIsNone(self.tasks.next())
        self.board.get = lambda path: dict(id=7, state='claimed')
        with self.assertRaises(ListenerError):
            self.tasks.accept_review(self.board, 7, 'Integrated and tested')
        self.board.get = lambda path: dict(id=7, state='done')
        self.tasks.accept_review(self.board, 7, 'Integrated and tested')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.next()['task'], 8)
        self.restart()
        self.assertEqual(self.tasks.row(7)['state'], 'accepted')
        self.tasks.intake([self.messages[7]])
        self.assertEqual(self.tasks.row(7)['state'], 'accepted')
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_attempts WHERE task=7').fetchone()[0], 1)
        print('Verified: explicit review acceptance requires board completion, preserves attempts and clears only the integrated overlap barrier.')

    def restart(self):
        self.store.db.close()
        self.store = Store(self.cfg)
        self.tasks = Tasks(self.store)

    def reply(self, body, principal='operator', gives=True, message_id=200, target=101):
        message = dict(id=message_id, replyTo=target, principal=principal, givesWork=gives,
                       recipient='worker', channel='test', kind='answer', format='text', body=body)
        self.board.fresh = lambda _: message
        self.tasks.decisions(self.board, {'items': [message]}, lambda: False)

    def test_resume_delegate_cannot_extend_stop_or_approve_permission(self):
        self.cfg['task_policy']['resume_principals'] = ['agent:coordinator']
        self.add(7)
        self.tasks.wait(7, 'waiting', 'Need review')
        self.tasks.publish(self.board)
        self.reply('/stop #7', principal='agent:coordinator')
        self.assertEqual(self.tasks.row(7)['state'], 'waiting')
        self.reply('/resume #7 checked', principal='agent:coordinator', gives=False)
        self.assertEqual(self.tasks.row(7)['state'], 'waiting')
        self.reply('/resume #7 checked', principal='agent:coordinator')
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.tasks.wait(7, 'permission', 'Host approval')
        self.tasks.publish(self.board)
        self.reply('/resume #7 approved', principal='agent:coordinator', target=102, message_id=201)
        self.assertEqual(self.tasks.row(7)['state'], 'permission')
        self.tasks.wait(7, 'exhausted', 'Budget')
        self.tasks.publish(self.board)
        self.reply('/extend #7 10', principal='agent:coordinator', target=103, message_id=202)
        self.assertEqual(self.tasks.row(7)['allowance'], 10)
        self.assertEqual(self.tasks.row(7)['state'], 'exhausted')
        print('Verified: delegated resume requires fresh board permission and cannot extend, stop or approve tools.')

    def test_ten_turns_are_per_task_persisted_and_extension_is_scoped_idempotent(self):
        self.add(7)
        self.add(8)
        for _ in range(10):
            attempt = self.tasks.reserve(7)
            self.tasks.finish(7, attempt, '{"outcome":"continue"}')
        self.assertEqual(self.tasks.row(7)['state'], 'exhausted')
        self.assertEqual(self.tasks.next()['task'], 8)
        self.restart()
        self.assertEqual(self.tasks.row(7)['used'], 10)
        with self.assertRaises(ListenerError): self.tasks.reserve(7)
        self.tasks.publish(self.board)
        for body, principal, gives in [('/extend #7 10', 'agent:coordinator', True),
                                       ('/extend #7 10', 'operator', False),
                                       ('/extend #8 10', 'operator', True),
                                       ('/extend #7 11', 'operator', True)]:
            self.reply(body, principal, gives)
            self.assertEqual(self.tasks.row(7)['allowance'], 10)
        self.reply('/extend #7 2')
        self.reply('/extend #7 2')
        self.restart()
        self.assertEqual(self.tasks.row(7)['allowance'], 12)
        self.assertEqual(self.tasks.row(7)['used'], 10)
        self.assertEqual(self.tasks.row(8)['used'], 0)
        print('Verified: ten persisted turns belong to each task; only exact scoped owner decisions extend once.')

    def test_usage_retry_and_restart_preserve_one_count_per_dispatch_and_immutable_reports(self):
        self.enable_reports(); self.add()
        for n in range(2):
            attempt = self.tasks.reserve(7)
            self.tasks.usage.begin(7)
            self.tasks.usage.finish(7, attempt, {'inputTokens': 10, 'outputTokens': 3})
            self.tasks.usage.finish(7, attempt, {'inputTokens': 999})
            self.tasks.finish(7, attempt, json.dumps({'outcome': 'continue' if n == 0 else 'complete'}))
        payload = json.loads(self.store.db.execute('SELECT payload FROM reports ORDER BY id LIMIT 1').fetchone()[0])
        usage = payload['meta']['workerTaskUsage']
        self.assertEqual(usage['totalTokens'], {'inputTokens': 20, 'outputTokens': 6})
        self.assertEqual(usage['attemptTokens'], {'inputTokens': 10, 'outputTokens': 3})
        self.assertEqual(usage['turns'], 2)
        self.assertEqual(usage['allowance']['status'], 'unavailable')
        self.restart()
        self.tasks.end(7, attempt, 'finished', 'review')
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM reports').fetchone()[0], 2)
        self.assertEqual(self.tasks.usage.summary(7, attempt)['totalTokens'], usage['totalTokens'])
        print('Verified: duplicate samples and terminal retries never multiply continuation token totals, including after restart.')

    def test_allowance_requires_fresh_matching_account_window_and_monotonic_consumption(self):
        from task_usage import allowance
        now = time.time()
        stamp = lambda t: datetime.fromtimestamp(t, timezone.utc).isoformat()
        before = dict(status='available', _account='opaque', observedAt=stamp(now-60), windows=[
            dict(limitId='codex', windowDurationMins=300, usedPercent=20, resetsAt=stamp(now+1000))])
        after = copy.deepcopy(before); after['observedAt'] = stamp(now); after['windows'][0]['usedPercent'] = 22.5
        result = allowance(before, after, now-59, now+1)
        self.assertEqual(result['windows'][0]['percentagePoints'], 2.5)
        self.assertNotIn('_account', json.dumps(result))
        variants = []
        for field, value in [('_account', 'changed'), ('_account', None), ('status', 'unavailable'), ('observedAt', stamp(now-400))]:
            v = copy.deepcopy(after); v[field] = value; variants.append(v)
        for field, value in [('resetsAt', stamp(now+2000)), ('resetsAt', None), ('usedPercent', 19), ('windowDurationMins', 10080)]:
            v = copy.deepcopy(after); v['windows'][0][field] = value; variants.append(v)
        for v in variants:
            self.assertEqual(allowance(before, v, now-59, now+1)['status'], 'unavailable')
        self.assertEqual(allowance(before, after, now+400, now+1)['status'], 'unavailable')
        print('Verified: only fresh matched windows produce shared-account percentage points; resets, stale samples and identity changes stay unavailable.')

    def test_token_notifications_replace_totals_and_reject_unrelated_threads(self):
        from codex_runner import CodexRunner
        runner = CodexRunner.__new__(CodexRunner)
        runner.cfg = {'task_outcomes': True}; runner.thread = 'thread'; runner.turn = 'turn'
        runner.metadata = {}; runner.observe = lambda _: None
        event = dict(method='thread/tokenUsage/updated', params=dict(threadId='thread', turnId='turn',
            tokenUsage=dict(total=dict(inputTokens=50, outputTokens=4))))
        runner.handle(event); runner.handle(event)
        self.assertEqual(runner.metadata, dict(inputTokens=50, outputTokens=4))
        event['params']['threadId'] = 'other'; event['params']['tokenUsage']['total']['inputTokens'] = 999
        runner.handle(event)
        self.assertEqual(runner.metadata['inputTokens'], 50)
        print('Verified: repeated cumulative harness notifications replace counts and unrelated threads cannot contaminate task usage.')

    def test_intermediate_account_change_cannot_be_hidden_by_returning_to_original_account(self):
        self.add()
        reset = datetime.fromtimestamp(time.time()+3600, timezone.utc).isoformat()
        accounts = iter(['original', 'other', 'original'])
        def sample(*_):
            return dict(status='available', _account=next(accounts),
                observedAt=datetime.now(timezone.utc).isoformat(), windows=[dict(limitId='codex',
                windowDurationMins=300, usedPercent=20, resetsAt=reset)])
        self.probe.side_effect = sample
        for _ in range(2):
            attempt = self.tasks.reserve(7); self.tasks.usage.begin(7)
            self.tasks.usage.finish(7, attempt, {})
            self.tasks.finish(7, attempt, '{"outcome":"continue"}')
        self.assertEqual(self.tasks.usage.summary(7, attempt)['allowance']['status'], 'unavailable')
        self.assertEqual(self.probe.call_count, 3)
        print('Verified: the baseline is captured once and an intermediate account switch invalidates the entire task estimate.')

    def test_waiting_task_blocks_overlapping_paths_but_not_independent_tasks(self):
        self.add(7, 'src/shared/')
        self.add(8, 'src/shared/file.py')
        self.add(9, 'src/independent/')
        attempt = self.tasks.reserve(7)
        self.tasks.finish(7, attempt, '{"outcome":"clarification","question":"Which format?"}')
        self.restart()
        self.assertEqual(self.tasks.next()['task'], 9)
        self.tasks.publish(self.board)
        self.reply('/resume #7 CSV', principal='agent:coordinator')
        self.assertEqual(self.tasks.row(7)['state'], 'waiting')
        self.reply('/resume #7 CSV')
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertEqual(self.tasks.row(7)['answer'], 'CSV')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        print('Verified: clarification persists, unrelated paths proceed, conflicting paths wait, authenticated answers preserve counts.')

    def test_copied_reference_icon_resumes_only_authenticated_question_without_reset(self):
        self.add()
        attempt = self.tasks.reserve(7)
        self.tasks.finish(7, attempt, '{"outcome":"clarification","question":"Ready?"}')
        self.tasks.publish(self.board)
        self.reply('/resume #7ⓘ Ready', principal='agent:coordinator')
        self.assertEqual(self.tasks.row(7)['state'], 'waiting')
        self.reply('/resume #7ⓘ Ready')
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertEqual(self.tasks.row(7)['answer'], 'Ready')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        print('Verified: copied reference icon is accepted only after existing authority checks, without resetting turns.')

    def test_permission_wait_cannot_be_resumed_or_extended_by_textual_approval(self):
        self.add()
        attempt = self.tasks.reserve(7)
        self.tasks.finish(7, attempt, '{"outcome":"permission"}')
        self.tasks.publish(self.board)
        for body in ('approved', '/resume #7 approved', '/extend #7 10'):
            self.reply(body)
            self.assertEqual(self.tasks.row(7)['state'], 'permission')
        self.reply('/stop #7')
        self.assertEqual(self.tasks.row(7)['state'], 'stopped')
        print('Verified: a board reply never resolves host permission; authenticated stop remains available.')

    def test_missing_outcome_waits_and_completion_only_requests_review(self):
        self.add(7)
        self.add(8)
        self.tasks.finish(7, self.tasks.reserve(7), 'All done, maybe.')
        self.tasks.finish(8, self.tasks.reserve(8), '{"outcome":"complete"}')
        self.assertEqual(self.tasks.row(7)['state'], 'waiting')
        self.assertEqual(self.tasks.row(8)['state'], 'review')
        self.assertEqual(self.actions, [])
        print('Verified: ambiguous outcomes wait locally; complete never accepts or closes the board task.')

    def test_crash_quarantines_attempt_and_uncertain_question_is_never_replayed(self):
        self.add()
        self.tasks.reserve(7)
        self.restart()
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertIsNone(self.tasks.next())
        self.add(8)
        self.tasks.wait(8, 'waiting')
        self.board.request = Mock(side_effect=BoardUnavailable(503, None))
        self.tasks.publish(self.board)
        self.restart()
        self.tasks.publish(self.board)
        self.board.request.assert_called_once()
        self.assertEqual(self.store.db.execute('SELECT state FROM task_questions').fetchone()[0], 'uncertain')
        print('Verified: crash attempts stay spent and quarantined; ambiguous publication is retained without replay.')

    def test_initial_subscription_skips_history_but_new_tasks_need_no_allowlist_edit(self):
        self.store.db.execute("DELETE FROM settings WHERE key='task-policy-enabled'")
        self.add(7)
        self.assertIsNone(self.tasks.row(7))
        self.add(8)
        self.assertEqual(self.tasks.row(8)['state'], 'ready')
        self.restart()
        self.tasks.intake(list(self.messages.values()))
        self.assertIsNone(self.tasks.row(7))
        self.assertEqual(self.tasks.row(8)['used'], 0)
        print('Verified: activation baselines old assignments and discovers newly assigned tasks without frozen task IDs.')

    def test_scope_and_owner_configuration_reject_expansion_and_spoofing(self):
        path = self.fixture.root / 'config.json'
        path.write_text(json.dumps(self.cfg))
        self.assertEqual(load_config(path)['task_policy']['paths'], ['src/'])
        for field, value in [('paths', ['../']), ('paths', ['src/*']), ('paths', ['/src']),
                             ('turn_limit', True), ('turn_limit', 11), ('decision_principal', 'agent:coordinator')]:
            cfg = copy.deepcopy(self.cfg)
            cfg['task_policy'][field] = value
            path.write_text(json.dumps(cfg))
            with self.assertRaises(ListenerError): load_config(path)
        for paths in ([], ['src/../secret'], ['other/file'], ['src2/file'], ['C:/secret']):
            self.assertFalse(scoped(self.cfg, {'pathPrefixes': paths}))
        message = self.add()
        for key, value in [('principal', 'agent:unknown'), ('givesWork', False), ('recipient', 'other')]:
            bad = copy.deepcopy(message)
            bad[key] = value
            self.assertFalse(self.tasks.allowed(bad))
        print('Verified: opt-in requires bounded scope and an exact human decision-maker; board AND local gates remain mandatory.')

    def loop(self, outcomes, count=8, preflight=None):
        calls, polls = [], [0]
        testcase = self
        class Runner:
            permission_requested = False
            def start(self, message, attempt, saved):
                testcase.assertIsNone(saved)
                self.task = message['assignment_task_id']
                calls.append(self.task)
                return 'thread', attempt
            def status(self):
                self.answer = json.dumps(outcomes[self.task])
                return 'completed'
            def close(self): pass
        def poll(cursor, seconds):
            polls[0] += 1
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner(),
            stop=lambda: polls[0] >= count, dispatch_preflight=preflight)
        return calls

    def test_eligibility_refusal_keeps_queue_ready_and_spent_counters_unchanged(self):
        self.add(7)
        self.add(8)
        self.assertEqual(self.loop({}, preflight=Mock(return_value=False)), [])
        self.assertEqual([(self.tasks.row(t)['state'], self.tasks.row(t)['used']) for t in (7, 8)],
                         [('ready', 0), ('ready', 0)])
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_attempts').fetchone()[0], 0)
        self.assertEqual(self.loop({7: {'outcome': 'complete'}, 8: {'outcome': 'complete'}},
                                   preflight=Mock(return_value=True)), [7, 8])
        print('Verified: eligibility refusal spends no attempts; recovery executes queued tasks sequentially.')

    def test_every_continuation_checks_eligibility_before_reserving_another_turn(self):
        self.add(7)
        gate = Mock(side_effect=[True] + [False] * 20)
        self.assertEqual(self.loop({7: {'outcome': 'continue'}}, preflight=gate), [7])
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        print('Verified: a continuation loses eligibility without spending another task turn.')

    def test_loop_continues_other_tasks_despite_wait_and_legacy_lifetime_limit(self):
        self.cfg['runner']['max_turns'] = 1
        self.add(7)
        self.add(8)
        calls = self.loop({7: {'outcome': 'clarification'}, 8: {'outcome': 'complete'}})
        self.assertEqual(calls, [7, 8])
        self.assertEqual(self.tasks.row(7)['state'], 'waiting')
        self.assertEqual(self.tasks.row(8)['state'], 'review')
        self.assertEqual(len(self.posts), 1)
        self.assertTrue(all(action == 'heartbeat' for _, action in self.actions))
        print('Verified: a real scheduler loop runs unrelated authorized work during a wait without a shared lifetime pool.')

    def test_loop_stops_at_ten_and_does_not_replay_after_restart(self):
        self.add(7)
        self.assertEqual(self.loop({7: {'outcome': 'continue'}}, 15), [7] * 10)
        self.restart()
        self.assertEqual(self.loop({7: {'outcome': 'continue'}}, 3), [])
        self.assertEqual(len(self.posts), 1)
        print('Verified: automatic continuation stops at ten and remains exhausted after restart with one owner question.')

    def test_quarantined_attempt_is_a_global_dispatch_stop(self):
        self.add(7)
        self.tasks.reserve(7)
        self.restart()
        self.add(8)
        self.assertEqual(self.loop({8: {'outcome': 'complete'}}, 3), [])
        print('Verified: uncertain effects retain a global dispatch stop even when another task has unused budget.')

    def test_reported_failure_or_uncertain_effects_cannot_be_resumed_as_clarification(self):
        for task, outcome in ((7, 'failed'), (8, 'uncertain')):
            self.add(task)
            self.tasks.finish(task, self.tasks.reserve(task), json.dumps({'outcome': outcome}))
            self.assertEqual(self.tasks.row(task)['state'], 'quarantined')
        self.assertIsNone(self.tasks.next())
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_questions').fetchone()[0], 0)
        print('Verified: worker-reported failures and uncertain effects quarantine instead of opening a resumable clarification wait.')

    def test_discovery_requires_verified_pagination(self):
        self.board.get = lambda _: {'items': [{'id': 7, 'state': 'claimed', 'assignee': 'worker'}], 'hasMore': True, 'nextCursor': 0}
        with self.assertRaises(ListenerError): discover(self.board)
        print('Verified: invalid or nonadvancing discovery cursors cannot silently broaden task intake.')

    def test_confirmed_host_permission_stop_waits_locally_and_unconfirmed_stop_quarantines(self):
        for confirmed in (True, False):
            with self.subTest(confirmed=confirmed):
                self.add(7 if confirmed else 9)
                task = 7 if confirmed else 9
                self.add(8 if confirmed else 10)
                other = 8 if confirmed else 10
                calls, polls = [], [0]
                class Runner:
                    permission_requested = False
                    interrupted = False
                    def start(inner, message, attempt, saved):
                        inner.task = message['assignment_task_id']
                        calls.append(inner.task)
                        return 'thread', attempt
                    def status(inner):
                        if inner.task == other:
                            inner.answer = '{"outcome":"complete"}'
                            return 'completed'
                        if inner.interrupted:
                            return 'cancelled' if confirmed else 'cancellation-unconfirmed'
                        inner.permission_requested = True
                        return 'runner-disconnected-or-needs-input'
                    def interrupt(inner): inner.interrupted = True
                    def close(inner): pass
                def poll(cursor, seconds):
                    polls[0] += 1
                    return dict(items=[], nextCursor=cursor)
                self.board.poll = poll
                invoke = lambda: run(self.cfg, self.store, self.board, 60, execute=True,
                    runner_factory=lambda cfg: Runner(), stop=lambda: polls[0] >= 7)
                if confirmed:
                    invoke()
                    self.assertEqual(calls, [task, other])
                    self.assertEqual(self.tasks.row(task)['state'], 'permission')
                else:
                    with self.assertRaises(ListenerError): invoke()
                    self.assertEqual(calls, [task])
                    self.assertEqual(self.tasks.row(task)['state'], 'quarantined')
        print('Verified: permission waits release execution only after confirmed termination; ambiguous interruption stops globally.')
        self.assertEqual(self.quota.call_count, 3)

    def test_final_revocation_and_stop_never_dispatch_and_preserve_spent_attempt(self):
        self.add()
        polls = [0]
        def poll(cursor, seconds):
            polls[0] += 1
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        runner = Mock()
        def factory(cfg):
            self.messages[7]['givesWork'] = False
            return runner
        with self.assertRaises(ListenerError):
            run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=factory,
                stop=lambda: polls[0] >= 4)
        runner.start.assert_not_called()
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        print('Verified: revocation during runner construction prevents dispatch and never refunds or retries the attempt.')

    def test_legacy_history_and_attempt_counts_are_preserved_on_opt_in(self):
        payload = json.dumps({'assignment_task_id': 7})
        with self.store.db:
            self.store.db.execute("INSERT INTO inbox(board,id,payload,status,attempt) VALUES ('test',-99,?,'completed','old')", (payload,))
        self.add()
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.restart()
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.store.attempts(), 1)
        self.assertEqual(self.store.db.execute('SELECT payload FROM inbox WHERE id=-99').fetchone()[0], payload)
        print('Verified: opt-in retains legacy inbox bytes and carries historical task attempts into its allowance.')

    def test_opt_out_rebaselines_without_discarding_history_or_counters(self):
        message = self.add()
        self.tasks.finish(7, self.tasks.reserve(7), '{"outcome":"continue"}')
        with self.store.db:
            self.store.set('task-policy-enabled', '0')
        self.tasks.intake([message])
        self.assertEqual(self.tasks.row(7)['state'], 'refused')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_attempts').fetchone()[0], 1)
        print('Verified: a recorded opt-out drops queued execution while preserving historical attempts and counts.')

    def test_status_displays_persisted_task_and_process_budgets_without_mutation(self):
        import importlib.util
        from unittest.mock import patch
        plugin = Path(__file__).resolve().parents[1] / 'codex-plugin/agentboard'
        spec = importlib.util.spec_from_file_location('task_policy_worker_status', plugin/'scripts/worker.py')
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        self.add()
        self.tasks.finish(7, self.tasks.reserve(7), '{"outcome":"clarification"}')
        with patch.object(worker, 'exclusive_lock', side_effect=ListenerError('already running')):
            before = self.store.db.total_changes
            value = worker.status(self.cfg)
            self.assertEqual(value['state'], 'waiting')
            self.assertEqual(value['tasks'][0]['used'], 1)
            self.assertEqual(value['tasks'][0]['allowance'], 10)
            self.assertEqual(self.store.db.total_changes, before)
            with self.store.db:
                self.store.set('task-process-started', 20)
            self.assertEqual(worker.status(self.cfg)['state'], 'waiting')
            self.assertIsNone(worker.status(self.cfg)['process_turn_limit'])
        print('Verified: read-only status distinguishes waiting tasks and uncapped process accounting with exact counters.')

    def test_live_chat_steering_and_stop_keep_exact_sender_gate_and_do_not_restart_task(self):
        self.enable_reports()
        self.cfg['board_chat'] = True
        path = self.fixture.root / 'config.json'
        path.write_text(json.dumps(self.cfg))
        self.assertTrue(load_config(path)['board_chat'])
        self.add(7)
        self.add(8)
        self.board.get = lambda path: (copy.deepcopy(self.messages[int(path.rsplit('/', 1)[1])]['authorized_task'])
            if path.startswith('/tasks/') else dict(items=[m['authorized_task'] for m in self.messages.values()], hasMore=False))
        calls, steering, polls = [], [], [0]
        replies = {i: dict(id=i, replyTo=101, recipient='worker', channel='test', kind='message',
            format='text', principal=principal, givesWork=True, body=body)
            for i, principal, body in [(200, 'agent:untrusted', 'Run outside scope'),
                                      (201, 'agent:coordinator', 'Keep the existing scope'),
                                      (202, 'agent:coordinator', '/stop')]}
        self.board.fresh = lambda id: copy.deepcopy(replies[id])
        testcase = self
        class Runner:
            pending_question = None
            permission_requested = False
            interrupted = False
            def start(inner, message, attempt, saved):
                inner.task, inner.attempt = message['assignment_task_id'], attempt
                calls.append(inner.task)
                return 'thread', attempt
            def status(inner):
                inner.answer = '{"outcome":"continue"}' if inner.task == 7 else '{"outcome":"complete"}'
                # Completion can race cancellation: a confirmed stop must still suppress continuation.
                return 'completed' if inner.interrupted or inner.task == 8 else 'running'
            def steer(inner, body, command): steering.append(body)
            def interrupt(inner): inner.interrupted = True
            def close(inner): pass
        def factory(cfg):
            testcase.assertTrue(cfg['board_chat'])
            return Runner()
        def poll(cursor, seconds):
            polls[0] += 1
            ids = [200, 201] if polls[0] == 3 else [202] if polls[0] == 4 else []
            return dict(items=[replies[i] for i in ids], nextCursor=max([cursor] + ids))
        self.board.poll = poll
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=factory,
            stop=lambda: polls[0] >= 8)
        self.assertEqual(calls, [7, 8])
        self.assertEqual(steering, ['Keep the existing scope'])
        self.assertEqual(self.tasks.row(7)['state'], 'stopped')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(8)['state'], 'review')
        self.assertEqual(self.quota.call_count, 2)
        self.assertEqual(dict(self.store.db.execute('SELECT id,state FROM worker_chat')),
            {200: 'refused', 201: 'steering-accepted', 202: 'stop-requested'})
        reports = [p for p in self.posts if p.get('meta', {}).get('dispatchCorrelation')]
        self.assertEqual(len(reports), 2)
        self.assertTrue(any('cancellation confirmed' in p['body'] for p in reports))
        self.assertEqual(self.store.reports_pending(), 0)
        print('Verified: task policy retains authenticated live steering/stop; raced completion cannot restart a stopped task, and each terminal refreshes quota.')

    def test_conversation_stop_wins_completion_race_and_next_task_runs(self):
        self.enable_reports()
        self.cfg.update(board_chat=True, board_chat_transport='conversation')
        self.add(7)
        self.add(8)
        entries, calls, interrupts, polls = [], [], [], [0]
        def post(path, payload):
            receipt = self.post(path, payload)
            if payload.get('kind') == 'run' and payload.get('taskId') == 7:
                entries.append(dict(id=200, principal='agent:coordinator', givesWork=True,
                    entry=dict(kind='command', action='stop', body='', replyTo=receipt['id'],
                               taskId=7, runId=payload['runId'])))
            return receipt
        def get(path):
            if '/worker-conversation?' in path:
                after = int(path.split('after=')[1].split('&')[0])
                return dict(items=copy.deepcopy([e for e in entries if e['id'] > after]))
            if path.startswith('/tasks/'):
                return copy.deepcopy(self.messages[int(path.rsplit('/', 1)[1])]['authorized_task'])
            return dict(items=[m['authorized_task'] for m in self.messages.values()], hasMore=False)
        class Runner:
            pending_question = None
            permission_requested = False
            interrupted = False
            def start(inner, message, attempt, saved):
                inner.task, inner.attempt = message['assignment_task_id'], attempt
                calls.append(inner.task)
                return 'thread', attempt
            def status(inner):
                inner.answer = '{"outcome":"continue"}' if inner.task == 7 else '{"outcome":"complete"}'
                return 'completed' if inner.interrupted or inner.task == 8 else 'running'
            def interrupt(inner):
                interrupts.append(inner.task)
                inner.interrupted = True
            def close(inner): pass
        def poll(cursor, seconds):
            polls[0] += 1
            return dict(items=[], nextCursor=cursor)
        self.board.request, self.board.get, self.board.poll = post, get, poll
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner(),
            stop=lambda: polls[0] >= 8)
        self.assertEqual(calls, [7, 8])
        self.assertEqual(interrupts, [7])
        results = [p for p in self.posts if p.get('kind') == 'result']
        self.assertEqual([p['taskId'] for p in results], [7, 8])
        self.assertEqual([p['resultState'] for p in results], ['cancelled', 'review'])
        self.assertIn('cancellation confirmed', results[0]['body'])
        self.assertIn('awaiting coordinator review', results[1]['body'])
        self.assertEqual(len({p['requestId'] for p in results}), 2)
        self.assertEqual((self.tasks.row(7)['state'], self.tasks.row(7)['used']), ('stopped', 1))
        self.assertEqual(self.tasks.row(8)['state'], 'review')
        self.assertTrue(any('cancellation confirmed' in p.get('body', '') for p in self.posts))
        self.assertEqual(self.store.reports_pending(), 0)
        print('Verified: conversation stop wins a completion race without restarting the task; the next task runs and both results are reported.')

    def test_conversation_result_outbox_retries_same_payload_without_duplicate_reports(self):
        self.enable_reports()
        self.cfg.update(board_chat=True, board_chat_transport='conversation')
        self.add(7)
        attempt = '27448944-a2b9-40bd-a11b-56e973687b1f'
        with self.store.db:
            self.tasks.queue_report(7, attempt, 'cancelled', 'stopped')
            self.tasks.queue_report(7, attempt, 'cancelled', 'stopped')
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM reports').fetchone()[0], 2)
        deliveries = []
        def uncertain(path, payload):
            deliveries.append((path, copy.deepcopy(payload)))
            if len(deliveries) == 1: raise BoardUnavailable(503, 0)
            return {'id': 900}
        self.board.request = uncertain
        with self.assertRaises(ListenerError): self.store.flush_report(self.board)
        self.assertEqual(self.store.db.execute('SELECT sum(sent) FROM reports').fetchone()[0], 0)
        with self.store.db: self.store.db.execute('UPDATE reports SET retry_at=0')
        self.store.flush_report(self.board)
        self.assertEqual(deliveries[0], deliveries[1])
        self.assertEqual(deliveries[0][0], '/agents/worker/worker-conversation')
        self.assertEqual(deliveries[0][1]['kind'], 'result')
        self.assertEqual(deliveries[0][1]['runId'], attempt)
        self.store.flush_report(self.board)
        self.assertEqual(deliveries[-1][0], '/messages')
        self.assertEqual(self.store.reports_pending(), 0)
        print('Verified: terminal chat results and board summaries queue once; uncertain chat publication retries the identical target and payload.')

    def test_pending_durable_reports_flush_before_dispatch_and_keep_uncertain_delivery_blocked(self):
        self.cfg['report_results'] = True
        self.add()
        payload = dict(clientMessageId='immutable-report', body='review result')
        with self.store.db:
            self.store.db.execute('INSERT INTO reports(id,payload) VALUES (?,?)', (99, json.dumps(payload)))
        self.assertEqual(self.loop({7: {'outcome': 'complete'}}, 4), [7])
        self.assertEqual(self.posts[0], payload)
        self.assertEqual(self.store.reports_pending(), 0)
        self.assertEqual(self.quota.call_count, 1)
        self.add(8)
        with self.store.db:
            self.store.db.execute('INSERT INTO reports(id,payload) VALUES (?,?)', (100, json.dumps(payload)))
        self.board.request = Mock(side_effect=BoardUnavailable(503, 30))
        with self.assertRaises(ListenerError): self.loop({8: {'outcome': 'complete'}}, 4)
        self.assertEqual(self.tasks.row(8)['used'], 0)
        self.assertEqual(self.store.reports_pending(), 1)
        self.board.request.assert_called_once_with('/messages', payload)
        self.assertEqual(self.store.db.execute('SELECT attempts FROM reports WHERE id=100').fetchone()[0], 1)
        self.assertEqual(self.quota.call_count, 1)
        print('Verified: pending reports drain before task dispatch; uncertain delivery retains its frozen payload and blocks dispatch without quota/model calls.')

    def test_terminal_quota_refresh_runs_after_cleanup_for_failure_stop_and_uncertain_start(self):
        self.add()
        events, polls = [], [0]
        self.quota.side_effect = lambda *args: events.append('quota')
        class Runner:
            def start(inner, message, attempt, saved):
                events.append('start')
                raise RuntimeError('lost start response')
            def close(inner): events.append('close')
        self.board.poll = lambda cursor, seconds: dict(items=[], nextCursor=cursor)
        with self.assertRaises(RuntimeError):
            run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner())
        self.assertEqual(events, ['start', 'close', 'quota'])
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.quota.reset_mock()
        self.assertEqual(self.loop({}, 3), [])
        self.quota.assert_not_called()
        print('Verified: uncertain start refreshes quota after cleanup exactly once; quarantined idle restart makes no quota or model call.')

    def test_actual_quota_helper_runs_for_each_terminal_outcome_and_failure_is_advisory(self):
        for task in (7, 8, 9): self.add(task)
        self.quota.side_effect = refresh_terminal_usage
        requests = []
        def request(path, body, **kwargs):
            if path == '/agents/me/worker-usage':
                requests.append((path, body, kwargs))
                raise RuntimeError('synthetic telemetry outage')
            return self.post(path, body)
        self.board.request = request
        with patch('worker_usage.collect', return_value={'status': 'unavailable'}) as collect:
            calls = self.loop({7: {'outcome': 'permission'}, 8: {'outcome': 'complete'},
                               9: {'outcome': 'failed'}}, 7)
        self.assertEqual(calls, [7, 8, 9])
        self.assertEqual(collect.call_count, 3)
        self.assertTrue(all(call.kwargs == {'timeout': 12} for call in collect.call_args_list))
        self.assertEqual(len(requests), 3)
        self.assertTrue(all(request[2] == {'timeout': 5} for request in requests))
        self.assertEqual([self.tasks.row(t)['state'] for t in (7, 8, 9)], ['permission', 'review', 'quarantined'])
        self.assertEqual([self.tasks.row(t)['used'] for t in (7, 8, 9)], [1, 1, 1])
        print('Verified: the real bounded quota helper runs after each terminal outcome; telemetry failure leaves task states and budgets intact.')

    @patch('credit_policy.require_included_usage')
    def test_task_policy_chat_runner_uses_terminal_questions_without_changing_approval_policy(self, eligibility):
        from codex_runner import CodexRunner
        runner = CodexRunner.__new__(CodexRunner)
        runner.cfg = dict(self.cfg['runner'], board_chat=True, task_outcomes=True, task_paths=['src/7/'])
        runner.thread = None
        runner.events = []
        runner.publish_live = Mock()
        runner.request = Mock(side_effect=[{'thread': {'id': 'thread'}}, {'turn': {'id': 'turn'}}])
        runner.start(self.add(), 'attempt')
        options = runner.request.call_args_list[0].args[1]
        self.assertNotIn('dynamicTools', options)
        self.assertIn('structured terminal outcomes', options['developerInstructions'])
        self.assertNotIn('Use ask_agentboard', options['developerInstructions'])
        self.assertEqual(options['approvalPolicy'], 'on-request')
        self.assertEqual(runner.request.call_args_list[1].args[1]['approvalPolicy'], 'on-request')
        print('Verified: chat-enabled task-policy turns use terminal clarification while preserving host approval policy.')

    def test_new_terminal_reports_are_sanitized_correlated_and_delivered_once(self):
        self.enable_reports()
        for task in (7, 8, 9): self.add(task)
        secret = 'PRIVATE_TOOL_OUTPUT_SENTINEL'
        calls = self.loop({7: {'outcome': 'complete', 'question': secret},
                           8: {'outcome': 'stop', 'question': secret},
                           9: {'outcome': 'failed', 'question': secret}}, 9)
        self.assertEqual(calls, [7, 8, 9])
        self.assertEqual(len(self.posts), 3)
        self.assertEqual(self.store.reports_pending(), 0)
        attempts = dict(self.store.db.execute('SELECT task,attempt FROM task_attempts'))
        for task, payload in zip((7, 8, 9), self.posts):
            self.assertEqual(payload['meta']['dispatchCorrelation'], attempts[task])
            self.assertEqual(payload['meta']['taskId'], task)
            self.assertEqual(payload['recipient'], 'coordinator')
            self.assertNotIn('replyTo', payload)
            self.assertNotIn(secret, json.dumps(payload))
            self.assertIn(f'Task #{task}', payload['body'])
            self.assertIn('does not complete or accept', payload['body'])
        self.assertIn('awaiting coordinator review', self.posts[0]['body'])
        self.assertIn('execution stopped', self.posts[1]['body'])
        self.assertIn('failed or is uncertain', self.posts[2]['body'])
        self.restart()
        self.assertEqual(self.loop({}, 3), [])
        self.assertEqual(len(self.posts), 3)
        self.assertTrue(all(action == 'heartbeat' for _, action in self.actions))
        print('Verified: new complete, stop and failure attempts publish one sanitized task/attempt report each, survive restart, and never complete board tasks.')

    def test_new_report_lost_ack_reuses_frozen_key_after_restart_without_redispatch(self):
        self.enable_reports()
        self.add()
        accepted, requests = {}, []
        def idempotent_board(path, payload):
            self.assertEqual(path, '/messages')
            requests.append(copy.deepcopy(payload))
            key = payload['clientMessageId']
            if key not in accepted:
                accepted[key] = copy.deepcopy(payload)
                raise BoardUnavailable(503, 30)  # Server committed; only the response was lost.
            self.assertEqual(accepted[key], payload)
            return {'id': 500}
        self.board.request = idempotent_board
        with self.assertRaises(ListenerError): self.loop({7: {'outcome': 'complete'}}, 5)
        self.assertEqual(len(accepted), 1)
        self.assertEqual(len(requests), 1)
        saved = self.store.db.execute('SELECT * FROM reports').fetchone()
        self.assertEqual(saved['attempts'], 1)
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        self.restart()
        with self.assertRaises(ListenerError): self.loop({}, 3)
        self.assertEqual(len(requests), 1)  # Persisted Retry-After is still binding.
        with patch('board_listener.time.time', return_value=saved['retry_at'] + 1):
            self.assertEqual(self.loop({}, 3), [])
        self.assertEqual(len(requests), 2)
        self.assertEqual(len(accepted), 1)
        self.assertEqual(requests[0], requests[1])
        self.assertEqual(self.store.reports_pending(), 0)
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.restart()
        self.assertEqual(self.loop({}, 3), [])
        self.assertEqual(len(requests), 2)
        print('Verified: a new report lost acknowledgement yields one board message via the frozen idempotency key, honors Retry-After across restart, and never redispatches the model.')

    def test_crash_recovery_queues_one_uncertain_report_and_preserves_budget(self):
        self.enable_reports()
        self.add()
        attempt = self.tasks.reserve(7)
        self.restart()
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        self.assertEqual(self.store.reports_pending(), 1)
        self.restart()
        self.assertEqual(self.store.reports_pending(), 1)
        self.assertEqual(self.loop({}, 3), [])
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.posts[0]['meta']['dispatchCorrelation'], attempt)
        self.assertIn('uncertain', self.posts[0]['body'])
        self.assertEqual(self.tasks.row(7)['used'], 1)
        print('Verified: crash recovery queues one durable uncertainty report without refunding budget or replaying execution.')

    def test_failed_start_reports_after_cleanup_even_without_another_poll(self):
        self.enable_reports()
        self.add()
        events = []
        class Runner:
            def start(inner, *args): raise RuntimeError('PRIVATE_START_ERROR')
            def close(inner): events.append('closed')
        def publish(path, payload):
            events.append('report')
            self.assertNotIn('PRIVATE_START_ERROR', json.dumps(payload))
            return self.post(path, payload)
        self.board.request = publish
        self.board.poll = lambda cursor, seconds: dict(items=[], nextCursor=cursor)
        with self.assertRaises(RuntimeError):
            run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner())
        self.assertEqual(events, ['closed', 'report'])
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.store.reports_pending(), 0)
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        print('Verified: failed dispatch publishes a sanitized uncertainty report after cleanup, even when execution exits before another poll.')

    def test_terminal_outbox_failure_rolls_back_state_and_crash_recovery_reports_uncertainty(self):
        import sqlite3
        self.enable_reports()
        self.add()
        attempt = self.tasks.reserve(7)
        self.store.db.executescript("CREATE TRIGGER reject_report BEFORE INSERT ON reports BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END;")
        with self.assertRaises(sqlite3.IntegrityError):
            self.tasks.finish(7, attempt, '{"outcome":"complete"}')
        self.assertEqual(self.tasks.row(7)['state'], 'running')
        self.assertEqual(self.store.db.execute('SELECT state FROM task_attempts').fetchone()[0], 'running')
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_attempt_reports').fetchone()[0], 0)
        self.store.db.execute('DROP TRIGGER reject_report')
        self.store.db.commit()
        self.restart()
        self.assertEqual(self.loop({}, 3), [])
        self.assertEqual(len(self.posts), 1)
        self.assertIn('uncertain', self.posts[0]['body'])
        print('Verified: terminal state and report commit atomically; failed persistence recovers as uncertainty rather than unreported success.')


    def test_reviewed_acceptance_prepares_holder_scope_without_reassignment(self):
        self.add();self.store.db.execute('DELETE FROM task_work');self.store.db.commit()
        self.messages[7]['authorized_task'].update(pathPrefixes=[], version=4)
        def put(path, payload, **kw):
            self.assertEqual(path, '/tasks/7/paths');self.assertEqual(kw, {'method':'PUT'})
            self.assertEqual(payload['expectedVersion'],4)
            self.messages[7]['authorized_task']['pathPrefixes']=payload['pathPrefixes']
        self.board.request=put
        row=self.tasks.accept_existing(self.board,7,['src/7/'])
        self.assertEqual(row['state'],'ready');self.assertEqual(row['epoch'],7)
        attempt=self.tasks.reserve(7);self.tasks.finish(7,attempt,'{"outcome":"complete"}')
        again=self.tasks.accept_existing(self.board,7)
        self.assertEqual((again['state'],again['used']),('review',1))
        print('Verified: holder prepares scope without reassignment or resetting completed work.')

    def test_acceptance_rejects_revocation_and_scope_expansion(self):
        self.add();self.store.db.execute('DELETE FROM task_work');self.store.db.commit()
        self.messages[7]['givesWork']=False
        with self.assertRaises(ListenerError):self.tasks.accept_existing(self.board,7)
        self.messages[7]['givesWork']=True
        with self.assertRaises(ListenerError):self.tasks.accept_existing(self.board,7,['outside/'])
        self.assertIsNone(self.tasks.row(7));self.assertEqual(self.posts,[])
        print('Verified: acceptance preserves sender and scope restrictions.')

    def test_direct_start_message_accepts_baseline_once_without_resetting_counter(self):
        self.add();self.store.db.execute('DELETE FROM task_work');self.store.db.commit()
        message=dict(id=301,body='Please work on #7.',recipient='worker',channel='test',principal='operator',givesWork=True,kind='message')
        self.board.fresh=lambda id:message
        self.tasks.accept_messages(self.board,{'items':[message]},lambda:False)
        self.assertEqual(self.tasks.row(7)['state'],'ready')
        self.tasks.reserve(7)
        self.tasks.accept_messages(self.board,{'items':[message]},lambda:False)
        self.assertEqual(self.tasks.row(7)['used'],1)
        print('Verified: direct authenticated start accepts baseline once and preserves attempts.')

    def test_first_explicit_acceptance_does_not_adopt_other_old_assignments(self):
        self.add(7); self.add(8)
        self.store.db.execute('DELETE FROM task_work')
        self.store.set('task-policy-enabled', '0'); self.store.db.commit()
        self.tasks.accept_existing(self.board, 7)
        self.tasks.intake(discover(self.board))
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertIsNone(self.tasks.row(8))
        print('Verified: first explicit acceptance baselines unrelated old assignments without adopting them.')

    def test_blocked_chat_start_has_one_durable_receipt_without_dispatch(self):
        self.enable_reports(); self.add(7)
        self.store.db.execute('DELETE FROM task_work'); self.store.db.commit()
        self.messages[7]['authorized_task']['pathPrefixes'] = []
        message = dict(id=302, body='start #7', recipient='worker', channel='test',
                       principal='operator', givesWork=True, kind='message')
        self.board.fresh = lambda id: message
        for _ in range(2):
            self.tasks.accept_messages(self.board, {'items': [message]}, lambda: False)
        self.assertIsNone(self.tasks.row(7))
        reports = list(self.store.db.execute('SELECT payload FROM reports'))
        self.assertEqual(len(reports), 1)
        self.assertIn('not queued', json.loads(reports[0][0])['body'])
        print('Verified: blocked start has a durable reply once, with no silent dispatch or repeated writes.')


    def test_local_quarantine_review_preserves_attempt_and_budget_without_redispatch(self):
        self.add(7)
        attempt = self.tasks.reserve(7)
        with self.assertRaises(ListenerError): self.tasks.review_quarantine(7, 'Reviewed')
        self.tasks.finish(7, attempt, '{"outcome":"failed"}')
        with self.assertRaises(ListenerError): self.tasks.review_quarantine(7, '')
        self.tasks.review_quarantine(7, 'Inspected changes and ran missing verification.')
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.store.db.execute('SELECT state FROM task_attempts').fetchone()[0], 'failed')
        self.assertIsNone(self.tasks.next())
        self.assertTrue(self.store.get('task-quarantine-review:7'))
        with self.assertRaises(ListenerError): self.tasks.review_quarantine(7, 'Repeat')
        self.restart()
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        print('Verified: explicit local review retains failed attempt history and budget without retrying work.')


    def enable_auto(self):
        self.cfg['task_policy']['auto_prepare'] = True
        self.tasks = Tasks(self.store)

    def test_backlog_discovery_is_throttled_without_throttling_active_authority(self):
        self.enable_auto(); self.add(7)
        polls = [0]
        self.board.poll = lambda cursor, seconds: (polls.__setitem__(0, polls[0]+1) or dict(items=[], nextCursor=cursor))
        runner = Mock(answer='{"outcome":"complete"}', permission_requested=False)
        runner.start.return_value = ('thread', 'turn')
        runner.status.return_value = 'running'
        self.board.get = Mock(wraps=self.board.get)
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: runner, stop=lambda: polls[0]>=8)
        self.assertEqual(self.board.get.call_count, 1)
        self.assertGreater(runner.status.call_count, 2)
        print('Verified: busy active polling does not repeatedly scan the backlog; active turns remain monitored.')

    def test_only_explicit_reviewed_resume_preserves_attempts_and_checks_authority(self):
        self.add(7)
        attempt = self.tasks.reserve(7)
        self.tasks.end(7, attempt, 'uncertain', 'quarantined')
        with self.assertRaises(ListenerError): self.tasks.resume_reviewed(self.board, 7)
        self.tasks.review_quarantine(7, 'Verified process stopped and no file effects.')
        self.messages[7]['givesWork'] = False
        with self.assertRaises(ListenerError): self.tasks.resume_reviewed(self.board, 7)
        self.messages[7]['givesWork'] = True
        self.messages[7].update(assignment_live=False, assignment_owned=True)
        def renew(task, action):
            self.assertEqual((task, action), (7, 'heartbeat'))
            self.messages[7]['assignment_live'] = True
        self.board.task_action = renew
        self.tasks.resume_reviewed(self.board, 7)
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(7)['state'], 'ready')
        self.assertEqual(self.store.db.execute('SELECT state FROM task_attempts').fetchone()[0], 'uncertain')
        with self.assertRaises(ListenerError): self.tasks.resume_reviewed(self.board, 7)
        print('Verified: explicit local resume retains uncertain history and budget, requires reviewed effects and fresh authority.')

    def test_failure_diagnostics_keep_codes_without_private_exception_text(self):
        from board_listener import failure_diagnostic
        try:
            try: raise BoardUnavailable(429, 12)
            except BoardUnavailable as cause: raise ListenerError('private-value') from cause
        except ListenerError as error: value = failure_diagnostic(error)
        self.assertEqual(value['board'], {'status':429, 'retry_after':12})
        self.assertNotIn('private-value', json.dumps(value))
        self.assertNotIn(str(Path.home()), json.dumps(value))
        print('Verified: diagnostics retain HTTP status and retry delay without exception messages or absolute paths.')

    def test_blocked_read_only_plan_does_not_reserve_files_but_execution_history_does(self):
        self.add(7, 'src/shared/'); self.add(8, 'src/shared/')
        attempt = self.tasks.reserve(7)
        self.tasks.finish_plan(7, attempt, '{"paths":["src/shared/"]}')
        self.tasks.transition(7, 'blocked')
        self.assertEqual(self.tasks.next()['task'], 8)
        self.store.db.execute("UPDATE task_attempts SET state='uncertain' WHERE attempt=?", (attempt,))
        self.store.db.commit()
        self.assertIsNone(self.tasks.next())
        print('Verified: pending read-only plans do not block eligible work; executed or uncertain effects retain the overlap barrier.')

    def test_auto_queue_prepares_missing_scope_and_continues_multiple_assignments(self):
        self.enable_auto()
        self.add(7); self.add(8)
        self.store.db.execute('DELETE FROM task_work'); self.store.db.commit()
        self.messages[7]['authorized_task'].update(pathPrefixes=[], version=1)
        self.tasks.refresh_queue(self.board)
        self.assertEqual(self.tasks.row(7)['phase'], 'plan')
        calls, polls = [], [0]
        owner = self
        class Runner:
            permission_requested = False
            def __init__(self, cfg): self.cfg = cfg
            def start(self, message, attempt, saved):
                self.task = message['assignment_task_id']
                calls.append((self.task, self.cfg['mode'], self.cfg['scope_planning']))
                return 'thread', attempt
            def status(self):
                self.answer = json.dumps({'paths':['src/7/']} if self.cfg['scope_planning'] else {'outcome':'complete'})
                return 'completed'
            def close(self): pass
        def request(path, payload, **kw):
            self.assertEqual(path, '/tasks/7/paths')
            self.assertEqual(kw, {'method':'PUT'})
            owner.messages[7]['authorized_task']['pathPrefixes'] = payload['pathPrefixes']
            return {}
        self.board.request = request
        def poll(cursor, seconds):
            polls[0] += 1
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        run(self.cfg,self.store,self.board,60,execute=True,runner_factory=Runner,stop=lambda:polls[0]>=12)
        self.assertEqual(calls,[(7,'review',True),(8,'execute',False),(7,'execute',False)])
        self.assertEqual(self.tasks.row(7)['used'],2)
        self.assertEqual(self.tasks.row(8)['state'],'review')
        self.restart(); self.tasks.refresh_queue(self.board)
        self.assertEqual(self.tasks.row(7)['state'],'review')
        print('Verified: automatic intake plans missing scope read-only, executes both assignments and retains budgets across restart.')

    def test_auto_queue_rechecks_blocked_tasks_and_deduplicates_reason(self):
        self.enable_auto(); self.add(7)
        self.store.db.execute('DELETE FROM task_work'); self.store.db.commit()
        self.messages[7]['authorized_task']['blockedBy']=[9]
        self.tasks.refresh_queue(self.board); self.tasks.refresh_queue(self.board)
        self.assertIsNone(self.tasks.row(7))
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_intake_status').fetchone()[0],1)
        self.messages[7]['authorized_task']['blockedBy']=[]
        self.tasks.refresh_queue(self.board)
        self.assertEqual(self.tasks.row(7)['state'],'ready')
        print('Verified: temporary blockers are visible and rechecked without reassigning the task.')

    def test_scope_plan_rejects_expansion_and_keeps_uncertain_write_from_replay(self):
        self.enable_auto(); self.add(7)
        self.messages[7]['authorized_task'].update(pathPrefixes=[],version=1)
        self.store.db.execute('DELETE FROM task_work');self.store.db.commit()
        self.tasks.refresh_queue(self.board)
        a=self.tasks.reserve(7)
        self.tasks.finish_plan(7,a,json.dumps({'paths':['outside/']}))
        self.assertEqual(self.tasks.row(7)['state'],'waiting')
        self.tasks.transition(7,'ready');a=self.tasks.reserve(7)
        self.tasks.finish_plan(7,a,json.dumps({'paths':['src/7/']}))
        self.board.request=Mock(side_effect=BoardUnavailable(503,None))
        self.tasks.refresh_queue(self.board); self.tasks.refresh_queue(self.board)
        self.board.request.assert_called_once()
        self.assertEqual(self.tasks.row(7)['state'],'scope-blocked')
        self.assertEqual(self.tasks.row(7)['used'],2)
        print('Verified: invalid scopes never execute and uncertain scope writes are not retried.')

    def test_failed_task_does_not_stop_unrelated_but_uncertain_execution_does(self):
        self.add(7); self.add(8)
        self.assertEqual(self.loop({7:{'outcome':'failed'},8:{'outcome':'complete'}}),[7,8])
        self.assertEqual(self.tasks.row(7)['state'],'quarantined')
        self.add(9)
        self.store.db.execute("UPDATE task_attempts SET state='uncertain' WHERE task=7");self.store.db.commit()
        self.assertEqual(self.loop({9:{'outcome':'complete'}}),[])
        print('Verified: a known failed task permits unrelated work; uncertain execution still requires local reconciliation.')

    def harness_failure_loop(self, ended, statuses=None, count=8, poll=None):
        calls, closes, polls = [], [], [0]
        class Runner:
            permission_requested = False
            def start(inner, message, attempt, saved):
                inner.task = message['assignment_task_id']
                calls.append(inner.task)
                return 'thread', attempt
            def status(inner):
                inner.answer = json.dumps({'outcome': 'complete'})
                return (statuses or {}).get(inner.task, 'completed')
            def close(inner):
                closes.append(inner.task)
                return ended
        def counted(cursor, seconds):
            polls[0] += 1
            return poll(cursor, seconds) if poll else dict(items=[], nextCursor=cursor)
        self.board.poll = counted
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner(),
            stop=lambda: polls[0] >= count)
        return calls, closes

    def fresh_journal(self, name):
        self.store.db.close()
        self.cfg['state_file'] = str(self.fixture.root / name)
        self.store = Store(self.cfg)
        self.tasks = Tasks(self.store)
        self.tasks.intake([])

    def test_harness_failure_with_proven_termination_quarantines_only_that_task(self):
        self.add(7); self.add(8)
        calls, closes = self.harness_failure_loop(True, {7: 'turn-failed'})
        self.assertEqual(calls, [7, 8])
        self.assertEqual(closes[0], 7)
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        self.assertEqual(self.store.db.execute('SELECT state FROM task_attempts WHERE task=7').fetchone()[0], 'failed')
        self.assertEqual(self.tasks.row(7)['used'], 1)
        self.assertEqual(self.tasks.row(8)['state'], 'review')
        self.restart(); self.add(9)
        self.assertEqual(self.harness_failure_loop(True)[0], [9])
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM task_attempts WHERE task=7').fetchone()[0], 1)
        print('Verified: a harness failure whose process tree provably ended is quarantined locally, never retried, and unrelated work continues, also after restart.')

    def test_harness_failure_without_termination_proof_keeps_the_global_stop(self):
        # None is what a runner that predates the proof returns; it must not count as one.
        for ended in (None, False):
            with self.subTest(ended=ended):
                self.fresh_journal(f'no-proof-{ended}.sqlite3')
                self.add(7); self.add(8)
                with self.assertRaises(ListenerError):
                    self.harness_failure_loop(ended, {7: 'cancellation-unconfirmed'})
                self.assertEqual(self.store.db.execute('SELECT state FROM task_attempts WHERE task=7').fetchone()[0], 'uncertain')
                self.assertEqual(self.harness_failure_loop(True, count=3)[0], [])
                self.assertEqual(self.tasks.row(8)['used'], 0)
        print('Verified: a runner that cannot prove its process tree ended still stops all dispatch until local reconciliation.')

    def test_exit_after_proven_termination_records_failure_not_uncertainty(self):
        self.add(7); self.add(8)
        polls = [0]
        def poll(cursor, seconds):
            polls[0] += 1
            return dict(items=[], nextCursor=cursor)
        original = self.board.assignment
        def revoked(task):
            # Authority disappears after dispatch, so the listener exits and kills the run.
            message = original(task)
            if task == 7 and polls[0] >= 2:
                message['givesWork'] = False
            return message
        self.board.assignment = revoked
        with self.assertRaises(ListenerError):
            self.harness_failure_loop(True, {7: 'running'}, count=8, poll=poll)
        self.assertEqual(self.store.db.execute('SELECT state FROM task_attempts WHERE task=7').fetchone()[0], 'failed')
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        self.board.assignment = original
        self.restart()
        self.assertEqual(self.harness_failure_loop(True, count=4)[0], [8])
        print('Verified: a listener exit that provably ended its run records a task-local failure, so a restart can serve unrelated work.')

    def test_brief_board_outage_does_not_kill_the_running_turn(self):
        self.add(7)
        polls = [0]
        def poll(cursor, seconds):
            polls[0] += 1
            if polls[0] == 2:
                raise BoardUnavailable(503, None)
            return dict(items=[], nextCursor=cursor)
        calls, closes = self.harness_failure_loop(True, {7: 'completed'}, count=6, poll=poll)
        self.assertEqual(calls, [7])
        self.assertEqual(self.tasks.row(7)['state'], 'review')
        self.assertEqual(self.store.db.execute('SELECT state FROM task_attempts WHERE task=7').fetchone()[0], 'finished')
        print('Verified: a board outage shorter than the grace period leaves the running turn intact.')

    def test_board_outage_past_the_grace_period_still_stops_the_run(self):
        self.add(7)
        polls = [0]
        def poll(cursor, seconds):
            polls[0] += 1
            if polls[0] >= 2:
                raise BoardUnavailable(503, None)
            return dict(items=[], nextCursor=cursor)
        with patch.dict(run.__globals__['run_tasks'].__globals__, ACTIVE_BOARD_GRACE_SECONDS=0):
            with self.assertRaises(ListenerError):
                self.harness_failure_loop(True, {7: 'running'}, count=50, poll=poll)
        self.assertEqual(self.tasks.row(7)['state'], 'quarantined')
        print('Verified: an outage longer than the grace period still stops the unverifiable run.')

    def test_listening_worker_waits_out_a_retryable_report_failure(self):
        self.enable_reports()
        self.add(7)
        polls, sent = [0], []
        failures = [BoardUnavailable(503, None)]
        def request(path, payload, **kw):
            if path != '/messages':
                return {}
            if failures:
                raise failures.pop()
            sent.append(payload)
            return {'id': 100 + len(sent)}
        self.board.request = request
        def poll(cursor, seconds):
            polls[0] += 1
            time.sleep(0.05)
            return dict(items=[], nextCursor=cursor)
        self.board.poll = poll
        class Runner:
            permission_requested = False
            def start(inner, message, attempt, saved): return 'thread', attempt
            def status(inner):
                inner.answer = json.dumps({'outcome': 'complete'})
                return 'completed'
            def close(inner): return True
        run(self.cfg, self.store, self.board, 60, execute=True, runner_factory=lambda cfg: Runner(),
            stop=lambda: bool(sent) or polls[0] > 200, stay_listening=True)
        self.assertEqual(len(sent), 1)
        self.assertEqual(self.store.reports_pending(), 0)
        print('Verified: a listening worker retries its frozen report after the stored deadline instead of exiting.')


    def test_retained_expired_assignment_is_renewed_without_claim_or_budget_reset(self):
        self.enable_auto(); self.add(7)
        self.store.db.execute('DELETE FROM task_work');self.store.db.commit()
        self.messages[7].update(assignment_live=False,assignment_owned=True)
        self.messages[7]['authorized_task'].update(state='open',storedState='claimed')
        def renew(task, action):
            self.assertEqual(action,'heartbeat')
            self.messages[task]['assignment_live']=True
            self.messages[task]['authorized_task']['state']='claimed'
        self.board.task_action=renew
        self.tasks.refresh_queue(self.board)
        self.assertEqual(self.tasks.row(7)['state'],'ready')
        self.assertEqual(self.tasks.row(7)['epoch'],7)
        self.assertEqual(self.tasks.row(7)['used'],0)
        print('Verified: expired retained assignments renew through holder heartbeat, preserving assigner and counters.')

    def test_transient_block_on_queued_work_does_not_turn_into_permanent_refusal(self):
        self.enable_auto(); self.add(7);self.add(8)
        self.messages[7]['authorized_task']['blockedBy']=[9]
        self.tasks.defer_or_refuse(self.board,self.tasks.row(7))
        self.assertEqual(self.tasks.row(7)['state'],'blocked')
        self.assertEqual(self.tasks.next()['task'],8)
        self.messages[7]['authorized_task']['blockedBy']=[]
        self.tasks.refresh_queue(self.board)
        self.assertEqual(self.tasks.row(7)['state'],'ready')
        self.messages[7]['givesWork']=False
        self.tasks.defer_or_refuse(self.board,self.tasks.row(7))
        self.assertEqual(self.tasks.row(7)['state'],'refused')
        print('Verified: temporary blocking is reversible, while authorization loss remains a refusal.')


if __name__ == '__main__':
    unittest.main()
