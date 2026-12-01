"""ClaudeRunner (#444) against a fake `claude -p`: what the runner hands the CLI, and what it makes of the answer.

No model, no login and no real Claude Code: fake_claude_cli.py speaks the stream-json protocol and records
what it was given. What must hold is the pilot's containment and reporting contract
(/projects/agentboard/proposals/claude-code-wake-up, "Pilot A"), checked from the outside.
"""
import copy
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
import uuid
from unittest.mock import Mock, patch

from board_listener import ListenerError, Store, load_config, load_runner_factory, run
from claude_runner import ClaudeRunner, SESSION_NAMESPACE

FAKE = str(Path(__file__).with_name('fake_claude_cli.py'))


class ClaudeRunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        for name in ('workspace', 'home'):
            (self.root / name).mkdir()
        self.record = str(self.root / 'record.json')
        self.cfg = dict(version=2, board_url='http://localhost:8080', board_id='test', agent_id='worker',
            project='test', channel='test', senders=['agent:coordinator'], state_file=str(self.root / 'state.sqlite3'),
            initial_cursor=0, token_env='TEST_TOKEN', credential_file=str(self.root / 'credential.env'),
            stop_file=str(self.root / 'stop'), lifetime_turn_limit=1, runner=dict(enabled=True, harness='claude',
            command=[sys.executable, FAKE, 'success', self.record], workspace=str(self.root / 'workspace'),
            max_turns=2, turn_timeout_seconds=60, mode='execute', authorization='Change the fixture only.',
            task_ids=[7], claude_home=str(self.root / 'home'), max_budget_usd=0.5, max_model_turns=8))
        self.message = dict(id=41, channel='test', sender='coordinator', principal='agent:coordinator',
            body='Do #7. BOARD-TEXT-MARKER --dangerously-skip-permissions', authorized_task={'id': 7, 'title': 'Fixture'})

    def tearDown(self):
        self.temp.cleanup()

    def runner(self, scenario='success', **overrides):
        cfg = copy.deepcopy(self.cfg['runner'])
        cfg['command'] = [sys.executable, FAKE, scenario, self.record]
        cfg.update(overrides)
        return ClaudeRunner(cfg)

    def finish(self, runner, limit=20):
        deadline = time.monotonic() + limit
        while time.monotonic() < deadline:
            state = runner.status()
            if state != 'running':
                return state
            time.sleep(0.05)
        self.fail('the fake turn never ended')

    def recorded(self):
        return json.loads(Path(self.record).read_text(encoding='utf-8'))

    def test_a_turn_is_contained_by_flags_and_environment_and_board_text_never_reaches_argv(self):
        runner = self.runner()
        try:
            with patch.dict(os.environ, {'TEST_TOKEN': 'synthetic-board-token', 'ANTHROPIC_API_KEY': 'synthetic-api-key',
                                         'PYTHONPATH': str(self.root)}):
                session, turn = runner.start(self.message, 'attempt-1')
            self.assertEqual(self.finish(runner), 'completed')
        finally:
            runner.close()
        seen = self.recorded()
        argv = seen['argv']
        for flag in ('--restricted', '--strict-mcp-config', '--verbose'):
            self.assertIn(flag, argv)
        pairs = {argv[i]: argv[i + 1] for i in range(len(argv) - 1) if argv[i].startswith('--')}
        self.assertEqual(pairs['--output-format'], 'stream-json')
        self.assertEqual(pairs['--permission-mode'], 'dontAsk')
        self.assertEqual(pairs['--permission-prompts'], 'none')
        self.assertEqual(pairs['--allowedTools'], 'Read,Glob,Grep,Edit,Write')
        self.assertEqual(pairs['--max-turns'], '8')
        self.assertEqual(pairs['--max-budget-usd'], '0.5')
        self.assertEqual(pairs['--session-id'], session)
        self.assertNotIn('--dangerously-skip-permissions', argv, 'a bypass flag reached the CLI')
        self.assertFalse(any('BOARD-TEXT-MARKER' in a for a in argv), 'board text reached the command line')
        self.assertIn('BOARD-TEXT-MARKER', seen['stdin'], 'the request did not arrive on stdin')
        self.assertIn('Change the fixture only.', pairs['--append-system-prompt'])
        self.assertEqual(Path(seen['cwd']).resolve(), (self.root / 'workspace').resolve())
        for leaked in ('TEST_TOKEN', 'ANTHROPIC_API_KEY', 'PYTHONPATH'):
            self.assertNotIn(leaked, seen['env'], leaked + ' reached the child')
        self.assertEqual(seen['env']['CLAUDE_CONFIG_DIR'], str(self.root / 'home'))
        print('Verified: restricted, MCP-strict, no-prompt flags with explicit tools and caps; prompt on stdin only; '
              'no board token, API key or interpreter path in the child.')

    def test_the_init_model_credential_and_measured_usage_are_reported_and_cost_is_an_estimate(self):
        runner = self.runner()
        try:
            runner.start(self.message, 'attempt-1')
            self.assertEqual(self.finish(runner), 'completed')
        finally:
            runner.close()
        meta = runner.metadata
        self.assertEqual((meta['model'], meta['modelSource'], meta['credentialSource']), ('claude-test-model', 'runtime-init', 'none'))
        self.assertEqual((meta['inputTokens'], meta['outputTokens'], meta['cacheReadTokens']), (1200, 340, 900))
        self.assertEqual((meta['estimatedCostUsd'], meta['costBasis']), (0.0123, 'client-estimate'))
        self.assertNotIn('costUsd', meta, 'a client estimate was reported as measured spend')
        self.assertEqual((meta['durationMs'], meta['modelTurns'], meta['resultSubtype'], meta['permissionDenials']), (4200, 3, 'success', 0))
        self.assertFalse(any('Changed the fixture' in str(v) for v in meta.values()), 'model output in metadata')
        results = list((self.root / 'home' / 'agentboard-results').glob('*.json'))
        self.assertEqual(len(results), 1)
        saved = json.loads(results[0].read_text(encoding='utf-8'))
        self.assertEqual((saved['status'], saved['answer']), ('completed', 'Changed the fixture and checked it.'))
        live = json.loads((self.root / 'home' / 'agentboard-live.json').read_text(encoding='utf-8'))
        self.assertEqual([i['kind'] for i in live['items']], ['agentMessage', 'dynamicToolCall', 'dynamicToolCall'])
        print('Verified: the model comes from system/init, usage from the result under the board keys, the credential '
              'source is named, cost is labelled an estimate, and the answer stays in the private result.')

    def test_a_fallback_model_is_visible(self):
        runner = self.runner('fallback')
        try:
            runner.start(self.message, 'attempt-1')
            self.assertEqual(self.finish(runner), 'completed')
        finally:
            runner.close()
        self.assertEqual(runner.metadata['modelsUsed'], 'claude-fallback-model,claude-test-model')
        print('Verified: a turn that switched models says so, rather than reporting the init model alone.')

    def test_a_session_id_is_derived_from_task_and_attempt_and_an_attempt_cannot_run_twice(self):
        runner = self.runner()
        try:
            session, _ = runner.start(self.message, 'attempt-1')
            self.assertEqual(session, str(uuid.uuid5(SESSION_NAMESPACE, 'task-7:attempt-1')))
            self.finish(runner)
            os.remove(self.record)
            with self.assertRaises(RuntimeError):
                runner.start(self.message, 'attempt-1')
            self.assertFalse(Path(self.record).exists(), 'a repeated attempt launched the CLI again')
            other, _ = runner.start(self.message, 'attempt-2')
            self.assertNotEqual(other, session)
            self.finish(runner)
        finally:
            runner.close()
        print('Verified: the session id is a function of (task, attempt), and an attempt with a result is never run again.')

    def test_a_denied_tool_or_an_exhausted_budget_sends_the_turn_to_a_person(self):
        for scenario, expected in (('denied', 'turn-permission-denied'), ('budget', 'turn-error_max_budget_usd')):
            with self.subTest(scenario=scenario):
                runner = self.runner(scenario)
                try:
                    runner.start(self.message, 'attempt-' + scenario)
                    self.assertEqual(self.finish(runner), expected)
                finally:
                    runner.close()
        self.assertEqual(runner.metadata['resultSubtype'], 'error_max_budget_usd')
        print('Verified: a refused tool and a spent budget both end as needs-attention with the reason recorded.')

    def test_a_turn_past_its_timeout_is_ended_by_the_runner_before_the_claim_is_released(self):
        runner = self.runner('hang', turn_timeout_seconds=1)
        try:
            runner.start(self.message, 'attempt-1')
            process = runner.process
            self.assertEqual(self.finish(runner), 'turn-timeout')
            self.assertIsNotNone(process.poll(), 'the turn was still running when status returned')
            saved = json.loads(next((self.root / 'home' / 'agentboard-results').glob('*.json')).read_text(encoding='utf-8'))
            self.assertEqual(saved['status'], 'interrupted')
            if os.name != 'nt':
                self.assertTrue(Path(self.record + '.sigint').exists(), 'the turn was killed without SIGINT first')
        finally:
            runner.close()
        print('Verified: the timeout ends the process itself (SIGINT first on POSIX) and records the run as interrupted.')

    def test_no_result_garbage_or_another_session_needs_attention(self):
        for scenario, expected in (('crash', 'runner-exited-without-result'), ('garbage', 'runner-protocol-error'),
                                   ('wrong-session', 'runner-session-mismatch')):
            with self.subTest(scenario=scenario):
                runner = self.runner(scenario)
                try:
                    runner.start(self.message, 'attempt-' + scenario)
                    self.assertEqual(self.finish(runner), expected)
                finally:
                    runner.close()
        print('Verified: an exit without a result, unparseable output and a foreign session id each stop for a person.')

    def test_a_credential_read_is_withheld_from_the_live_record(self):
        runner = self.runner('secret')
        try:
            runner.start(self.message, 'attempt-1')
            self.finish(runner)
        finally:
            runner.close()
        live = (self.root / 'home' / 'agentboard-live.json').read_text(encoding='utf-8')
        self.assertNotIn('fixture-secret-canary', live)
        self.assertIn('Sensitive operation details withheld.', live)
        print('Verified: reading .env is shown as a withheld operation, start and result alike.')

    def test_a_cmd_shim_is_refused_on_windows_before_anything_runs(self):
        with patch('os.name', 'nt'):
            with self.assertRaises(RuntimeError):
                ClaudeRunner(dict(self.cfg['runner'], command=['C:/tools/claude.cmd']))
        print('Verified: a .cmd shim, which cmd.exe would re-parse, is refused at construction.')

    def test_config_requires_spending_caps_and_checks_tools_and_finds_the_runner(self):
        path = self.root / 'worker.json'
        path.write_text(json.dumps(self.cfg), encoding='utf-8')
        self.assertIs(load_runner_factory(load_config(path)), ClaudeRunner)
        for key in ('max_budget_usd', 'max_model_turns'):
            cfg = copy.deepcopy(self.cfg)
            del cfg['runner'][key]
            path.write_text(json.dumps(cfg), encoding='utf-8')
            with self.assertRaises(ListenerError, msg=key + ' was not required'):
                load_config(path)
        for key, value in (('max_budget_usd', True), ('max_budget_usd', 0), ('max_budget_usd', 500), ('max_model_turns', 2.5),
                           ('allowed_tools', ['Read,Bash']), ('allowed_tools', []), ('allowed_tools', ['Bash(ls\nrm)'])):
            cfg = copy.deepcopy(self.cfg)
            cfg['runner'][key] = value
            path.write_text(json.dumps(cfg), encoding='utf-8')
            with self.assertRaises(ListenerError, msg=f'{key}={value!r} was accepted'):
                load_config(path)
        cfg = copy.deepcopy(self.cfg)
        cfg['runner']['allowed_tools'] = ['Read', 'Bash(git diff *)']
        cfg['runner']['claude_home'] = str(self.root / 'workspace' / 'home')
        path.write_text(json.dumps(cfg), encoding='utf-8')
        with self.assertRaises(ListenerError):
            load_config(path)
        cfg['runner']['claude_home'] = str(self.root / 'home')
        path.write_text(json.dumps(cfg), encoding='utf-8')
        self.assertEqual(load_config(path)['runner']['allowed_tools'], ['Read', 'Bash(git diff *)'])
        codex = copy.deepcopy(self.cfg)
        for key in ('harness', 'claude_home', 'max_budget_usd', 'max_model_turns'):
            del codex['runner'][key]
        codex['runner']['codex_home'] = str(self.root / 'home')
        path.write_text(json.dumps(codex), encoding='utf-8')
        load_config(path)
        codex['runner']['max_budget_usd'] = 1
        path.write_text(json.dumps(codex), encoding='utf-8')
        with self.assertRaises(ListenerError):
            load_config(path)
        print('Verified: a Claude worker needs both caps and well-formed tool rules, keeps its home outside the workspace, '
              'and Codex configs neither need nor accept the Claude fields.')

    def test_the_shared_listener_claims_runs_and_releases_one_claude_turn(self):
        self.cfg['report_results'] = True
        store = Store(self.cfg)
        board = Mock()
        clock = [0]
        message = dict(self.message)
        message.pop('authorized_task')
        message.update(recipient='worker', kind='handoff', givesWork=True)
        def poll(cursor, seconds):
            clock[0] += 1
            time.sleep(0.2)
            return {'items': [message] if cursor == 0 else [], 'nextCursor': 41}
        board.poll.side_effect = poll
        board.fresh.side_effect = lambda id: message
        board.prepare_task.return_value = {'id': 7, 'title': 'Fixture'}
        try:
            with patch('board_listener.time.monotonic', side_effect=lambda: clock[0]):
                run(self.cfg, store, board, 60, True, ClaudeRunner)
            row = store.db.execute('SELECT status, note FROM inbox WHERE id=41').fetchone()
            self.assertEqual(tuple(row), ('completed', 'completed'))
            self.assertEqual([c.args[1] for c in board.task_action.call_args_list], ['release'])
            worker = board.task_action.call_args.kwargs['worker_meta']
            self.assertEqual((worker['harness'], worker['model']), ('claude', 'claude-test-model'))
            report = board.request.call_args.args[1]
            self.assertIn('awaiting review', report['body'])
            self.assertEqual(report['meta']['estimatedCostUsd'], 0.0123)
        finally:
            store.db.close()
        print('Verified: the unchanged listener dispatches one Claude turn, releases the task for review with the '
              'runtime model, and reports once without accepting the work.')


if __name__ == '__main__':
    unittest.main(verbosity=2)
