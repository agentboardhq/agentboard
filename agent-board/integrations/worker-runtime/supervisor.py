"""Bring a task-policy listener back after an outage or a crash; leave every other exit to the operator.

The listener says why it exited (board_listener.exit_status), so this decides from the status alone:

- 0: it was stopped or a bounded run finished. Nothing to do.
- 75: the board was unreachable or overloaded. Restart with backoff, for as long as it takes; an idle
  listener would have waited out the same outage without exiting.
- 1 or 2: the listener refused to continue, or was started wrongly. Restarting would repeat the same
  refusal, so the operator decides.
- anything else: the process died without deciding (a native crash, a kill). Restart, but only a few
  times an hour, because startup recovery marks an interrupted attempt uncertain and blocks dispatch
  until it is reviewed; a crash loop could only spend board requests, never turns.

Only task-policy configurations are accepted. There every counter lives in the journal and a restart
never resets one; a legacy listener's per-invocation max_turns would start again at each restart.
The supervisor never holds the listener's state lock, so `worker.py review-task` and the other local
controls work while it waits between runs.
"""
import argparse
import contextlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import signal
import subprocess
import time

from board_listener import EXIT_NEEDS_OPERATOR, EXIT_TRANSIENT, ListenerError, exclusive_lock, load_config


FIRST_DELAY, MAX_DELAY = 5, 300
# A run this long was healthy, so its exit begins a fresh backoff. Without a reset, one outage a day
# would leave every later restart waiting the full five minutes.
HEALTHY_SECONDS = 600
CRASH_LIMIT, CRASH_WINDOW = 5, 3600
SCHEMA_VERSION = 1


def classify(code):
    if code == 0:
        return 'finished'
    if code == EXIT_TRANSIENT:
        return 'transient'
    if code in (EXIT_NEEDS_OPERATOR, 2):
        return 'needs-operator'
    return 'crashed'


def state_path(cfg):
    return Path(cfg['state_file'] + '.supervisor.json')


def read_state(cfg):
    """The last recorded supervisor state, or None. Advisory: a pid in it is not proof of life."""
    try:
        value = json.loads(state_path(cfg).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) and value.get('schemaVersion') == SCHEMA_VERSION else None


def supervisor_running(cfg):
    try:
        with exclusive_lock(cfg['state_file'] + '.supervisor'):
            return False
    except ListenerError:
        return True


def require_task_policy(cfg):
    if cfg.get('version') != 2 or not cfg.get('task_policy'):
        raise ListenerError('Supervision requires a version-2 task-policy configuration; '
                            'elsewhere a restart would reset the per-invocation turn limit.')


def launch(command):
    flags = 0
    if os.name == 'nt':
        import ctypes
        # Without a console of our own (started detached or by pythonw), Windows would open a new
        # console window for every restarted child. With one, sharing it keeps Ctrl+C reaching both.
        if not ctypes.windll.kernel32.GetConsoleWindow():
            flags = subprocess.CREATE_NO_WINDOW
    return subprocess.call(command, stdin=subprocess.DEVNULL, creationflags=flags)


class Supervisor:
    def __init__(self, cfg, command, stop, *, launch=launch, clock=time.monotonic, sleep=time.sleep,
                 wall=time.time, out=None):
        require_task_policy(cfg)
        if not command:
            raise ListenerError('A listener command is required.')
        self.cfg, self.command, self.stop = cfg, list(command), stop
        self.launch, self.clock, self.sleep, self.wall = launch, clock, sleep, wall
        self.out = out or (lambda line: print(line, flush=True))
        self.restarts = 0

    def record(self, state, last=None, next_start=None):
        value = dict(schemaVersion=SCHEMA_VERSION, pid=os.getpid(), state=state, restarts=self.restarts,
                     lastExit=last, nextStartAt=next_start,
                     updatedAt=datetime.fromtimestamp(self.wall(), timezone.utc).isoformat().replace('+00:00', 'Z'))
        self.out(json.dumps({'supervisor': value}))
        path = state_path(self.cfg)
        pending = path.with_name(path.name + '.pending')
        try:
            pending.write_text(json.dumps(value), encoding='utf-8')
            pending.replace(path)
        except OSError:
            # The file only informs `worker.py status`; the log line above carries the same record.
            # Losing supervision because a reader held the file open would be the worse failure.
            pass

    def run(self):
        delay, crashes = FIRST_DELAY, []
        last = None
        while not self.stop():
            self.record('running', last)
            started = self.clock()
            code = self.launch(self.command)
            ran = self.clock() - started
            kind = classify(code)
            last = dict(code=code, kind=kind, ranSeconds=int(ran))
            # A stop can make the listener exit with any status (the Gemma host raises on it), so it
            # is read first: a requested stop is never reported as a failure, nor restarted.
            if self.stop():
                break
            if kind == 'finished':
                self.record('finished', last)
                return 0
            if kind == 'needs-operator':
                self.record('needs-operator', last)
                return 1
            if kind == 'crashed':
                now = self.clock()
                crashes = [t for t in crashes if now - t < CRASH_WINDOW] + [now]
                if len(crashes) >= CRASH_LIMIT:
                    self.record('gave-up', last)
                    return 1
            if ran >= HEALTHY_SECONDS:
                delay = FIRST_DELAY
            wait, delay = delay, min(MAX_DELAY, delay * 2)
            self.restarts += 1
            self.record('waiting', last, datetime.fromtimestamp(self.wall() + wait, timezone.utc)
                        .isoformat().replace('+00:00', 'Z'))
            until = self.clock() + wait
            while self.clock() < until and not self.stop():
                self.sleep(min(1, until - self.clock()))
        self.record('stopped', last)
        return 0


def supervise(config, command):
    """Run `command` under supervision for `config`; one supervisor per state file."""
    cfg = load_config(config)
    require_task_policy(cfg)
    stopping = False
    def interrupted(*unused):
        nonlocal stopping
        stopping = True
    with contextlib.ExitStack() as held:
        for number in (signal.SIGINT, signal.SIGTERM):
            held.callback(signal.signal, number, signal.signal(number, interrupted))
        try:
            held.enter_context(exclusive_lock(cfg['state_file'] + '.supervisor'))
        except ListenerError:
            raise ListenerError('Another supervisor already watches this worker.') from None
        return Supervisor(cfg, command, lambda: stopping or Path(cfg['stop_file']).exists()).run()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--config', required=True)
    parser.add_argument('command', nargs=argparse.REMAINDER,
                        help='The listener command after --, for example: -- python host.py --config ... --execute --stay-listening')
    args = parser.parse_args(argv)
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    try:
        return supervise(args.config, command)
    except (ListenerError, ValueError, OSError) as error:
        print(json.dumps({'error': str(error) if isinstance(error, ListenerError) else 'Supervisor setup failed.'}), flush=True)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
