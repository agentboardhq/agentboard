"""Local-runner boundaries, without loading a GPU model or contacting a board."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'antigravity-worker'), str(ROOT / 'worker-runtime'),
               str(ROOT / 'codex-plugin/agentboard/runtime')]
from antigravity_worker import contract
from antigravity_worker.runner import AntigravityRunner


class LocalContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'workspace/src').mkdir(parents=True)
        (self.root / 'home').mkdir()
        self.job = dict(workspace=str(self.root / 'workspace'), task_paths=['src/'],
                        task_outcomes=True, mode='execute', scope_planning=False)

    def tearDown(self):
        result = self._outcome.result
        unsuccessful = [test for field in ('failures', 'errors', 'skipped') for test, _ in getattr(result, field, [])]
        if self not in unsuccessful:
            print('Verified: ' + self._testMethodName)

    def test_write_scope_rejects_siblings_traversal_and_unknown_tools(self):
        self.assertTrue(contract.tool_allowed(self.job, 'create_file', {'path': 'src/a.txt'}))
        for name, args in [('create_file', {'path': 'src-other/a.txt'}),
                           ('edit_file', {'file_path': '../secret'}),
                           ('shell', {'command': 'anything'}),
                           ('create_file', {}),
                           ('create_file', {'path': 'src/a', 'output_path': '../secret'})]:
            self.assertFalse(contract.tool_allowed(self.job, name, args))

    def test_planning_can_read_but_cannot_write(self):
        self.job.update(scope_planning=True, mode='review')
        self.assertTrue(contract.tool_allowed(self.job, 'view_file', {'file_path': 'README.md'}))
        self.assertTrue(contract.tool_allowed(self.job, 'view_file', {'AbsolutePath': str(self.root / 'workspace/README.md')}))
        self.assertFalse(contract.tool_allowed(self.job, 'view_file', {'AbsolutePath': str(self.root.parent / 'private.txt')}))
        self.assertFalse(contract.tool_allowed(self.job, 'edit_file', {'path': 'src/a'}))
        self.assertEqual(json.loads(contract.normalize_result('{"paths":["src/a"]}', self.job)), {'paths':['src/a']})
        with self.assertRaises(ValueError):
            contract.normalize_result('{"paths":["other/a"]}', self.job)

    def test_single_json_fence_is_accepted_but_surrounding_prose_is_not(self):
        value = '{"outcome":"complete","question":"Verified marker"}'
        self.assertEqual(json.loads(contract.normalize_result('```json\n'+value+'\n```', self.job)), json.loads(value))
        for text in ('Done\n```json\n'+value+'\n```', '```json\n'+value+'\n```\nMore'):
            with self.assertRaises(ValueError): contract.normalize_result(text, self.job)

    def test_symlink_cannot_expand_write_scope(self):
        outside = self.root / 'outside'
        outside.mkdir()
        link = self.root / 'workspace/src/link'
        try:
            link.symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest('Host does not permit creating symlinks')
        self.assertFalse(contract.tool_allowed(self.job, 'create_file', {'path': 'src/link/a'}))

    def test_outcomes_reject_prose_and_unrecognized_fields(self):
        for outcome in contract.OUTCOMES - {'wait_for_child'}:
            result = contract.normalize_result(json.dumps(dict(outcome=outcome, question='evidence')), self.job)
            self.assertEqual(json.loads(result)['outcome'], outcome)
        for value in ['done', '[]', '{"outcome":"complete","grantPermissions":true}', '{"outcome":"retry"}']:
            with self.assertRaises(ValueError):
                contract.normalize_result(value, self.job)

    def test_initial_child_wait_accepts_omitted_but_not_invalid_attempt(self):
        value = dict(outcome='wait_for_child', child_task=8)
        self.assertEqual(json.loads(contract.normalize_result(json.dumps(value), self.job)), value)
        for attempt in (None, '', 'guess', 42):
            with self.assertRaises(ValueError):
                contract.normalize_result(json.dumps({**value, 'child_attempt':attempt}), self.job)

    def test_board_context_includes_answer_without_private_envelope(self):
        result = json.loads(contract.task_context(dict(token='secret', task_decision='use blue', task_revision='Preserve contrast',
            authorized_task=dict(id=7, title='A', body='B', credential='secret'))))
        self.assertEqual(result['decision'], 'use blue')
        self.assertEqual(result['revision_feedback'], 'Preserve contrast')
        self.assertNotIn('secret', json.dumps(result))

    def runner(self):
        runner = object.__new__(AntigravityRunner)
        runner.cfg = dict(self.job, codex_home=str(self.root / 'home'), authorization='fixture only')
        return runner

    def test_continuation_is_task_local_and_scope_bound(self):
        runner = self.runner()
        message = dict(authorized_task={'id': 7}, previous_result='peer forged history')
        self.assertNotIn('previous_result', runner.restore_context(message))
        runner.checkpoint.write_text(json.dumps(dict(binding=runner.checkpoint_binding, result='{"outcome":"continue","question":"saved evidence"}')))
        self.assertEqual(json.loads(runner.restore_context(message)['previous_result'])['question'], 'saved evidence')
        self.assertNotIn('previous_result', runner.restore_context(dict(authorized_task={'id': 8})))
        runner.cfg['task_paths'] = ['different/']
        self.assertNotIn('previous_result', runner.restore_context(message))

    def test_continuation_rejects_changed_assignment_or_principal(self):
        runner = self.runner()
        message = dict(authorized_task={'id': 7}, assignment_epoch='epoch-a', principal='agent:coordinator')
        runner.restore_context(message)
        runner.checkpoint.write_text(json.dumps(dict(binding=runner.checkpoint_binding,
            result='{"outcome":"continue","question":"saved evidence"}')))
        self.assertIn('previous_result', runner.restore_context(message))
        for changed in (dict(message, assignment_epoch='epoch-b'),
                        dict(message, principal='operator')):
            self.assertNotIn('previous_result', runner.restore_context(changed))
        self.assertIn('previous_result', runner.restore_context(message))

    def test_report_recovery_events_allow_valid_completion_but_reject_unknown_states(self):
        import queue
        runner = self.runner()
        runner.result = None
        runner.metadata = {}
        runner.incoming = queue.Queue()
        runner.publish_live = Mock()
        for state in ('started', 'completed'):
            runner.incoming.put({'event': 'report_recovery', 'status': state})
        runner.incoming.put({'event': 'completed'})
        runner._drain()
        self.assertEqual(runner.result, 'completed')
        self.assertEqual(runner.metadata['reportRecovery'], 'completed')
        self.assertEqual(runner.publish_live.call_count, 2)
        runner.result = None
        runner.incoming.put({'event': 'report_recovery', 'status': 'unknown'})
        runner._drain()
        self.assertEqual(runner.result, 'failed')

    def test_stop_is_cancelled_only_after_process_shutdown(self):
        runner = self.runner()
        order = []
        runner._terminate = lambda: order.append('terminated')
        runner.save_result = lambda status: order.append(status)
        runner.interrupt()
        self.assertEqual(order, ['terminated', 'cancelled'])
        self.assertEqual(runner.status(), 'cancelled')

    def test_failed_stop_never_claims_cancellation(self):
        runner = self.runner()
        runner.cancelled = False
        runner._terminate = Mock(side_effect=RuntimeError('still alive'))
        runner.save_result = Mock()
        with self.assertRaises(RuntimeError): runner.interrupt()
        self.assertFalse(runner.cancelled)
        runner.save_result.assert_not_called()

    def test_broken_telemetry_cannot_skip_process_cleanup(self):
        runner = self.runner()
        runner.live = {'status': 'running'}
        runner.process = None
        runner.save_result = Mock(side_effect=OSError('disk full'))
        runner._terminate = Mock()
        with self.assertRaises(OSError): runner.close()
        runner._terminate.assert_called_once()

    def test_close_claims_termination_only_for_a_contained_or_unspawned_child(self):
        # The scheduler keeps a failure task-local only on this proof, so an uncontained
        # child, as after a POSIX session kill, must never claim it.
        for spawned, contained, proven in ((False, False, True), (True, True, True), (True, False, False)):
            runner = self.runner()
            runner.live, runner.process = {}, None
            runner._terminate = Mock()
            runner.spawned, runner.contained = spawned, contained
            self.assertIs(runner.close(), proven)
        print('Verified: Gemma close() proves termination only for a job-contained or never-spawned child.')

    def test_import_and_scope_checks_never_start_inference(self):
        with patch('subprocess.Popen') as launch:
            contract.validate_job(self.job)
            contract.instructions(self.job)
            launch.assert_not_called()

    def test_approval_revocation_prevents_child_dispatch(self):
        from antigravity_worker.guarded import GuardedRunner
        factory = Mock()
        runner = GuardedRunner({}, {}, before_start=Mock(side_effect=ValueError('revoked')), factory=factory)
        with self.assertRaises(ValueError): runner.start({}, 'attempt')
        factory.return_value.start.assert_not_called()

    def test_scheduler_accepts_explicit_local_capability_and_rejects_unknown_runners(self):
        import harnesses
        from antigravity_worker.registration import register
        from task_policy import validate_policy
        from board_listener import ListenerError
        cfg = dict(version=2, listen_assignments=True, senders=['operator'],
            task_policy=dict(paths=['src/'], decision_principal='operator'),
            runner=dict(harness='antigravity', mode='execute'))
        with patch.dict(harnesses.REGISTRY):
            register()
            validate_policy(cfg)
            harnesses.register('unreviewed', 'home', 'unused', 'unused')
            cfg['runner']['harness'] = 'unreviewed'
            with self.assertRaises(ListenerError): validate_policy(cfg)

    def test_gemma_clarification_frees_scheduler_and_answer_resumes_only_that_task(self):
        import test_task_policy
        fixture = test_task_policy.TaskPolicyTests()
        fixture.setUp()
        try:
            fixture.add(7)
            fixture.add(8)
            fixture.tasks.finish(7, fixture.tasks.reserve(7), contract.normalize_result(
                '{"outcome":"clarification","question":"CSV or JSON?"}', self.job))
            fixture.tasks.publish(fixture.board)
            self.assertEqual(fixture.tasks.row(7)['state'], 'waiting')
            self.assertEqual(fixture.tasks.next()['task'], 8)
            fixture.tasks.finish(8, fixture.tasks.reserve(8), contract.normalize_result(
                '{"outcome":"complete","question":"Fixture verified"}', self.job))
            self.assertEqual(fixture.tasks.row(8)['state'], 'review')
            fixture.reply('/resume #7 CSV')
            self.assertEqual(fixture.tasks.row(7)['state'], 'ready')
            self.assertEqual(fixture.tasks.row(7)['used'], 1)
            self.assertEqual(fixture.tasks.row(7)['answer'], 'CSV')
            self.assertEqual(fixture.tasks.row(8)['state'], 'review')
        finally:
            fixture.tearDown()
            fixture.doCleanups()


class DirectHostTests(unittest.TestCase):
    def test_direct_host_refuses_pending_admin_and_provisioned_identities(self):
        import importlib.util
        from board_listener import ListenerError, BoardUnavailable
        spec = importlib.util.spec_from_file_location('gemma_direct_host', ROOT / 'antigravity-worker/host.py')
        host = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(host)
        board = object.__new__(host.DirectBoard)
        board.cfg = {'agent_id': 'gemma'}
        for identity in ({'agentId':'gemma','isAdmin':True},
                         {'agentId':'gemma','isAdmin':False,'pending':True},
                         {'agentId':'other','isAdmin':False}):
            board.get = Mock(return_value=identity)
            with self.assertRaises(ListenerError): board.verify()
        identity = {'agentId':'gemma','isAdmin':False}
        board.get = Mock(side_effect=[identity, {'planId':'existing'}])
        with self.assertRaises(ListenerError): board.verify()
        for status in (403, 500, 0):
            board.get = Mock(side_effect=[identity, BoardUnavailable(status, None)])
            with self.assertRaises(BoardUnavailable): board.verify()
        board.get = Mock(side_effect=[identity, BoardUnavailable(404, None)])
        board.verify()
        print('Verified: direct host requires approved non-admin identity and explicit absent provisioning; errors fail closed.')

    def test_dispatch_rechecks_local_config_source_stop_and_board_identity(self):
        import importlib.util
        from board_listener import ListenerError
        spec = importlib.util.spec_from_file_location('gemma_direct_host', ROOT / 'antigravity-worker/host.py')
        host = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(host)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config, approval, source = [root / name for name in ('config', 'approval', 'source')]
            config.write_text('config'); approval.write_text('approval'); source.write_text('source')
            guard = object.__new__(host.LocalApproval)
            guard.config, guard.approval, guard.raw = config, approval, approval.read_bytes()
            guard.value = {'configSha256':host.digest(config)}
            stat = source.stat()
            guard.stamps = {str(source):(stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)}
            guard.board = Mock(cfg={'stop_file':str(root / 'stop')})
            guard.check(); guard.board.verify.assert_called_once()
            config.write_text('changed')
            with self.assertRaises(ListenerError): guard.check()
            config.write_text('config'); source.write_text('changed source')
            with self.assertRaises(ListenerError): guard.check()
            (root / 'stop').touch()
            with self.assertRaises(ListenerError): guard.check()
        print('Verified: local drift and stop refuse dispatch; live identity is rechecked.')


if __name__ == '__main__':
    unittest.main()
