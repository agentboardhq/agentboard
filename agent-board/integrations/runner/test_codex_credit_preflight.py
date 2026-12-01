"""No provider connection or model invocation: exercise the exact read RPC contract."""
import copy
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, patch, MagicMock
import sqlite3
import json
import time

path = Path(__file__).resolve().parents[1] / 'codex-plugin/agentboard/runtime/credit_policy.py'
spec = importlib.util.spec_from_file_location('credit_policy_under_test', path)
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)


class CreditPreflightTests(unittest.TestCase):
    def setUp(self):
        self.account = {'type': 'chatgpt', 'email': 'fixture@example.invalid', 'planType': 'plus'}
        self.result = {'ordinaryUsageAllowed': True, 'rateLimits': {
            'credits': {'hasCredits': False, 'unlimited': False, 'balance': '0.00'},
            'primary': {'usedPercent': 12, 'windowDurationMins': 300, 'resetsAt': 2000}}}
        self.calls = []
        self.after = self.account

    def request(self, method, params):
        self.calls.append((method, params))
        if method == 'account/rateLimits/read':
            return self.result
        self.assertEqual((method, params), ('account/read', {'refreshToken': False}))
        return {'account': self.account if len(self.calls) == 1 else self.after}

    def check(self):
        self.calls = []
        return policy.require_included_usage(self.request, now=1000)

    def test_only_read_rpcs_and_no_account_data_returned(self):
        self.assertIsNone(self.check())
        self.assertEqual([c[0] for c in self.calls],
                         ['account/read', 'account/rateLimits/read', 'account/read'])
        print('Verified: eligibility uses only three read RPCs and returns no account identity.')

    def test_percentage_never_substitutes_for_explicit_included_usage_permission(self):
        for allowed in (None, False, 1, 'true'):
            self.result['ordinaryUsageAllowed'] = allowed
            with self.subTest(allowed=allowed), self.assertRaises(policy.CreditPolicyError): self.check()
        print('Verified: an available percentage cannot grant included-usage permission.')

    def test_credit_availability_unknown_and_contradictory_balances_are_refused(self):
        for credits in (None, {}, {'hasCredits': False},
                        {'hasCredits': True, 'unlimited': False},
                        {'hasCredits': False, 'unlimited': True},
                        *({'hasCredits': False, 'unlimited': False, 'balance': b}
                          for b in ('1', '-1', 'NaN', 'Infinity', 'unknown'))):
            self.result['rateLimits']['credits'] = credits
            with self.subTest(credits=credits), self.assertRaises(policy.CreditPolicyError): self.check()
        print('Verified: credit-backed, unknown and contradictory states refuse work.')

    def test_every_bucket_and_window_is_checked_without_guessing_model_mapping(self):
        good = copy.deepcopy(self.result['rateLimits'])
        for field, value in (('usedPercent', 100), ('usedPercent', -1), ('usedPercent', True),
                             ('usedPercent', float('nan')), ('resetsAt', 1000),
                             ('resetsAt', None), ('windowDurationMins', 0)):
            bad = copy.deepcopy(good)
            bad['primary'][field] = value
            self.result['rateLimitsByLimitId'] = {'other-model': bad}
            with self.subTest(field=field, value=value), self.assertRaises(policy.CreditPolicyError): self.check()
        print('Verified: another quota bucket cannot hide exhausted or invalid windows.')

    def test_account_switch_and_non_chatgpt_billing_are_refused(self):
        self.after = dict(self.account, workspaceName='different')
        with self.assertRaises(policy.CreditPolicyError): self.check()
        for kind in ('apiKey', 'amazonBedrock', 'gcp'):
            self.account = {'type': kind}
            with self.subTest(kind=kind), self.assertRaises(policy.CreditPolicyError): self.check()
        print('Verified: account changes and alternate billing paths refuse work.')

    def test_provider_failure_does_not_leak_payload_in_error(self):
        def failure(*args): raise RuntimeError('SECRET_PROVIDER_PAYLOAD')
        with self.assertRaises(policy.CreditPolicyError) as raised:
            policy.require_included_usage(failure)
        self.assertNotIn('SECRET', str(raised.exception))
        print('Verified: provider failures expose no raw provider payload.')

    def test_denial_cooldown_survives_gate_recreation_but_permission_is_never_cached(self):
        values = {}
        store = Mock(db=sqlite3.connect(':memory:'))
        store.get.side_effect = values.get
        store.set.side_effect = values.__setitem__
        runner = Mock(request=self.request)
        runner.close.return_value = True
        factory = Mock(return_value=runner)
        clock = [1000]
        gate = lambda: policy.IncludedUsageGate(factory, {}, store, clock=lambda: clock[0])
        self.result['ordinaryUsageAllowed'] = False
        self.assertFalse(gate()())
        self.assertFalse(gate()())
        factory.assert_called_once()
        clock[0] += 61
        self.result['ordinaryUsageAllowed'] = True
        self.assertTrue(gate()())
        self.assertTrue(gate()())
        self.assertEqual(factory.call_count, 3)
        self.assertEqual(runner.close.call_count, 3)
        self.assertIsNone(json.loads(values['codex-included-usage'])['reason'])
        store.db.close()
        print('Verified: denied probes retry at most once per minute across restart; permissions are checked each time.')

    def test_unverified_probe_shutdown_cannot_grant_permission(self):
        store = Mock(db=sqlite3.connect(':memory:'))
        store.get.return_value = None
        runner = Mock(request=self.request)
        for closed in (False, None):
            runner.close.return_value = closed
            self.assertFalse(policy.IncludedUsageGate(lambda cfg: runner, {}, store, clock=lambda: 1000)())
        store.db.close()
        print('Verified: an unverified probe shutdown never grants dispatch eligibility.')

    def test_posix_direct_exit_is_valid_but_shutdown_uncertainty_survives_restart(self):
        values = {}
        store = Mock(db=sqlite3.connect(':memory:'))
        store.get.side_effect = values.get
        store.set.side_effect = values.__setitem__
        runner = Mock(request=self.request)
        runner.close.return_value = False
        runner.process.poll.return_value = 0
        factory = Mock(return_value=runner)
        self.assertTrue(policy.IncludedUsageGate(factory, {}, store, clock=lambda: 1000)())
        runner.process.poll.return_value = None
        self.assertFalse(policy.IncludedUsageGate(factory, {}, store, clock=lambda: 1001)())
        self.assertFalse(policy.IncludedUsageGate(factory, {}, store, clock=lambda: 3000)())
        self.assertEqual(factory.call_count, 2)
        self.assertTrue(json.loads(values['codex-included-usage'])['shutdownUncertain'])
        store.db.close()
        print('Verified: POSIX probe exit permits eligibility; uncertain shutdown latches across restart without new probes.')

    def test_cli_wires_harness_gate_for_execution_but_dry_run_never_probes(self):
        from board_listener import main
        import sys
        cfg = {'runner': {}, 'state_file': 'fixture'}
        factory = Mock()
        gate = Mock(return_value=True)
        factory.dispatch_gate.return_value = gate
        store = Mock()
        run = Mock(return_value={})
        substitutions = dict(load_config=lambda path: cfg, load_credential=Mock(),
                             exclusive_lock=MagicMock(), Store=Mock(return_value=store),
                             Board=Mock(), load_runner_factory=Mock(return_value=factory), run=run)
        for execute in (False, True):
            factory.dispatch_gate.reset_mock()
            with patch.dict(main.__globals__, substitutions), patch.object(sys, 'argv',
                    ['listener', '--config', 'fixture'] + (['--execute'] if execute else [])):
                self.assertEqual(main(), 0)
            self.assertIs(run.call_args.kwargs['dispatch_preflight'], gate if execute else None)
            if execute: factory.dispatch_gate.assert_called_once_with(cfg['runner'], store)
            else: factory.dispatch_gate.assert_not_called()
        print('Verified: CLI execution installs the harness gate; dry-run intake makes no account probe.')

    def test_slow_failure_waits_a_full_minute_after_probe_finishes(self):
        values = {}
        store = Mock(db=sqlite3.connect(':memory:'))
        store.get.side_effect = values.get
        store.set.side_effect = values.__setitem__
        clock = [1000]
        def fail(cfg):
            clock[0] += 90
            raise RuntimeError('private')
        factory = Mock(side_effect=fail)
        gate = policy.IncludedUsageGate(factory, {}, store, clock=lambda: clock[0])
        self.assertFalse(gate())
        self.assertEqual(json.loads(values['codex-included-usage'])['retryAt'], 1150)
        self.assertFalse(gate())
        factory.assert_called_once()
        store.db.close()
        print('Verified: slow failures wait a full minute after cleanup, not after launch.')

    def test_actual_runner_rechecks_reused_process_before_starting_another_turn(self):
        from codex_runner import CodexRunner
        runner = CodexRunner.__new__(CodexRunner)
        runner.cfg = {'mode': 'review', 'workspace': '.', 'authorization': 'Synthetic review.'}
        runner.thread = None
        runner.events = []
        runner.publish_live = Mock()
        calls = []
        self.result['rateLimits']['primary']['resetsAt'] = int(time.time()) + 300
        def request(method, params):
            calls.append(method)
            if method == 'account/read': return {'account': self.account}
            if method == 'account/rateLimits/read': return self.result
            if method in ('thread/start', 'thread/resume'): return {'thread': {'id': 'thread'}}
            if method == 'turn/start': return {'turn': {'id': 'turn'}}
            self.fail('Unexpected RPC')
        runner.request = request
        runner.start({'id': 1, 'body': 'Synthetic'}, 'one')
        self.result['rateLimits']['credits']['hasCredits'] = True
        with self.assertRaises(RuntimeError): runner.start({'id': 2, 'body': 'Synthetic'}, 'two')
        self.assertEqual(calls.count('turn/start'), 1)
        self.assertEqual(calls.count('thread/resume'), 0)
        self.assertEqual(calls.count('account/rateLimits/read'), 2)
        print('Verified: the actual reused runner rechecks eligibility and starts no new thread or turn after credit availability changes.')


if __name__ == '__main__': unittest.main()
