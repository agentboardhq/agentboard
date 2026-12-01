"""Opt-in task scheduling; task data never grants host permissions.

This journal is separate from the legacy inbox: changing subscription mode must not
erase old receipts or turn a successful model turn into a completed board task.
"""
import json
from pathlib import Path, PurePosixPath
import re
import time
import urllib.parse
import uuid

# A running turn outlives a board outage this long before it is killed. Revocation is only
# observable through the board, so this bounds how long an unverifiable run continues;
# stopping on the first failed poll instead turned every network blip into a quarantine.
ACTIVE_BOARD_GRACE_SECONDS = 60


def valid_path(value):
    return (isinstance(value, str) and bool(value) and '\\' not in value
            and ':' not in value and not value.startswith('/')
            and not any(c in value for c in '*?[]')
            and all(p not in ('', '.', '..') and not p.endswith(('.', ' '))
                    for p in value.rstrip('/').split('/')))


def overlaps(left, right):
    a, b = left.rstrip('/').casefold(), right.rstrip('/').casefold()
    return a == b or a.startswith(b + '/') or b.startswith(a + '/')


def validate_policy(cfg):
    from board_listener import ListenerError, PRINCIPAL
    policy = cfg.get('task_policy')
    if 'task_policy' not in cfg:
        return
    if (not isinstance(policy, dict) or set(policy) - {'paths', 'decision_principal', 'turn_limit', 'auto_prepare', 'excluded_tasks', 'resume_principals', 'revision_principals'}
            or not {'paths', 'decision_principal'} <= set(policy)):
        raise ListenerError('task_policy requires paths and decision_principal; optional turn_limit defaults to 10.')
    if type(policy.get('auto_prepare', False)) is not bool or not isinstance(policy.get('excluded_tasks', []), list) or any(type(i) is not int or i < 1 for i in policy.get('excluded_tasks', [])):
        raise ListenerError('Automatic preparation requires a boolean and positive excluded task IDs.')
    owner = policy['decision_principal']
    if (not isinstance(owner, str) or not PRINCIPAL.fullmatch(owner)
            or not (owner == 'operator' or owner.startswith('human:')) or owner not in cfg['senders']):
        raise ListenerError('Task decisions require an exact locally allowed human principal or operator.')
    if any(not isinstance(policy.get(key, []), list) for key in ('resume_principals', 'revision_principals')):
        raise ListenerError('Delegate lists must be lists of exact principals.')
    delegates = policy.get('resume_principals', []) + policy.get('revision_principals', [])
    if (not isinstance(delegates, list) or any(not isinstance(p, str) or not PRINCIPAL.fullmatch(p)
            or p not in cfg['senders'] or p == 'agent:' + cfg['agent_id'] for p in delegates)):
        raise ListenerError('Resume delegates must be exact locally allowed principals other than this worker.')
    paths = policy['paths']
    if not isinstance(paths, list) or not paths or any(not valid_path(p) for p in paths):
        raise ListenerError('task_policy.paths must contain relative workspace paths without traversal or wildcards.')
    limit = policy.get('turn_limit', 10)
    if type(limit) is not int or not 1 <= limit <= 10:
        raise ListenerError('Per-task turn_limit must be 1..10.')
    from board_listener import harness_for
    if (cfg.get('version') != 2 or not cfg.get('listen_assignments')
            or cfg['runner'].get('mode') != 'execute'
            or 'task_scheduler' not in harness_for(cfg['runner']).capabilities):
        raise ListenerError('Task scheduling requires version-2 assignment execution and a scheduler-capable harness.')


def scoped(cfg, task):
    paths = task.get('pathPrefixes')
    if (not isinstance(paths, list) or not paths or any(not valid_path(p) for p in paths)
            or task.get('pathConflicts') or task.get('blockedBy') or task.get('notYetStarted')):
        return False
    root = Path(cfg['runner']['workspace']).resolve()
    for path in paths:
        if not any(path.rstrip('/') == allowed.rstrip('/') or
                   path.startswith(allowed.rstrip('/') + '/') for allowed in cfg['task_policy']['paths']):
            return False
        # A symlink inside an approved prefix must not expand the writable scope.
        if not (root / PurePosixPath(path)).resolve().is_relative_to(root):
            return False
    return True


def discover(board, skip=()):
    from board_listener import ListenerError
    cursor, found = 0, []
    for _ in range(1000):
        query = urllib.parse.urlencode(dict(project=board.cfg['project'], channel=board.cfg['channel'], assignee=board.cfg['agent_id'],
                                           afterId=cursor, limit=100))
        page = board.get('/tasks?' + query)
        items = page.get('items')
        if not isinstance(items, list):
            raise ListenerError('Invalid assignment discovery page.')
        ids = [t.get('id') for t in items]
        if any(type(i) is not int or i <= cursor for i in ids) or ids != sorted(set(ids)):
            raise ListenerError('Invalid assignment discovery order.')
        found.extend(t['id'] for t in items if t['id'] not in skip and t.get('assignee') == board.cfg['agent_id']
                     and (t.get('state') == 'claimed' or (board.cfg.get('task_policy', {}).get('auto_prepare') and t.get('storedState') == 'claimed')))
        if page.get('hasMore') is False:
            return [board.assignment(i) for i in found]
        if not items or page.get('hasMore') is not True or page.get('nextCursor') != ids[-1]:
            raise ListenerError('Unverified assignment discovery cursor.')
        cursor = ids[-1]
    raise ListenerError('Assignment discovery exceeded its bounded page limit.')


