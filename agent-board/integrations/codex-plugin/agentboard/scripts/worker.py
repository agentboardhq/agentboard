"""Configure and control the optional local AgentBoard worker. Nothing starts on install."""
import argparse
import contextlib
import json
import os
import re
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tomllib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'runtime'))
from board_listener import BoardUnavailable, ListenerError, exclusive_lock, load_config, migrated_senders, sender_policy
from supervisor import read_state, require_task_policy, supervisor_running


def configure(args):
    root, workspace = Path(args.state_dir).resolve(), Path(args.workspace).resolve()
    if root.is_relative_to(workspace) or workspace.is_relative_to(root):
        raise ListenerError('State directory and worker workspace must be separate.')
    if not workspace.is_dir() or not Path(args.env_file).is_file() or not Path(args.codex).is_file():
        raise ListenerError('Workspace, credential file and Codex executable must already exist.')
    # A NEW configuration names exact board principals only (#492, #512); there is no legacy to keep here.
    # A bare agent id would be ignored at every poll, so it is refused now, with the value that works.
    if sender_policy(args.sender)[1]:
        raise ListenerError('--sender takes exact board principals (operator, agent:<id>, human:<account uuid>): '
                            'use ' + ' '.join('--sender ' + s for s in migrated_senders(args.sender)) + '.')
    root.mkdir(parents=True, exist_ok=True)
    path = root/'worker.json'
    if path.exists():
        raise ListenerError('Configuration already exists; review it instead of overwriting.')
    home = root/'codex-home'
    home.mkdir(exist_ok=True)
    if any(home.iterdir()):
        raise ListenerError('Dedicated Codex home must be empty at configuration time.')
    original = Path(os.environ.get('CODEX_HOME', str(Path.home()/'.codex')))
    settings = {}
    windows_sandbox = None
    if (original/'config.toml').exists():
        original_cfg = tomllib.loads((original/'config.toml').read_text(encoding='utf-8'))
        settings = {k: original_cfg[k] for k in ('model', 'model_reasoning_effort') if k in original_cfg}
        windows_sandbox = original_cfg.get('windows', {}).get('sandbox')
    # Credentials stay outside the writable task tree. No plugins, MCP servers, hooks, or projects
    # are copied from the interactive user's configuration into the worker profile.
    text = ''.join(f'{key} = {json.dumps(value)}\n' for key, value in settings.items())
    text += 'approval_policy = "on-request"\n[features]\napps = false\nplugins = false\n'
    if os.name == 'nt' and windows_sandbox in ('elevated', 'unelevated'):
        # Preserve the operator's selected sandbox implementation; an empty profile can otherwise
        # ask to run unsandboxed. Never downgrade it as an automatic response to an approval failure.
        text += '[windows]\nsandbox = '+json.dumps(windows_sandbox)+'\n'
    (home/'config.toml').write_text(text, encoding='utf-8')
    if args.reuse_login:
        if not (original/'auth.json').is_file():
            raise ListenerError('No file-based login found; authenticate the dedicated Codex home separately.')
        shutil.copyfile(original/'auth.json', home/'auth.json')
        os.chmod(home/'auth.json', 0o600)
    cfg = dict(version=2, board_url=args.board_url, board_id=args.board_id, agent_id=args.agent,
        project=args.project, channel=args.channel, senders=args.sender,
        state_file=str(root/'inbox.sqlite3'), initial_cursor=args.cursor, token_env='BOARD_API_TOKEN',
        credential_file=str(Path(args.env_file).resolve()), stop_file=str(root/'stop'),
        lifetime_turn_limit=args.lifetime_turn_limit,
        runner=dict(enabled=True, command=[str(Path(args.codex).resolve()), 'app-server', '--stdio'],
            workspace=str(workspace), max_turns=args.max_turns, turn_timeout_seconds=args.timeout,
            mode=args.mode, authorization=args.authorization, task_ids=args.task or [], codex_home=str(home)))
    if getattr(args, 'board_chat', False):
        cfg['board_chat'] = True
    if getattr(args, 'listen_assignments', False):
        cfg['listen_assignments'] = True
    if getattr(args, 'assignment_path', None):
        cfg['task_policy'] = dict(paths=args.assignment_path, decision_principal=args.decision_principal,
                                  turn_limit=args.task_turn_limit)
        if args.auto_prepare:
            cfg['task_policy'].update(auto_prepare=True, excluded_tasks=args.exclude_task or [])
    if args.ca_file:
        cfg['ca_file'] = str(Path(args.ca_file).resolve())
    if settings.get('model'):
        cfg['runner']['configured_model'] = settings['model']
    if args.report_status:
        cfg['report_status'] = True
    if args.report_results:
        cfg['report_results'] = True
    pending = root/'worker.pending.json'
    pending.write_text(json.dumps(cfg, indent=2), encoding='utf-8')
    try:
        load_config(pending)
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)
    print(json.dumps({'config': str(path), 'started': False, 'mode': args.mode}))


