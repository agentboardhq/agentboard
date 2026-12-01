"""Explicit local host for directly invited Gemma identities, not provisioned pilots."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'worker-runtime'), str(ROOT / 'codex-plugin/agentboard/runtime')]
import board_listener as listener
from antigravity_worker.registration import register
from antigravity_worker.guarded import GuardedRunner


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(8 * 1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


class DirectBoard(listener.Board):
    def verify(self):
        identity = self.get('/whoami')
        if (identity.get('agentId') != self.cfg['agent_id'] or identity.get('isAdmin') is not False
                or identity.get('pending', False) or identity.get('delegation') is not None):
            raise listener.ListenerError('Approved direct agent identity required.')
        # A provisioned identity must keep its plan/runtime-approval host. Only an
        # explicit absent enrollment permits this separately authorized local path.
        try:
            self.get('/provisioning/bootstrap')
        except listener.BoardUnavailable as error:
            if error.status == 404:
                return
            raise
        raise listener.ListenerError('Provisioned identity requires the provisioning host.')


class LocalApproval:
    def __init__(self, config, approval, board):
        self.config, self.approval, self.board = Path(config), Path(approval), board
        self.raw = self.approval.read_bytes()
        self.value = json.loads(self.raw)
        value = self.value
        if (set(value) != {'version', 'agentId', 'authorization', 'configSha256', 'runtime', 'files'}
                or value['version'] != 1 or value['agentId'] != board.cfg['agent_id']
                or value['authorization'] != board.cfg['runner']['authorization']
                or not value['authorization'] or not isinstance(value['files'], dict)):
            raise listener.ListenerError('Invalid explicit local approval.')
        workspace = Path(board.cfg['runner']['workspace']).resolve()
        required = {str(p.resolve()) for directory in [ROOT / 'antigravity-worker', ROOT / 'worker-runtime',
                     ROOT / 'codex-plugin/agentboard/runtime'] for p in directory.rglob('*.py')}
        required |= {str(Path(value['runtime'][key]).resolve()) for key in ('python', 'model_path')}
        if set(value['files']) != required or any(Path(p).resolve().is_relative_to(workspace) for p in required):
            raise listener.ListenerError('Approval must pin the complete runtime outside the workspace.')
        if self.approval.resolve().is_relative_to(workspace):
            raise listener.ListenerError('Approval must be outside the workspace.')
        self.stamps = {}
        for name, expected in value['files'].items():
            if digest(name) != expected:
                raise listener.ListenerError('Approved runtime content changed.')
            stat = Path(name).stat()
            self.stamps[name] = (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        self.check()

    def check(self, attempt=None):
        if Path(self.board.cfg['stop_file']).exists():
            raise listener.ListenerError('Local stop requested.')
        if self.approval.read_bytes() != self.raw or digest(self.config) != self.value['configSha256']:
            raise listener.ListenerError('Local approval/configuration changed; restart after review.')
        for name, stamp in self.stamps.items():
            stat = Path(name).stat()
            if (stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns) != stamp:
                raise listener.ListenerError('Approved runtime changed; dispatch refused.')
        self.board.verify()
        if Path(self.board.cfg['stop_file']).exists():
            raise listener.ListenerError('Stop arrived during approval check.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--approval', required=True)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--stay-listening', action='store_true')
    parser.add_argument('--seconds', type=int, default=60)
    args = parser.parse_args()
    if not 1 <= args.seconds <= 86400:
        parser.error('seconds must be 1..86400')
    register()
    cfg = listener.load_config(args.config)
    if cfg['runner'].get('harness') != 'antigravity':
        raise listener.ListenerError('This host accepts only Antigravity.')
    listener.load_credential(cfg)
    board = DirectBoard(cfg)
    approval = LocalApproval(args.config, args.approval, board)
    stopping = False
    def stop(*unused):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    with listener.exclusive_lock(cfg['state_file']):
        store = listener.Store(cfg)
        try:
            print(json.dumps({'hostPid': os.getpid(), 'agent': cfg['agent_id'], 'ready': True}), flush=True)
            result = listener.run(cfg, store, board, args.seconds, args.execute,
                lambda runner: GuardedRunner(runner, approval.value['runtime'], before_start=approval.check),
                lambda: stopping or Path(cfg['stop_file']).exists(), stay_listening=args.stay_listening)
            print(json.dumps(result), flush=True)
        finally:
            store.db.close()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(json.dumps({'failed': True, 'diagnostic': listener.failure_diagnostic(error)}), flush=True)
        raise SystemExit(listener.exit_status(error))
