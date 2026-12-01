"""Opt-in board projection; durable snapshots, never a second dispatcher or tool channel."""
import json
import time
import uuid
from datetime import datetime, timezone
from safe_detail import run_record, text
import harnesses


def utc(value):
    try:
        return datetime.fromtimestamp(value, timezone.utc).isoformat().replace('+00:00', 'Z')
    except (TypeError, ValueError, OverflowError, OSError):
        return None


class ActivityReporter:
    def __init__(self, store, board):
        self.store, self.board, self.cfg = store, board, store.cfg
        self.enabled = self.cfg.get('report_activity') is True
        self.next_send = 0
        if self.enabled:
            with store.db:
                store.db.execute('CREATE TABLE IF NOT EXISTS worker_activity_outbox(run TEXT PRIMARY KEY, task INTEGER, sequence INTEGER NOT NULL, payload TEXT NOT NULL, sent INTEGER NOT NULL, updated REAL NOT NULL)')

    def save(self, run, task, content):
        uuid.UUID(run)
        content = dict(content, events=list(content['events']))
        trimmed = False
        while len(json.dumps(content).encode('utf-8')) > 138000 and content['events']:
            content['events'].pop(0)
            trimmed = True
        while len(json.dumps(content).encode('utf-8')) > 138000:
            content['answer'] = content['answer'][:len(content['answer']) // 2]
            trimmed = True
        if trimmed:
            content['events'] = [dict(kind='status', text='Earlier output omitted to fit the board activity size limit.', at=None)] + content['events'][-59:]
        row = self.store.db.execute('SELECT * FROM worker_activity_outbox WHERE run=?', (run,)).fetchone()
        previous = json.loads(row['payload']) if row else None
        # A refresh keeps controls fresh without emitting a write for every idle poll.
        if previous and all(previous.get(k) == v for k, v in content.items()) and (row['sent'] == -1 or time.time() - row['updated'] < 30):
            return
        sequence = row['sequence'] + 1 if row else 1
        payload = dict(content, schemaVersion=1, runId=run, sequence=sequence, taskId=task, observedAt=utc(time.time()))
        # Board.request uses ASCII-escaped JSON. Character limits alone undercount Unicode
        # by up to twelve bytes per code point and can strand a permanently oversized row.
        with self.store.db:
            self.store.db.execute('INSERT INTO worker_activity_outbox VALUES (?,?,?,?,0,?) ON CONFLICT(run) DO UPDATE SET sequence=excluded.sequence,payload=excluded.payload,sent=0,updated=excluded.updated',
                                  (run, task, sequence, json.dumps(payload), time.time()))
            self.store.db.execute('DELETE FROM worker_activity_outbox WHERE run NOT IN (SELECT run FROM worker_activity_outbox ORDER BY updated DESC LIMIT 100)')

    def capture(self, runner, task):
        if not self.enabled or not runner or not getattr(runner, 'live', None):
            return
        record = run_record(runner.live)
        run = record.get('attempt')
        if not run: return
        status = record.get('status', 'unknown')
        if status not in ('starting', 'running', 'awaiting-input', 'cancellation-requested', 'completed', 'cancelled', 'failed', 'interrupted', 'unknown'):
            status = 'unknown'
        events = []
        for item in record.get('items', [])[-60:]:
            detail = item.get('detail', {})
            # Only the already allowlisted projection is serialized; no raw events, prompts or environment.
            events.append(dict(kind=item['kind'], text=text(json.dumps(detail, ensure_ascii=False), 1900), at=utc(item.get('at'))))
        control = None
        if self.cfg.get('board_chat') and status in ('running', 'awaiting-input'):
            key = run + ':run'
            question = getattr(runner, 'pending_question', None)
            if question: key = run + ':question:' + str(question['call'])
            conversation = self.cfg.get('board_chat_transport') == 'conversation'
            saved = self.store.get(('worker-conversation-post:' if conversation else 'worker-chat-post:') + key)
            anchor = json.loads(saved).get('id') if saved else None
            if type(anchor) is int:
                control = dict(messageId=anchor, channel='' if conversation else self.cfg['channel'], mode='clarification' if conversation and question else 'run',
                               canSteer='live_steering' in harnesses.resolve(self.cfg['runner'].get('harness', 'codex')).capabilities)
                if conversation: control['transport'] = 'conversation'
        self.save(run, task, dict(status=status, events=events, answer=text(record.get('answer', ''), 15900), control=control))

    def tick(self, runner=None, task=None):
        if not self.enabled: return
        # Monitoring failure must never change execution, budgets, stop handling or result receipts.
        try:
            self.capture(runner, task)
            rows = self.store.db.execute("SELECT q.message,q.payload,t.task,t.state FROM task_questions q JOIN task_work t ON t.task=q.task AND t.generation=q.generation WHERE q.state='sent' AND t.state='waiting' LIMIT 20").fetchall()
            for question in rows:
                saved = json.loads(question['payload'])
                if 'requestId' in saved:
                    self.save(saved['runId'], question['task'], dict(status='awaiting-input', events=[], answer=saved['body'],
                        control=dict(messageId=question['message'], channel='', mode='clarification', canSteer=False, transport='conversation')))
                    continue
                row = self.store.db.execute('SELECT * FROM worker_activity_outbox WHERE task=? ORDER BY updated DESC LIMIT 1', (question['task'],)).fetchone()
                if row:
                    prior = json.loads(row['payload'])
                    self.save(row['run'], question['task'], dict(status='awaiting-input', events=prior['events'], answer=prior['answer'],
                        control=dict(messageId=question['message'], channel=self.cfg['channel'], mode='clarification', canSteer=False)))
            # Clear answered/stopped question controls even when no new model attempt is dispatched.
            for row in self.store.db.execute('SELECT a.*,t.state AS task_state FROM worker_activity_outbox a JOIN task_work t ON t.task=a.task').fetchall():
                prior = json.loads(row['payload'])
                if (prior.get('control') or {}).get('mode') == 'clarification' and row['task_state'] != 'waiting':
                    self.save(row['run'], row['task'], dict(status='completed' if row['task_state'] == 'review' else 'unknown', events=prior['events'], answer=prior['answer'], control=None))
            if time.monotonic() < self.next_send: return
            row = self.store.db.execute('SELECT * FROM worker_activity_outbox WHERE sent=0 ORDER BY updated LIMIT 1').fetchone()
            if not row: return
            self.next_send = time.monotonic() + 2
            try:
                result = self.board.request('/agents/me/worker-activity', json.loads(row['payload']), timeout=3)
            except Exception as error:
                if getattr(error, 'status', None) in (400, 409, 413):
                    # A rejected telemetry row must not starve every later run. Preserve it
                    # locally for diagnosis; a changed projection may create a new sequence.
                    with self.store.db:
                        self.store.db.execute('UPDATE worker_activity_outbox SET sent=-1 WHERE run=? AND sequence=?', (row['run'], row['sequence']))
                raise
            if result.get('accepted') is True and result.get('sequence') == row['sequence']:
                with self.store.db:
                    self.store.db.execute('UPDATE worker_activity_outbox SET sent=1 WHERE run=? AND sequence=?', (row['run'], row['sequence']))
        except Exception:
            self.next_send = time.monotonic() + 30