def status(cfg):
    running = False
    try:
        with exclusive_lock(cfg['state_file']): pass
    except ListenerError:
        running = True
    counts = {}
    reports_pending = 0
    eligibility = None
    attempts = 0
    active_task = None
    tasks = []
    process_used = 0
    cursor = cfg['initial_cursor']
    if Path(cfg['state_file']).exists():
        with contextlib.closing(sqlite3.connect(Path(cfg['state_file']).as_uri()+'?mode=ro', uri=True)) as db:
            attempts = db.execute('SELECT count(*) FROM inbox WHERE attempt IS NOT NULL').fetchone()[0]
            active = db.execute("SELECT payload FROM inbox WHERE status IN ('starting','dispatched') LIMIT 1").fetchone()
            if active:
                payload = json.loads(active[0])
                active_task = payload.get('assignment_task_id')
                if active_task is None:
                    ids = set(int(t) for t in re.findall(r'(?<!\w)#([1-9][0-9]*)\b', payload.get('body', '')))
                    if len(ids) == 1 and ids.issubset(set(cfg['runner'].get('task_ids', []))):
                        active_task = ids.pop()
            counts = dict(db.execute('SELECT status,count(*) FROM inbox GROUP BY status'))
            cursor = int(db.execute("SELECT value FROM settings WHERE key='cursor'").fetchone()[0])
            saved_eligibility = db.execute("SELECT value FROM settings WHERE key='codex-included-usage'").fetchone()
            if saved_eligibility:
                eligibility = json.loads(saved_eligibility[0])
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reports'").fetchone():
                reports_pending = db.execute('SELECT count(*) FROM reports WHERE sent=0').fetchone()[0]
            if cfg.get('task_policy') and db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_work'").fetchone():
                tasks = [dict(zip(('task', 'state', 'used', 'allowance'), row)) for row in
                         db.execute('SELECT task,state,used,allowance FROM task_work ORDER BY task')]
                active_task = next((t['task'] for t in tasks if t['state'] == 'running'), None)
                if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_intake_status'").fetchone():
                    reasons = dict(db.execute('SELECT task,reason FROM task_intake_status'))
                    for task in tasks:
                        if task['task'] in reasons: task['intake'] = reasons[task['task']]
                saved = db.execute("SELECT value FROM settings WHERE key='task-process-started'").fetchone()
                process_used = int(saved[0]) if saved else 0
    if cfg.get('task_policy'):
        state = ('working' if active_task else 'exhausted' if any(t['state'] == 'exhausted' for t in tasks)
                 else 'waiting' if (eligibility and eligibility.get('allowed') is False) or any(t['state'] in ('waiting','permission','quarantined','review') for t in tasks)
                 else 'listening') if running else 'stopped'
        # `running` stays the listener's own lock: between restarts the supervisor is alive but no
        # listener is, and reporting that as running would hide an outage behind a healthy word.
        return dict(running=running, state=state, active_task=active_task, tasks=tasks,
                    supervised=supervisor_running(cfg), supervisor=read_state(cfg),
                    listening_for_assignments=True, process_turn_limit=None,
                    process_turns_used=process_used,
                    stop_requested=Path(cfg['stop_file']).exists(), cursor=cursor, counts=counts,
                    reports_pending=reports_pending, mode=cfg['runner']['mode'], included_usage=eligibility)
    return {'listening_for_assignments': cfg.get('listen_assignments', False),
            'active_task': active_task, 'remaining_local_turns': max(0, cfg.get('lifetime_turn_limit', 0) - attempts),
            'running': running, 'stop_requested': Path(cfg['stop_file']).exists(),
            'cursor': cursor, 'counts': counts, 'reports_pending': reports_pending, 'mode': cfg['runner']['mode'],
            'included_usage': eligibility}


