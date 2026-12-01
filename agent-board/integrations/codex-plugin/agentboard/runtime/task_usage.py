"""Durable task telemetry, independent of scheduling and task acceptance."""
from datetime import datetime, timezone
import json
import math
import time
import uuid


def tokens(value):
    if not isinstance(value, dict):
        return {}
    return {key: value[key] for key in ('inputTokens', 'outputTokens')
            if type(value.get(key)) is int and 0 <= value[key] <= 9007199254740991}


def probe(cfg, salt):
    from worker_usage import collect, snapshot
    try:
        return collect(cfg, timeout=12, comparison_key=salt)
    except Exception:
        # Telemetry failure must never change a task's completion or stop outcome.
        return snapshot()


def instant(value):
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return parsed.timestamp() if parsed.tzinfo else None
    except (AttributeError, TypeError, ValueError, OverflowError):
        return None


def allowance(before, after, started, ended):
    result = dict(status='unavailable', basis='shared-account estimate',
                  beforeAt=before.get('observedAt'), afterAt=after.get('observedAt'), windows=[])
    a, b = instant(before.get('observedAt')), instant(after.get('observedAt'))
    if (before.get('status') != 'available' or after.get('status') != 'available'
            or not before.get('_account') or before.get('_account') != after.get('_account')
            or a is None or b is None or b < a
            or not 0 <= started-a <= 300 or not 0 <= ended-b <= 300):
        return result
    left, right = before.get('windows', []), after.get('windows', [])
    key = lambda w: (w.get('limitId'), w.get('windowDurationMins'), w.get('resetsAt'))
    if not left or {key(w) for w in left} != {key(w) for w in right}:
        return result
    for old in left:
        new = next(w for w in right if key(w) == key(old))
        reset = instant(old.get('resetsAt'))
        x, y = old.get('usedPercent'), new.get('usedPercent')
        if (reset is None or reset <= b or type(x) not in (int, float)
                or type(y) not in (int, float) or not math.isfinite(x) or not math.isfinite(y)
                or not 0 <= x <= y <= 100):
            return result
    result['status'] = 'available'
    result['windows'] = [dict(limitId=w['limitId'], windowDurationMins=w['windowDurationMins'],
        resetsAt=w['resetsAt'], percentagePoints=round(next(n['usedPercent'] for n in right if key(n) == key(w))-w['usedPercent'], 6)) for w in left]
    return result


class TaskUsage:
    def __init__(self, db, cfg):
        self.db, self.cfg = db, cfg
        db.executescript('''
            CREATE TABLE IF NOT EXISTS task_usage_start(task INTEGER PRIMARY KEY, salt TEXT NOT NULL,
              snapshot TEXT NOT NULL, started REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS task_usage_turn(attempt TEXT PRIMARY KEY, task INTEGER NOT NULL,
              tokens TEXT NOT NULL, snapshot TEXT NOT NULL, ended REAL NOT NULL);
        ''')

    def begin(self, task):
        if self.db.execute('SELECT 1 FROM task_usage_start WHERE task=?', (task,)).fetchone():
            return
        salt = str(uuid.uuid4())
        value = probe(self.cfg, salt)
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO task_usage_start VALUES (?,?,?,?)',
                            (task, salt, json.dumps(value), time.time()))

    def finish(self, task, attempt, metadata, *, confirmed=True):
        if self.db.execute('SELECT 1 FROM task_usage_turn WHERE attempt=?', (attempt,)).fetchone():
            return
        start = self.db.execute('SELECT salt FROM task_usage_start WHERE task=?', (task,)).fetchone()
        value = probe(self.cfg, start[0]) if start and confirmed else {}
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO task_usage_turn VALUES (?,?,?,?,?)',
                            (attempt, task, json.dumps(tokens(metadata)), json.dumps(value), time.time()))

    def summary(self, task, attempt):
        rows = self.db.execute('SELECT attempt,tokens,snapshot,ended FROM task_usage_turn WHERE task=? ORDER BY ended,attempt', (task,)).fetchall()
        start = self.db.execute('SELECT snapshot,started FROM task_usage_start WHERE task=?', (task,)).fetchone()
        current = next((r for r in rows if r[0] == attempt), None)
        counts = [tokens(json.loads(r[1])) for r in rows]
        total = {key: sum(c[key] for c in counts if key in c) for key in ('inputTokens', 'outputTokens') if any(key in c for c in counts)}
        attempts = self.db.execute('SELECT count(*) FROM task_attempts WHERE task=?', (task,)).fetchone()[0]
        estimate = (allowance(json.loads(start[0]), json.loads(current[2]), start[1], current[3])
                    if start and current else dict(status='unavailable', basis='shared-account estimate', windows=[]))
        if start:
            previous, sampled = json.loads(start[0]), start[1]
            for row in rows:
                following = json.loads(row[2])
                if allowance(previous, following, sampled, row[3])['status'] != 'available':
                    estimate.update(status='unavailable', windows=[])
                    break
                previous, sampled = following, row[3]
        if len(rows) != attempts:
            estimate.update(status='unavailable', windows=[])
        return dict(schemaVersion=1, attempt=attempt, basis='reported harness token counts',
                    turns=attempts, reportingTurns=sum(bool(c) for c in counts),
                    attemptTokens=tokens(json.loads(current[1])) if current else {}, totalTokens=total,
                    allowance=estimate)