class Tasks:
    def __init__(self, store):
        from board_listener import ListenerError
        self.store, self.db, self.cfg = store, store.db, store.cfg
        self.policy = self.cfg['task_policy']
        self.renewed = {}
        from task_usage import TaskUsage
        self.usage = TaskUsage(self.db, self.cfg)
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS task_work(
              task INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, payload TEXT NOT NULL,
              state TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, allowance INTEGER NOT NULL,
              generation INTEGER NOT NULL DEFAULT 0, answer TEXT);
            CREATE TABLE IF NOT EXISTS task_attempts(
              attempt TEXT PRIMARY KEY, task INTEGER NOT NULL, state TEXT NOT NULL,
              thread TEXT, turn TEXT);
            CREATE TABLE IF NOT EXISTS task_questions(
              task INTEGER NOT NULL, generation INTEGER NOT NULL, payload TEXT NOT NULL,
              state TEXT NOT NULL, message INTEGER, PRIMARY KEY(task,generation));
            CREATE TABLE IF NOT EXISTS task_decisions(message INTEGER PRIMARY KEY, task INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS task_attempt_reports(
              attempt TEXT PRIMARY KEY, report_id INTEGER NOT NULL UNIQUE);
        ''')
        frozen = json.dumps(self.policy, sort_keys=True)
        previous = store.get('task-policy-binding')
        if previous is not None and previous != frozen:
            old = json.loads(previous)
            comparable = lambda p: {k: v for k, v in p.items() if k not in ('auto_prepare', 'excluded_tasks')}
            if comparable(old) != comparable(self.policy):
                raise ListenerError('Task policy changed; reconcile the existing journal before changing authority.')
        if 'phase' not in [r[1] for r in self.db.execute('PRAGMA table_info(task_work)')]:
            self.db.execute("ALTER TABLE task_work ADD COLUMN phase TEXT NOT NULL DEFAULT 'execute'")
        if 'phase' not in [r[1] for r in self.db.execute('PRAGMA table_info(task_attempts)')]:
            self.db.execute("ALTER TABLE task_attempts ADD COLUMN phase TEXT NOT NULL DEFAULT 'execute'")
        if 'reserved_at' not in [r[1] for r in self.db.execute('PRAGMA table_info(task_attempts)')]:
            self.db.execute('ALTER TABLE task_attempts ADD COLUMN reserved_at REAL')
        self.db.execute('CREATE TABLE IF NOT EXISTS task_intake_status(task INTEGER PRIMARY KEY, reason TEXT NOT NULL)')
        self.db.execute('CREATE TABLE IF NOT EXISTS task_scope_plan(task INTEGER PRIMARY KEY, paths TEXT NOT NULL, state TEXT NOT NULL)')
        with self.db:
            store.set('task-policy-binding', frozen)
            # Older polling overwrote review with refused when a finished lease expired.
            # Restore the conservative review barrier; never reconstruct a ready state.
            self.db.execute("UPDATE task_work SET state='review' WHERE state='refused' AND EXISTS (SELECT 1 FROM task_attempts a WHERE a.task=task_work.task AND a.state IN ('finished','failed','uncertain'))")
            interrupted = self.db.execute("SELECT task,attempt FROM task_attempts WHERE state='running'").fetchall()
            self.db.execute("UPDATE task_work SET state='quarantined' WHERE state='running'")
            self.db.execute("UPDATE task_attempts SET state='uncertain' WHERE state='running'")
            self.db.execute("UPDATE task_questions SET state='uncertain' WHERE state='sending'")
            for row in interrupted:
                self.queue_report(row['task'], row['attempt'], 'uncertain', 'quarantined')

    def row(self, task):
        return self.db.execute('SELECT * FROM task_work WHERE task=?', (task,)).fetchone()

    def intake(self, messages, *, reviewed=False):
        initial = not reviewed and not self.policy.get('auto_prepare') and self.store.get('task-policy-enabled') != '1'
        with self.db:
            if initial:
                self.db.execute("UPDATE task_work SET state='refused' WHERE state='ready'")
            for message in messages:
                task = message['assignment_task_id']
                epoch = message['assignment_epoch']
                row = self.row(task)
                if row and row['epoch'] == epoch:
                    continue
                key = 'task-seen:' + str(task)
                seen = self.store.get(key)
                self.store.set(key, epoch)
                if not reviewed and not self.policy.get('auto_prepare') and (initial or seen == str(epoch)):
                    continue
                if task in self.policy.get('excluded_tasks', []) or not self.allowed(message):
                    continue
                if row:
                    # Reassignment cannot reset counters, revive a refusal, or replay an uncertain run.
                    continue
                used = 0
                for old in self.db.execute('SELECT payload FROM inbox WHERE attempt IS NOT NULL'):
                    payload = json.loads(old[0])
                    ids = re.findall(r'(?<!\w)#([1-9][0-9]*)\b', payload.get('body', ''))
                    old_task = payload.get('assignment_task_id')
                    if old_task == task or (old_task is None and set(ids) == {str(task)}):
                        used += 1
                self.db.execute('INSERT INTO task_work(task,epoch,payload,state,used,allowance) VALUES (?,?,?,?,?,?)',
                    (task, epoch, json.dumps(message), 'review' if used else 'ready', used, self.policy.get('turn_limit', 10)))
                if not message['authorized_task'].get('pathPrefixes'):
                    self.db.execute("UPDATE task_work SET phase='plan' WHERE task=?", (task,))
            self.store.set('task-policy-baseline', '1')
            self.store.set('task-policy-enabled', '1')

    def accept_existing(self, board, task, paths=None):
        from board_listener import ListenerError
        if type(task) is not int or task < 1:
            raise ListenerError('A positive task ID is required.')
        board.verify()
        if self.store.get('task-policy-enabled') != '1':
            # Explicit acceptance must not opt unrelated old assignments into execution.
            self.intake(discover(board))
        fresh = board.assignment(task)
        row = self.row(task)
        if row:
            # Repeating acceptance must never revive stopped/reviewed/uncertain work.
            if row['epoch'] != fresh['assignment_epoch'] or not self.allowed(fresh):
                raise ListenerError('Existing task authority changed; reconcile it separately.')
            return dict(row)
        current = fresh['authorized_task']
        proposed = paths if paths is not None else current.get('pathPrefixes')
        candidate = {**fresh, 'authorized_task': {**current, 'pathPrefixes': proposed}}
        if not self.allowed(candidate):
            raise ListenerError('Assignment or proposed paths are outside current worker authority.')
        if paths is not None and current.get('pathPrefixes') and current['pathPrefixes'] != paths:
            raise ListenerError('Acceptance cannot replace an existing file scope.')
        epoch = fresh['assignment_epoch']
        if not current.get('pathPrefixes') and paths:
            # This is the holder's ordinary optimistic API, not coordinator impersonation.
            # An uncertain result is inspected on a later explicit invocation, never retried here.
            board.request(f'/tasks/{task}/paths', dict(agent=self.cfg['agent_id'],
                expectedVersion=current['version'], pathPrefixes=paths), method='PUT')
        fresh = board.assignment(task)
        if fresh['assignment_epoch'] != epoch or not self.allowed(fresh):
            raise ListenerError('Assignment changed during preparation; nothing queued.')
        if fresh['authorized_task'].get('pathPrefixes') != proposed:
            raise ListenerError('File scope changed during preparation; nothing queued.')
        self.intake([fresh], reviewed=True)
        return dict(self.row(task))

    def review_quarantine(self, task, note):
        from board_listener import ListenerError
        if type(task) is not int or task < 1 or not isinstance(note, str) or not note.strip() or len(note) > 2000:
            raise ListenerError('A task ID and bounded review note are required.')
        row = self.row(task)
        if row is None or row['state'] not in ('quarantined', 'stopped'):
            raise ListenerError('Only quarantined or stopped work can be explicitly reconciled here.')
        if self.db.execute("SELECT 1 FROM task_attempts WHERE state='running'").fetchone():
            raise ListenerError('Resolve active execution before recording a review.')
        with self.db:
            # A local review clears the global uncertainty stop, never redispatches
            # the failed turn or refunds its budget. Board acceptance remains separate.
            self.store.set('task-quarantine-review:' + str(task), json.dumps(dict(note=note.strip(), reviewedAt=time.time())))
            self.db.execute("UPDATE task_work SET state='review' WHERE task=?", (task,))

    def accept_review(self, board, task, note, *, conversation_decision=None):
        from board_listener import ListenerError
        row = self.row(task)
        if (not row or row['state'] != 'review' or not isinstance(note, str)
                or not note.strip() or len(note) > 2000):
            raise ListenerError('Acceptance requires reviewed work and a bounded integration note.')
        if self.db.execute("SELECT 1 FROM task_attempts WHERE state='running'").fetchone():
            raise ListenerError('Stop active execution before accepting reviewed work.')
        board.verify()
        current = board.get('/tasks/' + str(task))
        if current.get('id') != task or current.get('state') != 'done':
            raise ListenerError('Complete the reviewed task on the board before clearing its local barrier.')
        with self.db:
            # A terminal board record alone cannot prove local edits were integrated.
            # Explicit acceptance preserves the journal while releasing only this review barrier.
            self.store.set('task-review-accepted:' + str(task), json.dumps(dict(note=note.strip(), acceptedAt=time.time())))
            self.db.execute("UPDATE task_work SET state='accepted' WHERE task=?", (task,))
            self.db.execute('DELETE FROM task_intake_status WHERE task=?', (task,))
            if conversation_decision is not None:
                identity, run = conversation_decision
                self.db.execute('INSERT INTO task_conversation_decisions(id,task,run,state) VALUES (?,?,?,?)',
                                (identity, task, run, 'review-accepted'))

    def request_revision(self, board, task, note):
        """An operator may return reviewed output for correction, never refunding turns."""
        from board_listener import ListenerError
        row = self.row(task)
        if (not row or row['state'] != 'review' or row['used'] >= row['allowance']
                or not isinstance(note, str) or not note.strip() or len(note) > 2000
                or task in self.policy.get('excluded_tasks', [])):
            raise ListenerError('Revision requires reviewed output, a reason and remaining turns.')
        if self.db.execute("SELECT 1 FROM task_attempts WHERE state='running'").fetchone():
            raise ListenerError('Stop active execution before requesting revision.')
        # Failure reconciliation has a separate gate; a review request cannot erase uncertainty.
        if self.db.execute("SELECT 1 FROM task_attempts WHERE task=? AND state IN ('failed','uncertain')", (task,)).fetchone():
            raise ListenerError('Reconcile interrupted execution before requesting revision.')
        board.verify()
        previous = json.loads(row['payload'])
        fresh = board.assignment(task)
        def matches(value):
            return (self.authority(value) and value.get('principal') == previous.get('principal')
                    and value['authorized_task'].get('pathPrefixes') == previous['authorized_task'].get('pathPrefixes'))
        if not matches(fresh):
            raise ListenerError('Revision assignment, sender or file scope changed.')
        epoch = fresh['assignment_epoch']
        if not fresh.get('assignment_live'):
            board.task_action(task, 'heartbeat')
        fresh = board.assignment(task)
        if not matches(fresh) or fresh['assignment_epoch'] != epoch or not self.allowed(fresh):
            raise ListenerError('Revision authority could not be verified.')
        with self.db:
            self.store.set('task-revision:' + str(task), json.dumps(dict(note=note.strip(), reviewedAt=time.time())))
            # The audit note alone never reaches a runner. Persist it in the same
            # task-data channel as clarification, replacing any obsolete answer.
            self.db.execute("UPDATE task_work SET state='ready',epoch=?,payload=?,answer=? WHERE task=?",
                            (epoch, json.dumps(fresh), note.strip(), task))

    def narrow_reviewed_scope(self, board, task, paths):
        """Narrow a reconciled task without replacing its assignment or spent turns."""
        from board_listener import ListenerError
        row = self.row(task)
        if (not row or row['state'] != 'review' or not self.store.get('task-quarantine-review:' + str(task))
                or self.db.execute("SELECT 1 FROM task_attempts WHERE state='running'").fetchone()):
            raise ListenerError('Scope narrowing requires reviewed, inactive work.')
        previous = json.loads(row['payload'])['authorized_task'].get('pathPrefixes', [])
        if (not isinstance(paths, list) or not paths or any(not valid_path(p) or not any(
                p == old or p.startswith(old.rstrip('/') + '/') for old in previous) for p in paths)):
            raise ListenerError('Reviewed scope may only be narrowed.')
        board.verify()
        fresh = board.assignment(task)
        if (not self.authority(fresh) or fresh['assignment_epoch'] != row['epoch']
                or fresh['authorized_task'].get('pathPrefixes') not in (previous, paths)):
            raise ListenerError('Assignment or scope changed; reconcile before narrowing.')
        if fresh['authorized_task']['pathPrefixes'] != paths:
            board.request(f'/tasks/{task}/paths', dict(agent=self.cfg['agent_id'],
                expectedVersion=fresh['authorized_task']['version'], pathPrefixes=paths), method='PUT')
        fresh = board.assignment(task)
        if (not self.authority(fresh) or fresh['assignment_epoch'] != row['epoch']
                or fresh['authorized_task'].get('pathPrefixes') != paths or not self.allowed(fresh)):
            raise ListenerError('Narrowed scope could not be verified; do not resume.')
        with self.db:
            self.db.execute('UPDATE task_work SET payload=? WHERE task=?', (json.dumps(fresh), task))

    def resume_reviewed(self, board, task):
        from board_listener import ListenerError
        row = self.row(task)
        if (not row or row['state'] != 'review' or not self.store.get('task-quarantine-review:' + str(task))
                or row['used'] >= row['allowance'] or task in self.policy.get('excluded_tasks', [])):
            raise ListenerError('Resume requires a locally reviewed interrupted task with remaining allowance.')
        board.verify()
        retained = board.assignment(task)
        previous = json.loads(row['payload'])
        if (not retained.get('assignment_live') and self.authority(retained)
                and retained.get('assignment_epoch') == row['epoch']
                and retained['authorized_task'].get('pathPrefixes') == previous['authorized_task'].get('pathPrefixes')
                and scoped(self.cfg, {**retained['authorized_task'], 'pathPrefixes': retained['authorized_task'].get('pathPrefixes') or self.policy['paths']})):
            board.task_action(task, 'heartbeat')
        fresh = self.current(board, row)
        if fresh is None:
            raise ListenerError('Current task assignment, scope or authority does not permit resuming.')
        # An explicit host action starts a new bounded attempt. Never erase the failed
        # attempt, refund a turn or treat a chat reply as reconciliation of effects.
        with self.db:
            self.store.set('task-reviewed-resume:' + str(task), time.time())
            self.db.execute("UPDATE task_work SET state='ready' WHERE task=?", (task,))

    def authority(self, message):
        task = message.get('authorized_task', {})
        return (self.store.gate(message) is None and message.get('principal') != 'agent:' + self.cfg['agent_id']
                and message.get('recipient') == self.cfg['agent_id'] and message.get('channel') == self.cfg['channel']
                and task.get('assignee') == self.cfg['agent_id']
                and (message.get('assignment_live') is True or message.get('assignment_owned') is True))

    def allowed(self, message):
        task = message.get('authorized_task', {})
        if self.policy.get('auto_prepare') and not task.get('pathPrefixes'):
            return self.authority(message) and scoped(self.cfg, {**task, 'pathPrefixes': self.policy['paths']})
        return self.store.actionable(message) and scoped(self.cfg, task)

    def notice(self, task, reason):
        old = self.db.execute('SELECT reason FROM task_intake_status WHERE task=?', (task,)).fetchone()
        if old and old[0] == reason:
            return
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO task_intake_status VALUES (?,?)', (task, reason))
            if self.cfg.get('report_results'):
                report_id = self.db.execute('SELECT min(coalesce(min(id),0),0)-1 FROM reports').fetchone()[0]
                payload = dict(channel=self.cfg['channel'], sender=self.cfg['agent_id'], kind='update', format='text',
                    body=f'Task #{task}: {reason}. No budget or permission change.', clientMessageId=str(uuid.uuid4()))
                self.db.execute('INSERT INTO reports(id,payload) VALUES (?,?)', (report_id, json.dumps(payload)))

    def refresh_queue(self, board):
        from board_listener import BoardUnavailable, ListenerError
        skipped = set(self.policy.get('excluded_tasks', []))
        skipped.update(r['task'] for r in self.summary() if r['state'] not in ('ready', 'blocked', 'waiting', 'permission', 'exhausted', 'scope-blocked'))
        messages = discover(board, skipped)
        if not self.policy.get('auto_prepare'):
            self.intake(messages)
            return
        for message in messages:
            task = message['assignment_task_id']
            row = self.row(task)
            if task in self.policy.get('excluded_tasks', []) or (row and row['state'] not in ('ready', 'blocked', 'waiting', 'permission', 'exhausted', 'scope-blocked')):
                continue
            if not self.authority(message):
                self.notice(task, 'blocked: assignment or sender permission unavailable')
                continue
            current = message['authorized_task']
            if current.get('blockedBy') or current.get('notYetStarted') or current.get('pathConflicts'):
                self.notice(task, 'blocked: dependency, schedule or file reservation')
                continue
            try:
                # Renew a retained holder, never claim on behalf of somebody else.
                if not message.get('assignment_live') or time.monotonic() - self.renewed.get(task, -60) >= 30:
                    board.task_action(task, 'heartbeat')
                    self.renewed[task] = time.monotonic()
                fresh = board.assignment(task)
                if fresh['assignment_epoch'] != message['assignment_epoch'] or not self.authority(fresh):
                    self.notice(task, 'blocked: assignment changed during preparation')
                    continue
                plan = self.db.execute('SELECT paths,state FROM task_scope_plan WHERE task=?', (task,)).fetchone()
                if plan:
                    paths = json.loads(plan[0])
                    if fresh['authorized_task'].get('pathPrefixes') != paths:
                        if plan[1] == 'sending':
                            self.notice(task, 'blocked: scope write outcome uncertain; local review required')
                            continue
                        if fresh['authorized_task'].get('pathPrefixes'):
                            self.notice(task, 'blocked: declared file scope changed')
                            continue
                        with self.db:
                            self.db.execute("UPDATE task_scope_plan SET state='sending' WHERE task=?", (task,))
                        try:
                            board.request(f'/tasks/{task}/paths', dict(agent=self.cfg['agent_id'], expectedVersion=fresh['authorized_task']['version'], pathPrefixes=paths), method='PUT')
                        except BoardUnavailable as error:
                            if error.status == 409:
                                with self.db:
                                    self.db.execute("UPDATE task_scope_plan SET state='pending' WHERE task=?", (task,))
                            raise
                        fresh = board.assignment(task)
                    if not self.authority(fresh) or fresh['assignment_epoch'] != message['assignment_epoch'] or not self.allowed(fresh):
                        self.notice(task, 'blocked: prepared scope no longer eligible')
                        continue
                    with self.db:
                        self.db.execute("UPDATE task_work SET payload=?,state='ready',phase='execute' WHERE task=? AND state='scope-blocked'", (json.dumps(fresh), task))
                        self.db.execute('DELETE FROM task_scope_plan WHERE task=?', (task,))
                if row and row['state'] == 'blocked' and self.allowed(fresh):
                    previous = json.loads(row['payload'])
                    if row['epoch'] == fresh['assignment_epoch'] and previous['authorized_task'].get('pathPrefixes') == fresh['authorized_task'].get('pathPrefixes'):
                        self.transition(task, 'ready')
                self.intake([fresh])
                if not self.allowed(fresh):
                    self.notice(task, 'blocked: file scope outside local authorization')
                elif self.row(task) and self.row(task)['state'] == 'ready' and not self.db.execute('SELECT 1 FROM task_intake_status WHERE task=?', (task,)).fetchone():
                    self.notice(task, 'queued' + (' for read-only scope planning' if self.row(task)['phase'] == 'plan' else ' for execution'))
            except (BoardUnavailable, ListenerError):
                self.notice(task, 'blocked: board could not confirm assignment or scope; will recheck')

    def finish_plan(self, task, attempt, answer):
        try:
            value = json.loads(answer)
        except (TypeError, ValueError):
            value = {}
        paths = value.get('paths') if isinstance(value, dict) else None
        if (not isinstance(paths, list) or not 1 <= len(paths) <= 32 or any(not isinstance(p, str) or len(p) > 512 for p in paths)
                or not scoped(self.cfg, {'pathPrefixes': paths})):
            self.end(task, attempt, 'finished', 'waiting', 'Read-only scope planning did not provide valid paths within the approved workspace. Clarify the task scope.')
            return
        with self.db:
            self.db.execute("UPDATE task_attempts SET state='planned' WHERE attempt=?", (attempt,))
            self.db.execute("UPDATE task_work SET state='scope-blocked' WHERE task=?", (task,))
            self.db.execute('INSERT OR REPLACE INTO task_scope_plan VALUES (?,?,?)', (task, json.dumps(paths), 'pending'))
        self.notice(task, 'scope planned; awaiting conflict and permission checks')


    def current(self, board, row):
        fresh = board.assignment(row['task'])
        previous = json.loads(row['payload'])
        return fresh if (fresh.get('assignment_epoch') == row['epoch'] and self.allowed(fresh)
                         and fresh.get('principal') == previous.get('principal')
                         and fresh['authorized_task'].get('pathPrefixes') ==
                         previous['authorized_task'].get('pathPrefixes')) else None

    def defer_or_refuse(self, board, row):
        fresh = board.assignment(row['task'])
        previous = json.loads(row['payload'])
        transient = (self.policy.get('auto_prepare') and self.authority(fresh)
                     and fresh['assignment_epoch'] == row['epoch']
                     and fresh['authorized_task'].get('pathPrefixes') == previous['authorized_task'].get('pathPrefixes'))
        self.transition(row['task'], 'blocked' if transient else 'refused')
        self.notice(row['task'], 'blocked: waiting for dependency, reservation or schedule' if transient else 'refused: current assignment authority or file scope changed')

    def transition(self, task, state):
        with self.db:
            self.db.execute('UPDATE task_work SET state=? WHERE task=?', (state, task))

    def wait(self, task, state, question=''):
        with self.db:
            self._wait(task, state, question)

    def _wait(self, task, state, question=''):
        row = self.row(task)
        generation = row['generation'] + 1
        # The nonce is a receipt target, not authority. Only the configured principal can decide.
        body = (f'Decision-maker: {self.policy["decision_principal"]}. Task #{task}: {state}; {row["used"]}/{row["allowance"]} dispatches used. '
                'Reply to this question as the configured decision-maker. Commands: '
                f'/resume #{task} <clarification>, /extend #{task} <1..10>, /stop #{task}. '
                'Replies never approve tools or expand paths. Permission waits require separately verified '
                'host resolution and cannot be resumed by this runtime. Completion awaits coordinator review.')
        if self.policy.get('resume_principals'):
            body += ' Clarification-only resume delegates: ' + ', '.join(self.policy['resume_principals']) + '.'
        if question:
            from safe_detail import text
            body += '\n' + text(question, 2000)
        payload = dict(channel=self.cfg['channel'], sender=self.cfg['agent_id'], kind='question', format='text',
                       body=body, clientMessageId=str(uuid.uuid4()))
        if self.cfg.get('board_chat_transport') == 'conversation':
            from safe_detail import text
            payload = dict(requestId=str(uuid.uuid4()), kind='question', taskId=task,
                runId=str(uuid.uuid4()), body=f'Task #{task}: {state}. {row["used"]}/{row["allowance"]} dispatches used. '
                'Answer this saved question using the worker controls. Answers do not approve host tools or increase the turn allowance. '
                + text(question, 2000))
        self.db.execute('UPDATE task_work SET state=?,generation=? WHERE task=?', (state, generation, task))
        self.db.execute('INSERT INTO task_questions VALUES (?,?,?,?,NULL)',
                        (task, generation, json.dumps(payload), 'pending'))

    def queue_report(self, task, attempt, state, task_state):
        """Called inside the terminal transaction; never publish task text or harness output."""
        if not self.cfg.get('report_results'):
            return
        if self.db.execute('SELECT 1 FROM task_attempt_reports WHERE attempt=?', (attempt,)).fetchone():
            return
        from board_listener import binding, listener_meta
        label = {'review': 'execution finished; awaiting coordinator review',
                 'stopped': 'execution stopped; task not completed',
                 'quarantined': 'execution failed or is uncertain; reconciliation required; no automatic retry',
                 'permission': 'execution paused for host permission; no approval granted',
                 'waiting': 'execution paused for clarification',
                 'waiting_child': 'waiting for exact child result without model polling',
                 'exhausted': 'task allowance exhausted; awaiting owner decision',
                 'ready': 'turn finished; bounded task continuation pending'}[task_state]
        if state == 'cancelled':
            label = 'cancellation confirmed after an authorized stop; task not completed'
        payload = dict(channel=self.cfg['channel'], sender=self.cfg['agent_id'], kind='update', format='text',
            body=f'Task #{task}, attempt {attempt}: {label}. '
                 'This report does not complete or accept the task. Inspect the private result and verify changes/tests. '
                 'Task ownership and lease state must be checked separately.',
            clientMessageId=str(uuid.uuid5(uuid.NAMESPACE_URL, f'agentboard-task-result:{binding(self.cfg)}:{task}:{attempt}')),
            meta=dict(listener_meta(self.cfg), dispatchCorrelation=attempt, taskId=task,
                      workerTaskUsage=self.usage.summary(task, attempt), workerResultVersion=1, taskState=task_state))
        principal = json.loads(self.row(task)['payload']).get('principal', '')
        if principal.startswith('agent:'):
            payload['recipient'] = principal[len('agent:'):]
        # Legacy reports use inbox IDs. Allocate below all existing IDs and persist an
        # attempt mapping so a retry/restart never collides with history or rewrites text.
        report_id = self.db.execute('SELECT min(coalesce(min(id),0),0)-1 FROM reports').fetchone()[0]
        self.db.execute('INSERT INTO reports(id,payload) VALUES (?,?)', (report_id, json.dumps(payload)))
        self.db.execute('INSERT INTO task_attempt_reports VALUES (?,?)', (attempt, report_id))
        if self.cfg.get('board_chat') and self.cfg.get('board_chat_transport') == 'conversation':
            # Keep the final operational summary in chat too. Raw answers and private
            # artifacts remain in the activity/review store, never auto-published here.
            result = dict(requestId=str(uuid.uuid5(uuid.NAMESPACE_URL,
                f'agentboard-conversation-result:{binding(self.cfg)}:{task}:{attempt}')),
                kind='result', taskId=task, runId=attempt, resultState='cancelled' if state == 'cancelled' else task_state,
                body=f'Task #{task}: {label}. This does not complete or accept the task; review the saved result and evidence.')
            conversation_id = report_id - 1
            self.db.execute('INSERT INTO reports(id,payload) VALUES (?,?)', (conversation_id, json.dumps(result)))

    def end(self, task, attempt, state, task_state, question=None):
        # A failed outbox insert must also roll back the terminal state. Otherwise a
        # restart would see finished execution with no recoverable notification.
        with self.db:
            self.db.execute('UPDATE task_attempts SET state=? WHERE attempt=?', (state, attempt))
            if question is None:
                self.db.execute('UPDATE task_work SET state=? WHERE task=?', (task_state, task))
            else:
                self._wait(task, task_state, question)
            self.queue_report(task, attempt, state, task_state)

    def publish(self, board):
        from board_listener import BoardUnavailable, ListenerError
        row = self.db.execute("SELECT * FROM task_questions WHERE state='pending' ORDER BY task,generation LIMIT 1").fetchone()
        if not row:
            return
        with self.db:
            self.db.execute("UPDATE task_questions SET state='sending' WHERE task=? AND generation=?",
                            (row['task'], row['generation']))
        try:
            payload = json.loads(row['payload'])
            from urllib.parse import quote
            path = '/agents/' + quote(self.cfg['agent_id'], safe='') + '/worker-conversation' if 'requestId' in payload else '/messages'
            result = board.request(path, payload)
            if type(result.get('id')) is not int or result['id'] <= 0:
                raise ListenerError('Decision question receipt missing.')
        except (BoardUnavailable, ListenerError):
            with self.db:
                self.db.execute("UPDATE task_questions SET state='uncertain' WHERE task=? AND generation=?",
                                (row['task'], row['generation']))
            return  # Never replay an uncertain publication; the journal retains its immutable key.
        with self.db:
            self.db.execute("UPDATE task_questions SET state='sent',message=? WHERE task=? AND generation=?",
                            (result['id'], row['task'], row['generation']))

    def accept_messages(self, board, page, stopped):
        for item in page.get('items', []):
            body = item.get('body', '')
            match = re.fullmatch(r'(?:/accept|(?:please )?(?:start|implement|do|work on)) #([1-9][0-9]*)[.!]?', body.strip(), re.I) if isinstance(body, str) else None
            if not match or type(item.get('id')) is not int or stopped():
                continue
            key = 'task-accept-message:' + str(item['id'])
            if self.store.get(key):
                continue
            fresh = board.fresh(item['id'])
            if (fresh.get('body') != body or fresh.get('recipient') != self.cfg['agent_id']
                    or fresh.get('channel') != self.cfg['channel'] or self.store.gate(fresh) is not None
                    or fresh.get('kind') not in ('message', 'handoff') or stopped()):
                continue
            from board_listener import ListenerError
            try:
                self.accept_existing(board, int(match[1]))
            except ListenerError:
                outcome = 'not queued: check current assignment, file scope, conflicts and sender permissions'
            else:
                outcome = 'accepted; existing task state and turn budget retained'
            with self.db:
                self.store.set(key, outcome)
                if self.cfg.get('report_results'):
                    # Persist a receipt with the existing retry-safe outbox, so a blocked
                    # start request is visible without repeating the command or its writes.
                    report_id = self.db.execute('SELECT min(coalesce(min(id),0),0)-1 FROM reports').fetchone()[0]
                    payload = dict(channel=self.cfg['channel'], sender=self.cfg['agent_id'],
                        kind='update', format='text', replyTo=item['id'],
                        body=f'Task #{match[1]}: {outcome}. This does not complete the task or approve host tools.',
                        clientMessageId=str(uuid.uuid4()))
                    principal = fresh.get('principal', '')
                    if principal.startswith('agent:'):
                        payload['recipient'] = principal[len('agent:'):]
                    self.db.execute('INSERT INTO reports(id,payload) VALUES (?,?)',
                                    (report_id, json.dumps(payload)))

    def decisions(self, board, page, stopped):
        if self.cfg.get('board_chat_transport') == 'conversation':
            from board_conversation import task_decisions
            task_decisions(self, board, stopped)
        for item in page.get('items', []):
            if type(item.get('id')) is not int or item['id'] <= 0:
                continue
            question = next((q for q in self.db.execute("SELECT q.* FROM task_questions q JOIN task_work t ON t.task=q.task "
                "AND t.generation=q.generation WHERE q.state='sent' AND q.message=?", (item.get('replyTo'),)).fetchall()
                             if 'requestId' not in json.loads(q['payload'])), None)
            if not question or self.db.execute('SELECT 1 FROM task_decisions WHERE message=?', (item['id'],)).fetchone():
                continue
            message = board.fresh(item['id'])
            row = self.row(question['task'])
            if (message.get('id') != item['id'] or message.get('replyTo') != question['message']
                    or self.store.gate(message) is not None or message.get('recipient') != self.cfg['agent_id']
                    or message.get('channel') != self.cfg['channel'] or message.get('format', 'text') != 'text'
                    or message.get('kind') not in ('message', 'answer') or not self.current(board, row) or stopped()):
                continue
            body = message.get('body', '')
            if not isinstance(body, str) or len(body) > 8000:
                continue
            match = re.fullmatch(r'/(resume|extend|stop) #([1-9][0-9]*)(?:ⓘ)?(?: (.+))?', body.strip(), re.DOTALL)
            if not match or int(match[2]) != row['task']:
                continue
            action, answer = match[1], match[3]
            # Delegation permits clarification only; owner-only budget/stop decisions remain separate.
            if (message.get('principal') != self.policy['decision_principal'] and not (
                    action == 'resume' and message.get('principal') in self.policy.get('resume_principals', []))):
                continue
            with self.db:
                if action == 'stop' and not answer:
                    self.db.execute("UPDATE task_work SET state='stopped' WHERE task=?", (row['task'],))
                elif action == 'extend' and row['state'] == 'exhausted' and answer and re.fullmatch(r'[1-9]|10', answer):
                    self.db.execute("UPDATE task_work SET state='ready',allowance=allowance+?,answer=? WHERE task=?",
                                    (int(answer), body, row['task']))
                elif action == 'resume' and answer and row['state'] == 'waiting' and row['used'] < row['allowance']:
                    self.db.execute("UPDATE task_work SET state='ready',answer=? WHERE task=?", (answer, row['task']))
                else:
                    continue
                self.db.execute('INSERT INTO task_decisions VALUES (?,?)', (message['id'], row['task']))
                self.db.execute("UPDATE task_questions SET state='answered' WHERE task=? AND generation=?",
                                (row['task'], row['generation']))

    def next(self):
        rows = self.db.execute('SELECT * FROM task_work ORDER BY task').fetchall()
        for row in rows:
            if row['state'] != 'ready':
                continue
            if row['used'] >= row['allowance']:
                self.wait(row['task'], 'exhausted')
                continue
            if row['phase'] == 'plan':
                return row
            paths = json.loads(row['payload'])['authorized_task']['pathPrefixes']
            conflicts = [other for other in rows if other['task'] != row['task'] and
                         other['state'] not in ('ready', 'refused', 'accepted') and
                         # A read-only plan has no edits to protect. A blocked, never-executed
                         # task must not reserve its proposed files ahead of unrelated work.
                         not (other['state'] in ('blocked', 'scope-blocked') and not self.db.execute(
                             "SELECT 1 FROM task_attempts WHERE task=? AND state!='planned' AND phase!='plan'", (other['task'],)).fetchone()) and
                         any(overlaps(a, b) for a in paths for b in
                             json.loads(other['payload'])['authorized_task']['pathPrefixes'])]
            if not conflicts:
                return row
            self.notice(row['task'], 'blocked: overlapping pending work or review on ' + ', '.join('#' + str(other['task']) for other in conflicts))

    def reserve(self, task):
        from board_listener import ListenerError
        attempt = str(uuid.uuid4())
        with self.db:
            changed = self.db.execute("UPDATE task_work SET state='running',used=used+1 WHERE task=? "
                                      "AND state='ready' AND used<allowance", (task,)).rowcount
            if changed != 1:
                raise ListenerError('Task budget reservation refused.')
            self.db.execute('INSERT INTO task_attempts(attempt,task,state,phase,reserved_at) VALUES (?,?,?,?,?)',
                            (attempt, task, 'running', self.row(task)['phase'], time.time()))
            # A historical blocker is not the current state once dispatch is reserved.
            self.db.execute('DELETE FROM task_intake_status WHERE task=?', (task,))
        return attempt

    def finish(self, task, attempt, answer):
        try:
            outcome = json.loads(answer)
        except (TypeError, ValueError):
            outcome = {}
        if (not isinstance(outcome, dict) or set(outcome) - {'outcome', 'question'}
                or outcome.get('outcome') not in ('complete', 'continue', 'clarification', 'permission', 'stop', 'failed', 'uncertain')
                or not isinstance(outcome.get('question', ''), str)):
            outcome = {}
        state = outcome.get('outcome')
        if state == 'complete':
            self.end(task, attempt, 'finished', 'review')
        elif state in ('failed', 'uncertain'):
            self.end(task, attempt, state, 'quarantined')
        elif state == 'stop':
            self.end(task, attempt, 'stopped', 'stopped')
        elif state == 'permission':
            self.end(task, attempt, 'finished', 'permission', outcome.get('question', ''))
        elif state == 'continue' and self.row(task)['used'] < self.row(task)['allowance']:
            self.end(task, attempt, 'finished', 'ready')
        elif self.row(task)['used'] >= self.row(task)['allowance']:
            self.end(task, attempt, 'finished', 'exhausted', outcome.get('question', ''))
        else:
            self.end(task, attempt, 'finished', 'waiting', outcome.get('question', 'Task completion is unclear. Review the private result.'))

    def summary(self):
        rows = self.db.execute('SELECT task,state,used,allowance FROM task_work ORDER BY task').fetchall()
        return [dict(row) for row in rows]


def run_tasks(cfg, store, board, seconds, execute, runner_factory, stop, stay_listening, capacity_provider, dispatch_preflight=None):
    from board_listener import BoardUnavailable, ListenerError, refresh_terminal_usage, dispatch_eligible
    from worker_status import StatusReporter
    if execute and not cfg['runner']['enabled']:
        raise ListenerError('Execution requires runner.enabled=true.')
    tasks = Tasks(store)
    from child_reviews import ChildReviews
    children = ChildReviews(tasks)
    board.verify()
    tasks.refresh_queue(board)
    discovery_at = time.monotonic() + 30
    with store.db:
        store.set('task-process-started', 0)
    deadline = float('inf') if stay_listening else time.monotonic() + seconds
    stopped = lambda: stop() or time.monotonic() >= deadline
    reporter = StatusReporter(cfg, board)
    from board_activity import ActivityReporter
    activity = ActivityReporter(store, board)
    active, runner, attempt, started, heartbeat = None, None, None, 0, 0
    permission_stop, refresh_at = False, 0
    clarification_stop = None
    usage_pending = False
    chat = None
    if cfg.get('board_chat'):
        from board_chat import create_chat
        chat = create_chat(store, board)
    failed = False
    report_flush_failed = False
    board_lost_at = None
    eligibility_wait = False
    try:
        while not stopped():
            # A task-local question or review does not stop intake of other work.
            # Report those barriers separately rather than labelling the whole host blocked.
            state = 'working' if active else ('awaiting-input' if eligibility_wait or permission_stop else 'listening')
            reporter.publish(state, active, tasks=tasks.summary())
            activity.tick(runner, active)
            if execute and cfg.get('report_results'):
                # Preserve the existing outbox's frozen payload, retry deadline and attempt
                # ceiling. A pending report must be delivered before fresh model dispatch.
                try:
                    store.flush_report(board)
                except (ListenerError, BoardUnavailable):
                    # The frozen payload replays one idempotency key and a pending report
                    # already blocks dispatch, so a report with retries left only waits for
                    # its stored deadline. Exiting made every outage need a manual restart;
                    # a bounded run still exits so its caller sees the failure.
                    pending = store.db.execute('SELECT attempts FROM reports WHERE sent=0 ORDER BY id LIMIT 1').fetchone()
                    if not stay_listening or pending is None or pending['attempts'] >= 5:
                        report_flush_failed = True
                        raise
            try:
                page = board.poll(store.cursor, min(2 if active else 25, max(1, int(deadline-time.monotonic())))
                                  if not stay_listening else (2 if active else 25))
                if (not isinstance(page, dict) or not isinstance(page.get('items'), list)
                        or type(page.get('nextCursor')) is not int or page['nextCursor'] < store.cursor
                        or any(not isinstance(m, dict) for m in page['items'])):
                    raise ListenerError('Invalid decision page; cursor unchanged.')
                ids = [m.get('id') for m in page['items']]
                if (any(type(i) is not int or i <= 0 or i > page['nextCursor'] for i in ids)
                        or ids != sorted(set(ids))):
                    raise ListenerError('Invalid decision page ordering; cursor unchanged.')
                # Answers are journalled before the shared cursor advances. A crash can reread
                # this page, but cannot extend a budget or consume an answer twice.
                if execute:
                    tasks.accept_messages(board, page, stopped)
                    children.revisions(board, page, stopped)
                    tasks.decisions(board, page, stopped)
                    children.receive(board, page)
                if active and chat:
                    chat.capture(page, runner, active)
                store.ingest(page)
                # Discovery reads several records per assignment. Chat polling must not
                # multiply that backlog scan until it exhausts the board's read budget.
                # Active authority is still checked separately on every iteration.
                if time.monotonic() >= discovery_at:
                    discovery_at = time.monotonic() + 30
                    tasks.refresh_queue(board)
                if execute:
                    tasks.publish(board)
                    if time.monotonic() >= refresh_at:
                        for saved in store.db.execute("SELECT * FROM task_work WHERE state IN ('ready','waiting','waiting_child','permission','exhausted')").fetchall():
                            fresh = tasks.current(board, saved)
                            if fresh is None:
                                tasks.defer_or_refuse(board, saved)
                            elif saved['state'] not in ('review', 'stopped'):
                                board.task_action(saved['task'], 'heartbeat')
                        refresh_at = time.monotonic() + 30
                if active:
                    fresh = tasks.current(board, tasks.row(active))
                    if fresh is None:
                        raise ListenerError('Active task authorization or scope changed; stopping globally.')
                    if time.monotonic() >= heartbeat:
                        board.task_action(active, 'heartbeat')
                        heartbeat = time.monotonic() + 30
                board_lost_at = None
            except BoardUnavailable as error:
                if active:
                    # The run is neither observed nor re-authorized until the board returns;
                    # its own timeout is enforced on the first status read afterwards.
                    board_lost_at = board_lost_at or time.monotonic()
                    if time.monotonic() - board_lost_at >= ACTIVE_BOARD_GRACE_SECONDS:
                        raise ListenerError('Board connection lost during task execution; reconcile before retry.') from error
                    until = time.monotonic() + 2
                else:
                    # Bound idle retries without a model call and remain responsive to a stop.
                    until = min(deadline, time.monotonic() + max(5, error.retry_after or 0))
                while time.monotonic() < until and not stop():
                    time.sleep(max(0, min(0.2, until-time.monotonic())))
                continue
            if active:
                status = runner.status()
                activity.tick(runner, active)
                if status in ('cancelled', 'completed'):
                    tasks.usage.finish(active, attempt, getattr(runner, 'metadata', {}))
                if (permission_stop or clarification_stop is not None) and status in ('cancelled', 'completed'):
                    runner.close()
                    tasks.end(active, attempt, 'permission-stopped' if permission_stop else 'clarification-stopped',
                        'permission' if permission_stop else 'waiting',
                        'A host tool permission request was refused. Host resolution cannot be verified by this runtime.'
                        if permission_stop else clarification_stop)
                    runner, active, attempt, permission_stop = None, None, None, False
                    clarification_stop = None
                    refresh_terminal_usage(cfg, board)
                    usage_pending = False
                elif not permission_stop and getattr(runner, 'permission_requested', False):
                    # An interrupt acknowledgement is not proof that tools stopped. Keep the
                    # global execution slot until the harness confirms the terminal event.
                    runner.interrupt()
                    permission_stop = True
                elif status in ('cancelled', 'completed') and chat and chat.stop_requested(attempt):
                    runner.close()
                    tasks.end(active, attempt, 'cancelled', 'stopped')
                    runner, active, attempt = None, None, None
                    refresh_terminal_usage(cfg, board)
                    usage_pending = False
                elif status == 'completed':
                    runner.close()
                    if tasks.row(active)['phase'] == 'plan':
                        tasks.finish_plan(active, attempt, runner.answer)
                        discovery_at = 0
                    else:
                        try:
                            result = json.loads(runner.answer)
                        except (ValueError, TypeError):
                            result = {}
                        if isinstance(result, dict) and result.get('outcome') == 'wait_for_child':
                            children.register(board, active, attempt, result)
                        else:
                            tasks.finish(active, attempt, runner.answer)
                    runner, active, attempt = None, None, None
                    refresh_terminal_usage(cfg, board)
                    usage_pending = False
                elif status == 'awaiting-input' and clarification_stop is None and not permission_stop:
                    # A live clarification tool must not monopolize the sole execution slot.
                    # Its answer belongs to a new bounded turn after confirmed termination.
                    clarification_stop = runner.pending_question['question']
                    runner.interrupt()
                elif status != 'running':
                    metadata = getattr(runner, 'metadata', {})
                    # Only a runner that proves its whole process tree ended leaves effects
                    # confined to this task's files. Anything less may still be writing, so it
                    # keeps the global stop; treating both alike let one crash halt every task.
                    if runner.close() is not True:
                        runner = None
                        raise ListenerError('Runner failed or requested unverified host input; automatic retry disabled.')
                    tasks.usage.finish(active, attempt, metadata, confirmed=False)
                    tasks.end(active, attempt, 'failed', 'quarantined')
                    runner, active, attempt = None, None, None
                    refresh_terminal_usage(cfg, board)
                    usage_pending = False
                elif chat and not permission_stop and clarification_stop is None:
                    chat.deliver(runner, active, stopped)
            if (execute and not active and not stopped()
                    and not store.attention() and not store.reports_pending()
                    and not store.db.execute("SELECT 1 FROM task_attempts a JOIN task_work w ON w.task=a.task WHERE a.state='uncertain' AND w.state='quarantined'").fetchone()):
                row = tasks.next()
                if row is None:
                    continue
                fresh = tasks.current(board, row)
                if fresh is None:
                    tasks.defer_or_refuse(board, row)
                    continue
                if capacity_provider is not None:
                    capacity = capacity_provider(json.loads(row['payload']), attempts=row['used'], lifetime_limit=row['allowance'])
                    if type(capacity) is not bool:
                        raise ListenerError('Capacity provider must return a boolean.')
                    if not capacity:
                        continue
                eligibility_wait = not dispatch_eligible(dispatch_preflight)
                if eligibility_wait:
                    reporter.publish('awaiting-input', tasks=tasks.summary())
                    continue
                if stopped():
                    break
                active = row['task']
                child_result = children.context(board, active)
                with store.db:
                    attempt = tasks.reserve(active)
                    children.consume(active)
                with store.db:
                    store.set('task-process-started', started + 1)
                board.task_action(active, 'heartbeat')
                children.started(active, attempt)
                planning = row['phase'] == 'plan'
                runner = runner_factory({**cfg['runner'], 'task_outcomes': True, 'scope_planning': planning,
                                         **({'mode': 'review'} if planning else {}),
                                         **({'board_chat': True} if cfg.get('board_chat') else {}),
                                         'task_paths': cfg['task_policy']['paths'] if planning else fresh['authorized_task']['pathPrefixes']})
                fresh = tasks.current(board, row)
                if not fresh or stopped():
                    raise ListenerError('Final task authorization unavailable or listener stopped; nothing dispatched.')
                # Clarification can replace the latest answer, but must not erase
                # the review requirements for the same authorized task.
                revision = store.get('task-revision:' + str(active))
                if revision:
                    fresh['task_revision'] = json.loads(revision)['note']
                if row['answer']:
                    fresh['task_decision'] = row['answer']
                # Each task has an isolated thread; a paused task cannot contaminate a peer's context.
                tasks.usage.begin(active)
                if stopped() or not tasks.current(board, row):
                    raise ListenerError('Task authorization changed or listener stopped during usage sampling; nothing dispatched.')
                usage_pending = True
                if child_result:
                    fresh['child_result'] = children.context(board, active, consumed=True)
                thread, turn = runner.start(fresh, attempt, None)
                with store.db:
                    store.db.execute('UPDATE task_attempts SET thread=?,turn=? WHERE attempt=?', (thread, turn, attempt))
                heartbeat = time.monotonic() + 30
                started += 1
    except BaseException:
        failed = True
        raise
    finally:
        # Close before recording, so a run whose process tree provably ended is kept to
        # its own task after a restart. A crash between the two leaves the attempt
        # 'running', which restart recovery already treats as uncertain.
        ended = False
        try:
            try:
                if runner:
                    ended = runner.close() is True
                    activity.tick(runner, active)
            finally:
                if active and attempt:
                    tasks.usage.finish(active, attempt, getattr(runner, 'metadata', {}), confirmed=False)
                    tasks.end(active, attempt, 'failed' if ended else 'uncertain', 'quarantined')
        finally:
            # Failure and stop paths may not reach another polling iteration. Send
            # their durable report after cleanup, never retry an earlier flush here.
            if execute and cfg.get('report_results') and not report_flush_failed:
                try:
                    store.flush_report(board)
                except (ListenerError, BoardUnavailable):
                    failed = True
            if usage_pending:
                refresh_terminal_usage(cfg, board)
            reporter.publish('failed' if failed or active else 'stopped', tasks=tasks.summary())
    return {**store.summary(), 'tasks': tasks.summary()}