def run_command(args, action):
    argv = [sys.executable, str(Path(__file__).resolve()), action, '--config',
            str(Path(args.config).resolve()), '--seconds', str(args.seconds)]
    if args.execute: argv.append('--execute')
    if args.stay_listening: argv.append('--stay-listening')
    return argv


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    config = sub.add_parser('configure')
    for field in ('state-dir', 'workspace', 'env-file', 'codex', 'board-url', 'board-id', 'agent',
                  'project', 'channel', 'authorization'):
        config.add_argument('--'+field, required=True)
    config.add_argument('--sender', action='append', required=True,
                        help='An exact board principal whose messages this worker may act on: agent:<id>, operator or human:<account uuid>.')
    config.add_argument('--cursor', type=int, required=True)
    config.add_argument('--mode', choices=['review', 'execute'], default='review')
    config.add_argument('--task', action='append', type=int)
    config.add_argument('--max-turns', type=int, default=1)
    config.add_argument('--lifetime-turn-limit', type=int, default=1)
    config.add_argument('--timeout', type=int, default=300)
    config.add_argument('--reuse-login', action='store_true')
    config.add_argument('--ca-file', help='Worker-local PEM trust anchor; HTTPS verification stays enabled.')
    config.add_argument('--board-chat', action='store_true', help='Publish clarification questions and accept authorized run-scoped replies; no tool approvals.')
    config.add_argument('--listen-assignments', action='store_true', help='Opt in to new direct assignments for the local task allowlist; existing assignments are baselined.')
    config.add_argument('--assignment-path', action='append', help='Opt in to scoped task scheduling for this relative workspace path; repeat for each approved path.')
    config.add_argument('--decision-principal', help='Exact locally allowed human principal or operator for task decisions.')
    config.add_argument('--auto-prepare', action='store_true', help='Accept authorized assignments automatically and plan missing file scope read-only; planning consumes a task turn.')
    config.add_argument('--exclude-task', type=int, action='append', help='Keep reviewed or historical task IDs out of automatic intake.')
    config.add_argument('--task-turn-limit', type=int, default=10)
    config.add_argument('--report-status', action='store_true', help='Publish sanitized lifecycle observations to board administrators; no logs or host paths.')
    config.add_argument('--report-results', action='store_true', help='Opt in to bounded operational result reports to the requesting agent.')
    for action in ('run', 'start', 'supervise', 'stop', 'status', 'usage', 'review-attention', 'accept-assignment', 'review-task', 'resume-task', 'accept-review', 'request-revision'):
        command = sub.add_parser(action)
        command.add_argument('--config', required=True)
        if action == 'accept-assignment':
            command.add_argument('--task', type=int, required=True)
            command.add_argument('--path', action='append')
        if action in ('review-task', 'accept-review', 'request-revision'):
            command.add_argument('--task', type=int, required=True)
            command.add_argument('--note', required=True)
        if action == 'resume-task':
            command.add_argument('--task', type=int, required=True)
        if action == 'review-attention':
            command.add_argument('--request-id', required=True, type=int)
            command.add_argument('--note', required=True)
        if action in ('usage', 'status'):
            command.add_argument('--publish', action='store_true', help='Explicitly publish sanitized quota windows to this agent on the board.')
        if action in ('run', 'start', 'supervise'):
            command.add_argument('--seconds', type=int, default=3600)
            command.add_argument('--execute', action='store_true')
            command.add_argument('--stay-listening', action='store_true',
                                 help='Listen until stopped without increasing execution budgets.')
        if action == 'start':
            command.add_argument('--supervise', action='store_true',
                                 help='Restart the listener after a board outage or crash; task-policy workers only.')
    args = parser.parse_args()
    try:
        if args.action == 'configure':
            configure(args)
            return 0
        cfg = load_config(args.config)
        if cfg['version'] != 2:
            raise ListenerError('Worker controls require a version-2 configuration.')
        if args.action == 'accept-assignment':
            from board_listener import Store, Board, load_credential
            from task_policy import Tasks
            if not cfg.get('task_policy'):
                raise ListenerError('Assignment acceptance requires task-policy mode.')
            with exclusive_lock(cfg['state_file']):
                load_credential(cfg)
                store = Store(cfg)
                try:
                    row = Tasks(store).accept_existing(Board(cfg), args.task, args.path)
                    print(json.dumps({k: row[k] for k in ('task', 'state', 'used', 'allowance')}))
                finally:
                    store.db.close()
        elif args.action == 'accept-review':
            from board_listener import Store, Board, load_credential
            from task_policy import Tasks
            if not cfg.get('task_policy'):
                raise ListenerError('Review acceptance requires task-policy mode.')
            with exclusive_lock(cfg['state_file']):
                load_credential(cfg)
                store = Store(cfg)
                try:
                    Tasks(store).accept_review(Board(cfg), args.task, args.note)
                finally:
                    store.db.close()
            print(json.dumps({'accepted': args.task, 'started': False, 'budget_reset': False}))
        elif args.action in ('resume-task', 'request-revision'):
            from board_listener import Store, Board, load_credential
            from task_policy import Tasks
            if not cfg.get('task_policy'):
                raise ListenerError('Task resume requires task-policy mode.')
            with exclusive_lock(cfg['state_file']):
                load_credential(cfg)
                store = Store(cfg)
                try:
                    if args.action == 'request-revision':
                        Tasks(store).request_revision(Board(cfg), args.task, args.note)
                    else:
                        Tasks(store).resume_reviewed(Board(cfg), args.task)
                finally:
                    store.db.close()
            print(json.dumps({'queued': args.task, 'started': False, 'budget_reset': False}))
        elif args.action == 'review-task':
            from board_listener import Store
            from task_policy import Tasks
            if not cfg.get('task_policy'):
                raise ListenerError('Task review requires task-policy mode.')
            with exclusive_lock(cfg['state_file']):
                store = Store(cfg)
                try:
                    Tasks(store).review_quarantine(args.task, args.note)
                finally:
                    store.db.close()
            print(json.dumps({'reviewed': args.task, 'task_completed': False, 'budget_reset': False}))
        elif args.action == 'review-attention':
            from board_listener import Store
            with exclusive_lock(cfg['state_file']):
                store = Store(cfg)
                try:
                    store.review_attention(args.request_id, args.note)
                finally:
                    store.db.close()
            print(json.dumps({'reviewed': args.request_id, 'task_completed': False, 'budget_reset': False}))
        elif args.action == 'usage':
            from worker_usage import collect, publish
            value = collect(cfg)
            if args.publish: publish(cfg, value)
            print(json.dumps(value))
        elif args.action == 'status':
            value = status(cfg)
            if args.publish:
                from datetime import datetime, timezone
                from board_listener import Board, load_credential
                load_credential(cfg)
                board = Board(cfg)
                board.verify()
                # The lock says another controller owns state, not whether a model is active.
                body = dict(schemaVersion=1, status='unknown' if value['running'] else 'stopped',
                            observedAt=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                            harness=cfg['runner'].get('harness', 'codex'), mode=cfg['runner']['mode'], taskId=None)
                board.request('/agents/me/worker-status', body, timeout=5)
                value['published'] = True
            print(json.dumps(value))
        elif args.action == 'stop':
            Path(cfg['stop_file']).touch()
            print(json.dumps({'stop_requested': True}))
        elif args.action == 'run':
            from board_listener import main as listen
            sys.argv = ['board_listener', '--config', args.config, '--seconds', str(args.seconds)]
            if args.execute: sys.argv.append('--execute')
            if args.stay_listening: sys.argv.append('--stay-listening')
            return listen()
        elif args.action == 'supervise':
            from supervisor import supervise
            return supervise(args.config, run_command(args, 'run'))
        else:
            if not 1 <= args.seconds <= 86400:
                raise ListenerError('seconds must be 1..86400.')
            if args.supervise:
                require_task_policy(cfg)
            if status(cfg)['running'] or supervisor_running(cfg):
                raise ListenerError('Worker already running for this state file.')
            Path(cfg['stop_file']).unlink(missing_ok=True)
            argv = run_command(args, 'supervise' if args.supervise else 'run')
            log = Path(cfg['state_file']).parent/'worker.log'
            with log.open('ab') as output:
                process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                    creationflags=(subprocess.CREATE_NO_WINDOW | subprocess.DETACHED_PROCESS) if os.name == 'nt' else 0,
                    start_new_session=os.name != 'nt')
            print(json.dumps({'pid': process.pid, 'log': str(log), 'execute': args.execute, 'supervised': args.supervise}))
        return 0
    except (ListenerError, BoardUnavailable, OSError, ValueError, sqlite3.Error) as error:
        print(json.dumps({'error': str(error) if isinstance(error, ListenerError) else 'Local worker setup failed.'}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
