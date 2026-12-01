"""Exact-attempt child review subscriptions; receipts are evidence, never work grants."""
import json
import re
from datetime import datetime


class ChildReviews:
    def __init__(self, tasks):
        self.tasks, self.db = tasks, tasks.db
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS child_review_waits(
                parent INTEGER PRIMARY KEY, child INTEGER NOT NULL, attempt TEXT NOT NULL,
                snapshot TEXT NOT NULL, receipt TEXT, state TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS child_review_receipts(
                message INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        """)
        if 'not_before' not in [r[1] for r in self.db.execute('PRAGMA table_info(child_review_waits)')]:
            self.db.execute('ALTER TABLE child_review_waits ADD COLUMN not_before REAL')

    @staticmethod
    def timestamp(value):
        try:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
            return parsed.timestamp() if parsed.tzinfo else None
        except (ValueError, TypeError, AttributeError, OverflowError):
            return None

    @staticmethod
    def snapshot(child):
        return {k: child.get(k) for k in ('id', 'parentId', 'assignee', 'assignedBy', 'revision', 'pathPrefixes')}

    def register(self, board, parent, attempt, outcome):
        from board_listener import ListenerError
        if set(outcome) - {'outcome', 'question', 'child_task', 'child_attempt'}:
            raise ListenerError('Unexpected child wait fields.')
        child_id, child_attempt = outcome.get('child_task'), outcome.get('child_attempt')
        if (type(child_id) is not int or child_id <= 0 or child_id == parent
                or ('child_attempt' in outcome and (not isinstance(child_attempt, str)
                or not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', child_attempt)))):
            raise ListenerError('Child wait requires a task and, when supplied, an exact attempt UUID.')
        prior = self.db.execute('SELECT child,attempt,state FROM child_review_waits WHERE parent=?', (parent,)).fetchone()
        reserved = self.db.execute('SELECT reserved_at FROM task_attempts WHERE attempt=? AND task=?', (attempt, parent)).fetchone()
        not_before = reserved['reserved_at'] if reserved else None
        if child_attempt is None and (not_before is None or (prior and prior['child'] == child_id)):
            raise ListenerError('Only an initial child wait can omit its attempt; revisions require an exact UUID.')
        if prior and prior['attempt'] == child_attempt and prior['state'] in ('satisfied', 'consumed'):
            raise ListenerError('This child attempt already supplied a review turn.')
        row = self.tasks.row(parent)
        if self.tasks.current(board, row) is None:
            raise ListenerError('Parent authority changed before dependency registration.')
        child = board.get('/tasks/' + str(child_id))
        if (child.get('parentId') != parent or not child.get('assignee')
                or child.get('assignedBy') != 'agent:' + self.tasks.cfg['agent_id']):
            raise ListenerError('Only a directly delegated child may satisfy this parent.')
        if child_attempt is None:
            created = self.timestamp(child.get('createdAt'))
            if created is None or created < not_before:
                raise ListenerError('An attempt-free wait requires a child created during this parent turn.')
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO child_review_waits '
                            '(parent,child,attempt,snapshot,receipt,state,not_before) VALUES (?,?,?,?,NULL,?,?)',
                (parent, child_id, child_attempt or '', json.dumps(self.snapshot(child)), 'pending', not_before))
            self.tasks.end(parent, attempt, 'finished',
                'waiting_child' if row['used'] < row['allowance'] else 'exhausted')

    def receive(self, board, page):
        # Persist before the inbox cursor advances; result-before-wait and restarts
        # use the same bounded retained receipt set rather than another model turn.
        for item in page['items']:
            meta = item.get('meta') or {}
            if not isinstance(meta, dict) or meta.get('workerResultVersion') != 1:
                continue
            fresh = board.fresh(item['id'])
            if fresh != item:
                # Poll envelopes may add routing fields; compare only immutable evidence.
                keys = ('id', 'principal', 'recipient', 'channel', 'kind', 'meta')
                if any(fresh.get(k) != item.get(k) for k in keys):
                    continue
            if (fresh.get('kind') != 'update' or fresh.get('recipient') != self.tasks.cfg['agent_id']
                    or fresh.get('channel') != self.tasks.cfg['channel']):
                continue
            with self.db:
                self.db.execute('INSERT OR IGNORE INTO child_review_receipts VALUES (?,?)',
                                (fresh['id'], json.dumps(fresh)))
                self.db.execute('DELETE FROM child_review_receipts WHERE message NOT IN '
                                '(SELECT message FROM child_review_receipts ORDER BY message DESC LIMIT 200)')
        self.refresh(board)

    def refresh(self, board):
        for wait in self.db.execute("SELECT * FROM child_review_waits WHERE state='pending'").fetchall():
            row = self.tasks.row(wait['parent'])
            if row['state'] != 'waiting_child':
                continue
            child = board.get('/tasks/' + str(wait['child']))
            if self.snapshot(child) != json.loads(wait['snapshot']):
                self.tasks.notice(row['task'], 'Child assignment changed; review dependency explicitly.')
                continue
            bound_attempt = wait['attempt']
            for saved in self.db.execute('SELECT payload FROM child_review_receipts ORDER BY message').fetchall():
                receipt = json.loads(saved['payload']); meta = receipt['meta']
                if (meta.get('taskId') != wait['child']
                        or receipt.get('principal') != 'agent:' + child['assignee']):
                    continue
                fresh = board.fresh(receipt['id'])
                if any(fresh.get(k) != receipt.get(k) for k in ('principal','recipient','channel','kind','meta')):
                    continue
                if not bound_attempt:
                    # Bind only a new child's start, not a terminal result or a historical
                    # receipt. The durable binding survives restart and never follows a retry.
                    stamp = self.timestamp(fresh.get('createdAt'))
                    candidate = meta.get('dispatchCorrelation')
                    if (meta.get('taskState') != 'running' or stamp is None
                            or stamp < wait['not_before']
                            or not isinstance(candidate, str)
                            or not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', candidate)
                            or self.tasks.current(board, row) is None):
                        continue
                    bound_attempt = candidate
                    with self.db:
                        self.db.execute("UPDATE child_review_waits SET attempt=? WHERE parent=? AND attempt=''",
                                        (bound_attempt, row['task']))
                if meta.get('dispatchCorrelation') != bound_attempt:
                    continue
                if meta.get('taskState') in ('running', 'ready', 'waiting_child'):
                    continue
                if meta.get('taskState') != 'review':
                    self.tasks.notice(row['task'], 'Child did not finish reviewable output; explicit reconciliation needed.')
                    continue
                if self.tasks.current(board, row) is None or row['used'] >= row['allowance']:
                    continue
                with self.db:
                    self.db.execute("UPDATE child_review_waits SET state='satisfied',receipt=? WHERE parent=? AND state='pending'",
                                    (json.dumps(receipt), row['task']))
                    self.db.execute("UPDATE task_work SET state='ready' WHERE task=? AND state='waiting_child'", (row['task'],))
                break

    def context(self, board, parent, consumed=False):
        from board_listener import ListenerError
        wait = self.db.execute("SELECT * FROM child_review_waits WHERE parent=? AND state=?", (parent, 'consumed' if consumed else 'satisfied')).fetchone()
        if not wait:
            return None
        child = board.get('/tasks/' + str(wait['child']))
        receipt = json.loads(wait['receipt']); fresh = board.fresh(receipt['id'])
        if (self.snapshot(child) != json.loads(wait['snapshot'])
                or any(fresh.get(k) != receipt.get(k) for k in ('principal','recipient','channel','kind','meta'))):
            raise ListenerError('Child review evidence changed before dispatch.')
        return dict(task=wait['child'], attempt=wait['attempt'], message=receipt['id'],
                    notice='Execution receipt only. Independently inspect artifacts before acceptance.')

    def consume(self, parent):
        self.db.execute("UPDATE child_review_waits SET state='consumed' WHERE parent=? AND state='satisfied'", (parent,))

    def started(self, task, attempt):
        import uuid
        if not self.tasks.cfg.get('report_results'):
            return
        row = self.tasks.row(task)
        payload_task = json.loads(row['payload'])
        if not payload_task.get('authorized_task', {}).get('parentId'):
            return
        principal = payload_task.get('principal', '')
        if not principal.startswith('agent:'):
            return
        payload = dict(channel=self.tasks.cfg['channel'], sender=self.tasks.cfg['agent_id'],
            recipient=principal[6:], kind='update', format='text',
            body=f'Task #{task}: execution attempt {attempt} reserved. This is not completion.',
            clientMessageId=str(uuid.uuid5(uuid.NAMESPACE_URL, 'worker-start:' + attempt)),
            meta=dict(workerResultVersion=1, taskId=task, dispatchCorrelation=attempt, taskState='running'))
        with self.db:
            report_id = self.db.execute('SELECT min(coalesce(min(id),0),0)-1 FROM reports').fetchone()[0]
            self.db.execute('INSERT INTO reports(id,payload) VALUES (?,?)', (report_id, json.dumps(payload)))

    def revisions(self, board, page, stopped):
        # Unlike ordinary clarification, revision is an explicit host capability.
        from board_listener import ListenerError
        for item in page['items']:
            if stopped():
                return
            if self.db.execute('SELECT 1 FROM task_decisions WHERE message=?', (item['id'],)).fetchone():
                continue
            match = re.fullmatch(r'/revise #(\d+) ([0-9a-f-]{36}) (.{1,2000})', item.get('body', ''), re.S)
            if not match:
                continue
            message = board.fresh(item['id'])
            if (message.get('body') != item.get('body') or message.get('principal') not in self.tasks.policy.get('revision_principals', [])
                    or message.get('principal') not in self.tasks.cfg['senders'] or message.get('givesWork') is not True
                    or message.get('recipient') != self.tasks.cfg['agent_id'] or message.get('channel') != self.tasks.cfg['channel']):
                continue
            task, attempt, note = int(match[1]), match[2], match[3]
            row = self.tasks.row(task)
            latest = self.db.execute('SELECT attempt,state FROM task_attempts WHERE task=? ORDER BY rowid DESC LIMIT 1', (task,)).fetchone()
            if not row or row['state'] != 'review' or not latest or latest['attempt'] != attempt or latest['state'] != 'finished':
                continue
            try:
                with self.db:
                    self.tasks.request_revision(board, task, note)
                    self.db.execute('INSERT INTO task_decisions VALUES (?,?)', (message['id'], task))
            except ListenerError:
                self.tasks.notice(task, 'Revision refused; scope, budget or reconciliation requires review.')
