"""Supervisor guarantees: what is restarted, how often, and what is always left to the operator."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'worker-runtime')]
from board_listener import BoardUnavailable, ListenerError, exclusive_lock, exit_status
import supervisor
from supervisor import Supervisor, read_state

CRASH = 0xC0000409  # The status the litert native crash left behind on Windows.


class FakeHost:
    """A clock that only moves when the supervisor runs a child or sleeps."""
    def __init__(self, codes, ran=1, on_launch=None):
        self.codes, self.ran, self.on_launch = list(codes), ran, on_launch
        self.now, self.launches, self.waits = 1000.0, 0, []
        self.sleeping = None

    def clock(self):
        return self.now

    def launch(self, command):
        if self.sleeping is not None:
            self.waits.append(round(self.sleeping))
            self.sleeping = None
        self.launches += 1
        code = self.codes.pop(0)
        ran = self.ran(self.launches) if callable(self.ran) else self.ran
        self.now += ran
        if self.on_launch:
            self.on_launch(self.launches)
        return code

    def sleep(self, seconds):
        self.sleeping = (self.sleeping or 0) + seconds
        self.now += seconds


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.cfg = dict(version=2, task_policy=dict(paths=['src/'], decision_principal='operator'),
                        state_file=str(self.root / 'state.sqlite3'), stop_file=str(self.root / 'stop'))
        self.lines = []

    def supervisor(self, host, stop=lambda: False):
        return Supervisor(self.cfg, ['listener'], stop, launch=host.launch, clock=host.clock,
                          sleep=host.sleep, wall=lambda: 0, out=self.lines.append)

    def test_only_outages_and_crashes_are_restarted_never_an_operator_refusal(self):
        for codes, result, state in [([75, 75, 1], 1, 'needs-operator'), ([CRASH, 0], 0, 'finished'),
                                     ([2], 1, 'needs-operator'), ([0], 0, 'finished')]:
            with self.subTest(codes=codes):
                host = FakeHost(codes)
                self.assertEqual(self.supervisor(host).run(), result)
                self.assertEqual(host.launches, len(codes))
                self.assertEqual(read_state(self.cfg)['state'], state)
                self.assertEqual(read_state(self.cfg)['lastExit']['code'], codes[-1])
        print('Verified: board outages (75) and crashes are restarted; a refusal (1), a usage error (2) or a finished run is not.')

    def test_backoff_doubles_to_a_cap_and_resets_after_a_healthy_run(self):
        # Eleven outages; the tenth follows a run long enough to count as healthy.
        host = FakeHost([75] * 11 + [1], ran=lambda n: 700 if n == 10 else 1)
        self.assertEqual(self.supervisor(host).run(), 1)
        self.assertEqual(host.waits, [5, 10, 20, 40, 80, 160, 300, 300, 300, 5, 10])
        print('Verified: restarts wait 5s doubling to a 300s cap, and a run of ten minutes or more starts the backoff over.')

    def test_a_crash_loop_gives_up_but_spread_out_crashes_do_not(self):
        host = FakeHost([CRASH] * 6)
        self.assertEqual(self.supervisor(host).run(), 1)
        self.assertEqual(host.launches, supervisor.CRASH_LIMIT)
        self.assertEqual(read_state(self.cfg)['state'], 'gave-up')
        host = FakeHost([CRASH] * 6 + [1], ran=supervisor.CRASH_WINDOW)
        self.assertEqual(self.supervisor(host).run(), 1)
        self.assertEqual(host.launches, 7)
        self.assertEqual(read_state(self.cfg)['state'], 'needs-operator')
        print('Verified: five crashes within an hour stop the restarts; crashes an hour apart keep being restarted.')

    def test_a_requested_stop_is_never_restarted_or_reported_as_failure(self):
        stopped = []
        # The Gemma host exits 1 when it notices the stop file; that is a stop, not a refusal.
        host = FakeHost([1], on_launch=lambda n: stopped.append(True))
        self.assertEqual(self.supervisor(host, lambda: bool(stopped)).run(), 0)
        self.assertEqual((host.launches, read_state(self.cfg)['state']), (1, 'stopped'))
        stopped.clear()
        host = FakeHost([75, 75])
        original = host.sleep
        def sleep(seconds):
            original(seconds)
            stopped.append(True)
        host.sleep = sleep
        self.assertEqual(self.supervisor(host, lambda: bool(stopped)).run(), 0)
        self.assertEqual(host.launches, 1)
        print('Verified: a stop during a run or during the backoff wait ends supervision without another launch.')

    def test_only_task_policy_configurations_can_be_supervised(self):
        for cfg in (dict(self.cfg, task_policy=None), dict(self.cfg, version=1)):
            with self.assertRaises(ListenerError):
                Supervisor(cfg, ['listener'], lambda: False)
        print('Verified: a legacy listener, whose per-invocation turn limit a restart would reset, is refused.')

    def test_listener_exit_status_marks_only_board_outages_transient(self):
        for status in (0, 408, 429, 500, 503):
            self.assertEqual(exit_status(BoardUnavailable(status, None)), 75)
            wrapped = ListenerError('Board connection lost during task execution.')
            wrapped.__cause__ = BoardUnavailable(status, None)
            self.assertEqual(exit_status(wrapped), 75)
        for status in (400, 404, 409):
            self.assertEqual(exit_status(BoardUnavailable(status, None)), 1)
        try:
            try:
                raise BoardUnavailable(0, None)
            except BoardUnavailable:
                raise ListenerError('Final authorization read unavailable; nothing was dispatched.') from None
        except ListenerError as decided:
            self.assertEqual(exit_status(decided), 1)
        self.assertEqual(exit_status(ListenerError('Task policy changed.')), 1)
        print('Verified: only an unreachable or overloaded board is transient; a 4xx answer or a listener decision is not.')

    def test_supervised_process_restarts_after_an_outage_without_holding_the_state_lock(self):
        config = self.root / 'worker.json'
        import test_worker
        fixture = test_worker.WorkerTests()
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        cfg = fixture.cfg
        cfg.update(listen_assignments=True, task_policy=dict(paths=['src/'], decision_principal='operator'))
        cfg['senders'].append('operator')
        cfg['runner']['task_ids'] = []
        config.write_text(json.dumps(cfg), encoding='utf-8')
        runs = self.root / 'runs'
        # The child proves it can take the listener's own lock, then reports an outage once and a
        # refusal the second time, the way a listener would.
        child = (f'import sys; sys.path.insert(0, {str(ROOT / "worker-runtime")!r})\n'
                 'from pathlib import Path\nfrom board_listener import exclusive_lock\n'
                 f'with exclusive_lock({cfg["state_file"]!r}): pass\n'
                 f'runs = Path({str(runs)!r}); runs.write_text(runs.read_text() + "x" if runs.exists() else "x")\n'
                 'raise SystemExit(75 if len(runs.read_text()) == 1 else 1)\n')
        with patch.object(supervisor, 'FIRST_DELAY', 0):
            result = supervisor.main(['--config', str(config), '--', sys.executable, '-c', child])
        self.assertEqual(result, 1)
        self.assertEqual(runs.read_text(), 'xx')
        state = read_state(cfg)
        self.assertEqual((state['state'], state['restarts'], state['lastExit']['code']), ('needs-operator', 1, 1))
        with exclusive_lock(cfg['state_file'] + '.supervisor'):
            with self.assertRaises(ListenerError):
                supervisor.supervise(str(config), [sys.executable, '-c', 'pass'])
        print('Verified: a real child is restarted after exit 75, the listener lock stays free for it, and a second supervisor is refused.')

    def test_release_flattens_the_supervisor_into_the_plugin_runtime(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location('supervisor_release_builder', ROOT / 'plugin-distribution/build_release.py')
        builder = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(builder)
        catalog = builder.build(ROOT.parent, self.root / 'release')
        with zipfile.ZipFile(self.root / 'release' / (catalog['release'] + '.zip')) as archive:
            flattened = archive.read('integrations/codex-plugin/agentboard/runtime/supervisor.py')
        self.assertEqual(flattened, (ROOT / 'worker-runtime/supervisor.py').read_bytes())
        print('Verified: the released plugin carries the supervisor itself, not a shim reaching outside its cache.')

    def test_worker_cli_refuses_to_supervise_a_legacy_listener_and_starts_nothing(self):
        import test_worker
        fixture = test_worker.WorkerTests()
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        config = self.root / 'legacy.json'
        config.write_text(json.dumps(fixture.cfg), encoding='utf-8')
        result = subprocess.run([sys.executable, str(test_worker.PLUGIN / 'scripts/worker.py'), 'start', '--config',
                                 str(config), '--supervise', '--execute', '--stay-listening'],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('task-policy', json.loads(result.stdout)['error'])
        self.assertFalse((Path(fixture.cfg['state_file']).parent / 'worker.log').exists())
        print('Verified: start --supervise refuses a legacy configuration before launching anything.')


if __name__ == '__main__':
    unittest.main()
