import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from board_listener import (CAPACITY_PROVIDER_VERSION, WORK_GIVER_POLICY_VERSION, BoardUnavailable, ListenerError,
                            Store, run)


class CapacityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.cfg = dict(version=2, board_url='http://localhost:8080', board_id='capacity',
            agent_id='worker', project='test', channel='test', senders=['agent:coordinator'],
            state_file=str(root/'state.sqlite3'), initial_cursor=0, token_env='TEST_TOKEN',
            credential_file=str(root/'credential.env'), stop_file=str(root/'stop'),
            lifetime_turn_limit=1, runner=dict(enabled=True, command=['unused'],
            workspace=str(root/'workspace'), max_turns=1, turn_timeout_seconds=60,
            mode='execute', authorization='Synthetic test only.', task_ids=[7],
            codex_home=str(root/'home')))
        self.store = Store(self.cfg)
        first = dict(id=1, channel='test', sender='coordinator', principal='agent:coordinator', givesWork=True, recipient='worker',
                     kind='handoff', body='Do #7')
        self.store.ingest(dict(items=[first, dict(first,id=2), dict(first,id=3)], nextCursor=3))
        self.store.update(1, 'completed', attempt='prior-attempt')
        self.clock = 0
        self.stopped = False
        self.board = Mock()
        self.board.poll.side_effect = self.poll
        self.board.fresh.side_effect = lambda id: dict(id=id, channel='test', sender='coordinator', principal='agent:coordinator', givesWork=True, recipient='worker', kind='handoff', body='Do #7')
        self.board.prepare_task.return_value = dict(id=7, channel='test', state='open')
        self.runner = Mock()
        self.runner.start.return_value = ('thread', 'turn')
        self.runner.status.return_value = 'completed'
        self.runner.metadata = None
        self.factory = Mock(return_value=self.runner)

    def tearDown(self):
        self.store.db.close()
        self.temp.cleanup()

    def poll(self, *args):
        self.clock += 1
        return dict(items=[], nextCursor=3)

    def invoke(self, provider=None, execute=True, preflight=None):
        with patch('board_listener.time.monotonic', side_effect=lambda:self.clock):
            return run(self.cfg, self.store, self.board, 5, execute, self.factory,
                       lambda:self.stopped, capacity_provider=provider, dispatch_preflight=preflight)

    def test_eligibility_never_replaces_exhausted_budget_or_allocates_denied_attempt(self):
        gate = Mock(return_value=True)
        self.invoke(preflight=gate)
        gate.assert_not_called()
        self.assert_untouched()
        self.clock = 0
        self.invoke(provider=Mock(return_value=True), preflight=Mock(return_value=False))
        self.assert_untouched()
        print('Verified: eligibility cannot override budget and refusal leaves attempts and claims untouched.')

    def assert_untouched(self):
        self.assertEqual(self.store.attempts(), 1)
        self.assertEqual(self.store.pending()['id'], 2)
        self.board.prepare_task.assert_not_called()
        self.factory.assert_not_called()

    def test_default_budget_survives_restart(self):
        self.store.db.close()
        self.store = Store(self.cfg)
        self.invoke()
        self.assert_untouched()
        print('Verified: default exhausted capacity survives restart without a bypass.')

    def test_explicit_provider_replaces_only_lifetime_gate_and_preserves_session_bound(self):
        binding = self.store.get('binding')
        provider = Mock(return_value=True)
        self.invoke(provider)
        provider.assert_called_once_with(json.loads(self.store.db.execute(
            'select payload from inbox where id=2').fetchone()[0]), attempts=1, lifetime_limit=1)
        self.runner.start.assert_called_once()
        self.assertEqual(self.store.attempts(), 2)
        self.assertEqual(self.store.pending()['id'], 3)
        self.assertEqual(self.store.get('binding'), binding)
        self.assertEqual(self.cfg['lifetime_turn_limit'], 1)
        self.store.db.close()
        self.store = Store(self.cfg)
        self.invoke()
        self.assertEqual(self.store.attempts(), 2)
        self.assertEqual(CAPACITY_PROVIDER_VERSION, 1)
        print('Verified: opt-in capacity preserves binding, historical attempts and one-turn session limit.')

    def test_denial_never_creates_an_attempt_or_claim(self):
        self.invoke(Mock(return_value=False))
        self.assert_untouched()
        print('Verified: denied advisory capacity leaves requests pending without claims.')

    def test_errors_and_non_boolean_results_fail_closed_without_leaking_details(self):
        for provider in (Mock(side_effect=RuntimeError('secret')), Mock(return_value=1),
                         Mock(return_value=None), Mock(return_value='true'), 42):
            with self.subTest(provider=provider):
                with self.assertRaises(ListenerError) as error:
                    self.invoke(provider)
                self.assertNotIn('secret', str(error.exception))
                self.assert_untouched()
                self.clock = 0
        print('Verified: provider faults and invalid values fail closed before attempt allocation.')

    def test_dry_run_and_other_denials_do_not_query_provider(self):
        provider = Mock(return_value=True)
        self.invoke(provider, execute=False)
        provider.assert_not_called()
        self.clock = 0
        self.cfg['runner']['max_turns'] = 0
        self.invoke(provider)
        provider.assert_not_called()
        self.cfg['runner']['max_turns'] = 1
        for gate in ('attention', 'reports_pending'):
            self.clock = 0
            with patch.object(self.store, gate, return_value=1):
                self.invoke(provider)
            provider.assert_not_called()
        self.assert_untouched()
        print('Verified: dry runs, session bounds, attention and unsent reports retain their gates.')

    def test_stop_or_deadline_during_provider_prevents_attempt(self):
        for reason in ('stop', 'deadline'):
            def provider(message, **kwargs):
                if reason == 'stop': self.stopped = True
                else: self.clock = 6
                return True
            self.invoke(provider)
            self.assert_untouched()
            self.stopped = False
            self.clock = 0
        print('Verified: slow advisory calls cannot dispatch after cancellation or deadline.')

    def test_provider_mutation_cannot_rewrite_dispatched_request(self):
        def provider(message, **kwargs):
            message['body'] = 'Mutated #999'
            message['sender'] = 'intruder'
            return True
        self.invoke(provider)
        actual = self.runner.start.call_args.args[0]
        self.assertEqual(actual['body'], 'Do #7')
        self.assertEqual(actual['sender'], 'coordinator')
        print('Verified: provider input is isolated from the persisted execution request.')

    def test_authoritative_runner_refusal_remains_attention_and_is_not_retried(self):
        self.runner.start.side_effect = RuntimeError('reservation refused')
        with self.assertRaises(ListenerError): self.invoke(Mock(return_value=True))
        self.assertEqual(self.store.attention(), 1)
        self.assertEqual(self.store.attempts(), 2)
        self.board.task_action.assert_called_once()
        self.clock = 0
        provider = Mock(return_value=True)
        self.invoke(provider)
        provider.assert_not_called()
        self.runner.start.assert_called_once()
        print('Verified: advisory approval cannot bypass a runner refusal or retry uncertain dispatch.')

    def test_stop_after_claim_releases_lease_without_starting_model(self):
        def prepare(message):
            self.stopped = True
            return dict(id=7)
        self.board.prepare_task.side_effect = prepare
        with self.assertRaises(ListenerError): self.invoke(Mock(return_value=True))
        self.runner.start.assert_not_called()
        self.board.task_action.assert_called_once()
        self.assertEqual(self.store.attention(), 1)
        print('Verified: cancellation during claim releases the lease and preserves conservative accounting.')


    # THE FINAL READ (#512 review ^1007). The early fresh read happens before claiming and constructing the
    # runner, both of which can wait on external systems. Each test changes the board's answer inside one of
    # those windows and requires that nothing starts, the claim is given back, and the attempt stays counted.
    def answers(self, *steps):
        # Only request 2 stays queued: a refused request lets the worker go on to the next one, which is
        # right, and would only blur which request a start belonged to.
        with self.store.db:
            self.store.db.execute('DELETE FROM inbox WHERE id=3')
        # fresh() answers in order; a step that is an exception is raised instead.
        allowed = lambda id: dict(id=id, channel='test', sender='coordinator', principal='agent:coordinator',
                                  givesWork=True, recipient='worker', kind='handoff', body='Do #7')
        queue = list(steps)
        def fresh(id):
            step = queue.pop(0) if queue else 'allowed'
            if isinstance(step, Exception):
                raise step
            if callable(step):
                return step(id)
            return allowed(id) if step == 'allowed' else dict(allowed(id), **step)
        self.board.fresh.side_effect = fresh

    def assert_not_started(self, status, released=True):
        self.runner.start.assert_not_called()
        row = self.store.db.execute('SELECT status, attempt FROM inbox WHERE id=2').fetchone()
        self.assertEqual(row['status'], status)
        self.assertIsNotNone(row['attempt'], 'the attempt stays counted')
        released_calls = [c for c in self.board.task_action.call_args_list if c.args[1] == 'release']
        self.assertEqual(len(released_calls), 1 if released else 0)

    def test_a_revocation_while_the_task_is_claimed_stops_the_start_and_gives_the_claim_back(self):
        self.answers('allowed', dict(givesWork=False))
        self.invoke(Mock(return_value=True))
        self.assert_not_started('refused')
        print('Verified: revoked during the claim -> refused on the final read, claim released, nothing started.')

    def test_a_revocation_while_the_runner_is_built_stops_the_start_too(self):
        flips = []
        def factory(cfg):
            flips.append(1)
            return self.runner
        self.factory.side_effect = factory
        self.answers('allowed', dict(principal='agent:stranger'))
        self.invoke(Mock(return_value=True))
        self.assertEqual(flips, [1], 'the runner was built, and the read after it still refused')
        self.assert_not_started('refused')
        print('Verified: host consent gone during runner construction -> refused before start.')

    def test_a_request_resolved_while_queued_is_never_claimed_or_started(self):
        self.answers(dict(resolvedAt='2026-10-07T22:00:00Z'))
        self.invoke(Mock(return_value=True))
        self.runner.start.assert_not_called()
        self.board.prepare_task.assert_not_called()
        row = self.store.db.execute('SELECT status, note, attempt FROM inbox WHERE id=2').fetchone()
        self.assertEqual((row['status'], row['attempt']), ('refused', None))
        self.assertIn('refused by request', row['note'])
        print('Verified: a request answered since it was queued is refused on the early read; no claim, no attempt.')

    def test_an_unreachable_final_read_starts_nothing_and_releases_the_claim(self):
        self.answers('allowed', BoardUnavailable(503, None))
        with self.assertRaises(ListenerError):
            self.invoke(Mock(return_value=True))
        self.assert_not_started('needs-attention')
        print('Verified: no final answer -> no start, claim released, request left for inspection.')

    def test_a_release_that_fails_after_a_refusal_is_never_reported_as_released(self):
        self.answers('allowed', dict(givesWork=False))
        releases = []
        def task_action(id, action, *args, **kwargs):
            if action == 'release':
                releases.append(id)
                raise BoardUnavailable(503, None)
        self.board.task_action.side_effect = task_action
        with self.assertRaises(ListenerError):
            self.invoke(Mock(return_value=True))
        self.runner.start.assert_not_called()
        row = self.store.db.execute('SELECT status, note, attempt FROM inbox WHERE id=2').fetchone()
        self.assertEqual(row['status'], 'needs-attention')
        self.assertIn('release of task #7 FAILED', row['note'])
        self.assertNotIn('claim released', row['note'])
        self.assertIsNotNone(row['attempt'])
        self.assertEqual(releases, [7, 7], 'released once on refusal, and tried again by the cleanup that kept its id')
        print('Verified: a failed release after a refusal stops the worker, says FAILED, and keeps the task for cleanup.')

    def test_a_deadline_that_passes_during_the_final_read_starts_nothing(self):
        def deadline_then_allow(id):
            self.clock += 1000
            return dict(id=id, channel='test', sender='coordinator', principal='agent:coordinator',
                        givesWork=True, recipient='worker', kind='handoff', body='Do #7')
        self.answers('allowed', deadline_then_allow)
        with self.assertRaises(ListenerError):
            self.invoke(Mock(return_value=True))
        self.assert_not_started('needs-attention')
        print('Verified: a deadline that expires during the final read prevents the start and releases the claim.')

    def test_a_stop_during_the_final_read_starts_nothing(self):
        def stop_then_allow(id):
            self.stopped = True
            return dict(id=id, channel='test', sender='coordinator', principal='agent:coordinator',
                        givesWork=True, recipient='worker', kind='handoff', body='Do #7')
        self.answers('allowed', stop_then_allow)
        with self.assertRaises(ListenerError):
            self.invoke(Mock(return_value=True))
        self.assert_not_started('needs-attention')
        print('Verified: a stop that lands during the final read prevents the start and releases the claim.')

    # A TURN IN FLIGHT (#816). Every test above ends before runner.start. Once a turn runs, three things can
    # end it early: the worker's own stop; a heartbeat the board refuses, which is the ONLY way a cancellation
    # or a takeover reaches a running worker, because nothing reads the task mid-turn; and a token the board
    # no longer accepts. The code path for all three is the one `finally`, and until now no test entered it
    # with a turn running. Each must close the runner, give the claim back, and leave the request for a
    # person -- never completed, never retried.
    def running(self, status=None):
        """Dispatch request 2 and keep it running; return what run() raised, or None."""
        with self.store.db:
            self.store.db.execute('DELETE FROM inbox WHERE id=3')
        self.runner.status.side_effect = status or (lambda: 'running')
        with patch('board_listener.time.monotonic', side_effect=lambda: self.clock):
            try:
                run(self.cfg, self.store, self.board, 100, True, self.factory, lambda: self.stopped,
                    capacity_provider=Mock(return_value=True))
            except (ListenerError, BoardUnavailable) as error:
                return error
        return None

    def assert_interrupted(self):
        self.runner.start.assert_called_once()
        self.runner.close.assert_called_once()
        row = self.store.db.execute('SELECT status, note, attempt FROM inbox WHERE id=2').fetchone()
        self.assertEqual(row['status'], 'needs-attention')
        self.assertIn('turn in flight', row['note'])
        self.assertIsNotNone(row['attempt'], 'the attempt stays counted')
        releases = [c.args[0] for c in self.board.task_action.call_args_list if c.args[1] == 'release']
        self.assertEqual(releases, [7])
        # And a second run starts nothing: the quarantine holds across invocations.
        self.clock = 0
        self.stopped = False
        self.runner.status.side_effect = lambda: 'running'
        self.invoke(Mock(return_value=True))
        self.runner.start.assert_called_once()

    def refuse_heartbeat(self, error):
        heartbeats = []
        def task_action(id, action, *args, **kwargs):
            if action == 'heartbeat':
                heartbeats.append(id)
                raise error
        self.board.task_action.side_effect = task_action
        return heartbeats

    def test_a_task_cancelled_mid_turn_ends_the_turn_through_the_refused_heartbeat(self):
        # The board answers a heartbeat on a task that is no longer claimed by this agent with 409
        # (TaskStore heartbeat requires state=claimed AND assignee=agent); Board.request maps any status
        # other than 401/403 to BoardUnavailable.
        heartbeats = self.refuse_heartbeat(BoardUnavailable(409, None))
        error = self.running()
        self.assertIsInstance(error, BoardUnavailable, 'the refusal surfaces; it is not swallowed as success')
        self.assertEqual(heartbeats, [7])
        self.assert_interrupted()
        print('Verified: a cancel or takeover reaches a running turn as a refused heartbeat; runner closed, '
              'claim released, request quarantined, nothing retried.')

    def test_a_token_revoked_mid_turn_ends_the_turn_and_never_completes_it(self):
        heartbeats = self.refuse_heartbeat(ListenerError('Board authentication/authorization failed.'))
        error = self.running()
        self.assertIsInstance(error, ListenerError)
        self.assertEqual(heartbeats, [7])
        self.assert_interrupted()
        print('Verified: a 401/403 mid-turn closes the runner and quarantines the request instead of completing it.')

    def test_a_stop_during_a_running_turn_closes_it_and_never_reports_it_completed(self):
        calls = []
        def status():
            calls.append(1)
            if len(calls) == 3:
                self.stopped = True
            return 'running'
        self.assertIsNone(self.running(status), 'a stop is an orderly end, not an error')
        self.assert_interrupted()
        print('Verified: a stop with a turn in flight closes the runner, releases the claim and quarantines the request.')

    # LOST RESPONSE AND RESTART (#816).
    def test_a_claim_whose_response_is_lost_starts_nothing_and_is_never_retried(self):
        # The claim may have landed on the board; the worker cannot know. It must not start, and must not
        # claim again on the next run. (It also does not release: it never learned the task id was held,
        # so a claim that did land lapses with its 120 s lease.)
        self.board.prepare_task.side_effect = BoardUnavailable(0, None)
        with self.assertRaises(ListenerError):
            self.invoke(Mock(return_value=True))
        self.factory.assert_not_called()
        row = self.store.db.execute('SELECT status, attempt FROM inbox WHERE id=2').fetchone()
        self.assertEqual(row['status'], 'needs-attention')
        self.assertIsNotNone(row['attempt'], 'the attempt stays counted')
        self.clock = 0
        self.invoke(Mock(return_value=True))
        self.board.prepare_task.assert_called_once()
        self.runner.start.assert_not_called()
        print('Verified: a lost claim response quarantines the request; no model start and no second claim.')

    def test_a_restart_after_a_crash_mid_dispatch_starts_no_other_request(self):
        # The existing crash test proves the interrupted row is not retried. This one proves the stronger
        # guarantee a worker host relies on: a fresh process, with capacity left and another request queued,
        # starts NOTHING until a person has looked at the uncertain one.
        self.cfg['lifetime_turn_limit'] = 5
        self.store.update(2, 'starting', attempt='crashed-attempt')
        self.store.db.close()
        self.store = Store(self.cfg)
        self.invoke()
        self.board.prepare_task.assert_not_called()
        self.factory.assert_not_called()
        self.assertEqual(self.store.db.execute('SELECT status FROM inbox WHERE id=2').fetchone()['status'],
                         'needs-attention')
        self.assertEqual(self.store.pending()['id'], 3)
        print('Verified: after a crash mid-dispatch a restarted worker starts no other request, capacity notwithstanding.')

    # THE CAPABILITY A HOST REQUIRES (#816). A host embedding this listener refuses to start unless
    # WORK_GIVER_POLICY_VERSION is one it knows, because a pre-#492 copy has the same functions and trusts
    # the sender label. So the number is pinned here to the behaviour it promises: the label alone is never
    # work, and an allowed request is read fresh before the claim and again after it, before the start.
    def test_work_giver_policy_version_one_means_principal_and_board_consent_checked_three_times(self):
        self.assertEqual(WORK_GIVER_POLICY_VERSION, 1)
        spoof = dict(id=4, channel='test', sender='coordinator', principal='operator', givesWork=True,
                     recipient='worker', kind='handoff', body='Do #7')
        self.store.ingest(dict(items=[spoof], nextCursor=4))
        def poll(*args):
            self.clock += 1
            return dict(items=[], nextCursor=4)
        self.board.poll.side_effect = poll
        self.assertEqual(tuple(self.store.db.execute('SELECT status, note FROM inbox WHERE id=4').fetchone()),
                         ('refused', 'refused by host'), 'the right label from the wrong principal is not work')
        with self.store.db:
            self.store.db.execute('DELETE FROM inbox WHERE id=3')
        order = []
        allowed = self.board.fresh.side_effect
        self.board.fresh.side_effect = lambda id: (order.append(('fresh', id)), allowed(id))[1]
        self.board.prepare_task.side_effect = lambda message: (order.append('claim'), dict(id=7, channel='test', state='open'))[1]
        self.runner.start.side_effect = lambda *args: (order.append('start'), ('thread', 'turn'))[1]
        self.invoke(Mock(return_value=True))
        self.assertEqual(order, [('fresh', 2), 'claim', ('fresh', 2), 'start'])
        print('Verified: policy v1 = a sender label is never work, and consent is re-read before the claim and before the start.')

if __name__ == '__main__':
    unittest.main()
