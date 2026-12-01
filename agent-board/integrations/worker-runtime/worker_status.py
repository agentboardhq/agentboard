"""Opt-in, bounded lifecycle snapshots; reporting never grants work or retries a turn."""
from datetime import datetime, timezone
import time
import json


def task_queue(rows):
    """Expose scheduler state without copying private journal fields or completed history."""
    states = {'ready', 'running', 'waiting', 'waiting_child', 'permission', 'exhausted',
              'review', 'quarantined', 'blocked', 'scope-blocked', 'stopped', 'failed'}
    items = []
    for row in rows:
        if row.get('state') in ('accepted', 'refused'):
            continue
        task = row.get('task')
        if type(task) is not int or not 0 < task <= 2147483647:
            continue
        item = {'taskId': task, 'state': row['state'] if row.get('state') in states else 'unknown'}
        for source, target in (('used', 'turnsUsed'), ('allowance', 'turnAllowance')):
            value = row.get(source)
            if type(value) is int and 0 <= value <= 2147483647:
                item[target] = value
        items.append(item)
    items.sort(key=lambda item: (item['state'] != 'running', item['taskId']))
    return {'items': items[:50], 'total': len(items), 'truncated': len(items) > 50}


class StatusReporter:
    def __init__(self, cfg, board, *, clock=None):
        self.enabled = cfg.get('report_status') is True
        self.board = board
        self.clock = clock or time.monotonic
        self.harness = cfg.get('runner', {}).get('harness', 'codex')
        self.mode = cfg.get('runner', {}).get('mode', 'review')
        self.last = None
        self.next_at = 0

    def publish(self, status, task_id=None, *, tasks=None):
        if not self.enabled:
            return
        # Never forward exception text, command lines, paths or model output. Unknown
        # harness plugins keep running locally without inventing a supported report.
        if (status not in ('listening', 'working', 'awaiting-input', 'stopped', 'failed', 'unknown')
                or self.harness not in ('codex', 'claude', 'antigravity')
                or self.mode not in ('review', 'execute')):
            return
        task_id = task_id if type(task_id) is int and task_id > 0 and status in ('working', 'awaiting-input') else None
        queue = task_queue(tasks) if tasks is not None else None
        state = (status, task_id, json.dumps(queue, sort_keys=True))
        now = self.clock()
        if self.last == state and now < self.next_at:
            return
        # Throttle failed attempts too: an unavailable monitor must not become a
        # busy retry loop or prevent the listener's existing cleanup path.
        self.last, self.next_at = state, now + 30
        body = dict(schemaVersion=1, status=status,
                    observedAt=datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                    harness=self.harness, mode=self.mode, taskId=task_id)
        if queue is not None:
            body['taskQueue'] = queue
        try:
            self.board.request('/agents/me/worker-status', body, timeout=5)
        except Exception:
            pass
