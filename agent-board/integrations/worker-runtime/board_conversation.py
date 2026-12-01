"""Durable worker conversation transport; project messages never carry its controls."""
import json
import uuid
from urllib.parse import quote
import harnesses
from safe_detail import text


def task_decisions(tasks, board, stopped):
    """Resume a saved question without dispatching another model merely to read a reply."""
    store, db = tasks.store, tasks.db
    chat = BoardConversation(store, board)
    with db:
        db.execute('CREATE TABLE IF NOT EXISTS task_conversation_decisions(id INTEGER PRIMARY KEY, task INTEGER NOT NULL, run TEXT NOT NULL, state TEXT NOT NULL, receipt INTEGER NOT NULL DEFAULT 0)')
    cursor = int(store.get('task-conversation-cursor') or 0)
    page = board.get(chat.path + '?after=' + str(cursor) + '&limit=100')
    items = page.get('items')
    if not isinstance(items, list): raise RuntimeError('Invalid saved-question conversation page.')
    for item in items:
        if stopped(): return
        identity = item.get('id')
        if type(identity) is not int or identity <= cursor:
            raise RuntimeError('Saved-question cursor did not advance.')
        entry = item.get('entry') or {}
        if entry.get('kind') == 'command' and entry.get('action') == 'accept-review' and not db.execute('SELECT 1 FROM task_conversation_decisions WHERE id=?', (identity,)).fetchone():
            accept_review_decision(tasks, board, chat, identity, stopped)
        # Channel and conversation sequences can issue the same integer. Select the
        # namespace before choosing one question, or a legacy row can swallow a reply.
        question = next((q for q in db.execute("SELECT q.* FROM task_questions q JOIN task_work t ON t.task=q.task AND t.generation=q.generation WHERE q.state='sent' AND q.message=?", (entry.get('replyTo'),)).fetchall()
                         if 'requestId' in json.loads(q['payload'])), None)
        if question and entry.get('kind') == 'command' and not db.execute('SELECT 1 FROM task_conversation_decisions WHERE id=?', (identity,)).fetchone():
            saved = json.loads(question['payload'])
            if 'requestId' in saved:
                fresh = board.get(chat.path + '?after=' + str(identity - 1) + '&limit=1')
                message = next(iter(fresh.get('items', [])), {})
                current = message.get('entry') or {}
                row = tasks.row(question['task'])
                action, body = current.get('action'), current.get('body')
                principal = message.get('principal')
                allowed = (message.get('id') == identity and current.get('kind') == 'command'
                    and current.get('replyTo') == question['message'] and current.get('taskId') == row['task']
                    and current.get('runId') == saved.get('runId') and store.gate(message) is None
                    and isinstance(body, str) and len(body) <= 8000 and tasks.current(board, row)
                    and (principal == tasks.policy['decision_principal'] or
                         (action == 'answer' and principal in tasks.policy.get('resume_principals', []))))
                if stopped(): return
                state = 'refused'
                with db:
                    if allowed and action == 'answer' and body.strip() and row['state'] == 'waiting' and row['used'] < row['allowance']:
                        db.execute("UPDATE task_work SET state='ready',answer=? WHERE task=?", (body, row['task']))
                        state = 'answer-sent'
                    elif allowed and action == 'stop':
                        db.execute("UPDATE task_work SET state='stopped' WHERE task=?", (row['task'],))
                        state = 'stop-requested'
                    if state != 'refused':
                        db.execute("UPDATE task_questions SET state='answered' WHERE task=? AND generation=?", (row['task'], row['generation']))
                    db.execute('INSERT INTO task_conversation_decisions(id,task,run,state) VALUES (?,?,?,?)', (identity, row['task'], saved['runId'], state))
        cursor = identity
        with db: store.set('task-conversation-cursor', str(cursor))
    # Receipt failure must not undo or replay an already committed scheduler decision.
    for decision in db.execute('SELECT * FROM task_conversation_decisions WHERE receipt=0 ORDER BY id').fetchall():
        if stopped(): return
        receipt = chat.post('task-decision:' + str(decision['id']),
            {'answer-sent': 'Answer saved; task can continue within its remaining allowance.',
             'stop-requested': 'Saved task stopped; no new turn will be dispatched.',
             'review-accepted': 'Review acceptance recorded; spent turns preserved and this local review barrier cleared.',
             'refused': 'Decision refused; check current question, permissions and task state.'}[decision['state']],
            'receipt', decision['task'], decision['run'], decision['id'], decision['state'])
        with db: db.execute('UPDATE task_conversation_decisions SET receipt=? WHERE id=?', (receipt, decision['id']))


def accept_review_decision(tasks, board, chat, identity, stopped):
    from board_listener import ListenerError, BoardUnavailable
    message = next(iter(board.get(chat.path + '?after=' + str(identity - 1) + '&limit=1').get('items', [])), {})
    entry = message.get('entry') or {}
    task, run = entry.get('taskId'), entry.get('runId')
    if type(task) is not int or not isinstance(run, str):
        raise RuntimeError('Invalid review decision identity; cursor unchanged.')
    target = next(iter(board.get(chat.path + '?after=' + str(entry.get('replyTo', 0) - 1) + '&limit=1').get('items', [])), {})
    result = target.get('entry') or {}
    latest = tasks.db.execute('SELECT attempt,state FROM task_attempts WHERE task=? ORDER BY rowid DESC LIMIT 1', (task,)).fetchone()
    allowed = (message.get('id') == identity and entry.get('kind') == 'command'
        and entry.get('action') == 'accept-review' and tasks.store.gate(message) is None
        and message.get('principal') == tasks.policy['decision_principal']
        and target.get('id') == entry.get('replyTo') and target.get('principal') == 'agent:' + tasks.store.cfg['agent_id']
        and result.get('kind') == 'result' and result.get('resultState') == 'review'
        and result.get('taskId') == task and result.get('runId') == run
        and latest is not None and latest['attempt'] == run and latest['state'] == 'finished')
    if stopped():
        raise RuntimeError('Stopped before review decision; cursor unchanged.')
    if allowed:
        try:
            # Acceptance and its receipt ledger commit together, so a lost publication cannot
            # turn a successful review into a repeated action or a misleading refusal.
            tasks.accept_review(board, task, entry.get('body'), conversation_decision=(identity, run))
            return
        except BoardUnavailable:
            raise
        except ListenerError:
            pass
    with tasks.db:
        tasks.db.execute('INSERT INTO task_conversation_decisions(id,task,run,state) VALUES (?,?,?,?)', (identity, task, run, 'refused'))


class BoardConversation:
    def __init__(self, store, board):
        self.store, self.board, self.cfg = store, board, store.cfg
        self.path = '/agents/' + quote(self.cfg['agent_id'], safe='') + '/worker-conversation'
        self.live_steering = 'live_steering' in harnesses.resolve(self.cfg['runner'].get('harness', 'codex')).capabilities
        # Separate IDs and cursors prevent a legacy channel ID from becoming a chat command.
        with store.db:
            store.db.execute('CREATE TABLE IF NOT EXISTS worker_conversation_commands(id INTEGER PRIMARY KEY, attempt TEXT NOT NULL, task INTEGER NOT NULL, target INTEGER NOT NULL, state TEXT NOT NULL, receipt INTEGER NOT NULL DEFAULT 0)')

    def stop_requested(self, attempt):
        # The scheduler must not depend on a transport's private journal schema.
        return self.store.db.execute(
            "SELECT 1 FROM worker_conversation_commands WHERE attempt=? AND state='stop-requested'",
            (attempt,)).fetchone() is not None

    def post(self, key, body, kind='message', task=None, run=None, reply=None, receipt=None):
        key = 'worker-conversation-post:' + key
        value = self.store.get(key)
        if value is None:
            payload = dict(requestId=str(uuid.uuid4()), kind=kind, body=text(body, 15900))
            if task is not None: payload['taskId'] = task
            if run is not None: payload['runId'] = run
            if reply is not None: payload['replyTo'] = reply
            if receipt is not None: payload['receiptState'] = receipt
            with self.store.db: self.store.set(key, json.dumps(dict(payload=payload)))
            value = self.store.get(key)
        saved = json.loads(value)
        if 'id' not in saved:
            result = self.board.request(self.path, saved['payload'])
            if type(result.get('id')) is not int or result['id'] <= 0:
                raise RuntimeError('Worker conversation receipt missing.')
            saved['id'] = result['id']
            with self.store.db: self.store.set(key, json.dumps(saved))
        return saved['id']

    def anchors(self, runner, task):
        run = str(uuid.UUID(runner.attempt))
        anchor = self.post(run + ':run', f'Task #{task}: worker run active.', 'run', task, run)
        result = {anchor: None}
        if runner.pending_question:
            pending = runner.pending_question
            question = self.post(run + ':question:' + str(pending['call']), pending['question'], 'question', task, run)
            result[question] = pending['call']
        return result

    def capture(self, _channel_page, runner, task):
        anchors = self.anchors(runner, task)
        cursor = int(self.store.get('worker-conversation-cursor') or 0)
        page = self.board.get(self.path + '?after=' + str(cursor) + '&limit=100')
        items = page.get('items')
        if not isinstance(items, list): raise RuntimeError('Invalid worker conversation page.')
        # Advance only after validating and recording the entire page in one transaction.
        with self.store.db:
            for item in items:
                identity = item.get('id')
                if type(identity) is not int or identity <= cursor:
                    raise RuntimeError('Worker conversation cursor did not advance.')
                entry = item.get('entry') or {}
                if (entry.get('kind') == 'command' and entry.get('replyTo') in anchors
                        and entry.get('runId') == runner.attempt and entry.get('taskId') == task):
                    self.store.db.execute('INSERT OR IGNORE INTO worker_conversation_commands(id,attempt,task,target,state) VALUES (?,?,?,?,?)',
                        (identity, runner.attempt, task, entry['replyTo'], 'queued'))
                cursor = identity
            self.store.set('worker-conversation-cursor', str(cursor))

    def deliver(self, runner, task, stopped=lambda: False):
        anchors = self.anchors(runner, task)
        rows = self.store.db.execute('SELECT * FROM worker_conversation_commands WHERE attempt=? ORDER BY id', (runner.attempt,)).fetchall()
        for row in rows:
            state = row['state']
            if state == 'queued':
                page = self.board.get(self.path + '?after=' + str(row['id'] - 1) + '&limit=1')
                item = next(iter(page.get('items', [])), {})
                entry = item.get('entry') or {}
                action = entry.get('action')
                body = entry.get('body')
                allowed = (item.get('id') == row['id'] and entry.get('kind') == 'command'
                    and entry.get('replyTo') == row['target'] and row['target'] in anchors
                    and entry.get('runId') == runner.attempt and entry.get('taskId') == task
                    and action in ('answer', 'steer', 'stop') and isinstance(body, str)
                    and len(body) <= 8000 and (action == 'stop' or bool(body.strip()))
                    and self.store.gate(item) is None)
                current = self.board.get('/tasks/' + str(task))
                allowed = (allowed and current.get('state') == 'claimed'
                    and current.get('assignee') == self.cfg['agent_id']
                    and current.get('channel') == self.cfg['channel'])
                if stopped(): return
                if not allowed:
                    state = 'refused'
                elif action == 'steer' and not self.live_steering:
                    state = 'unsupported'
                elif action == 'answer' and anchors[row['target']] is None:
                    state = 'refused'
                elif action == 'steer' and (anchors[row['target']] is not None or runner.pending_question):
                    state = 'refused'
                else:
                    # Record uncertainty before touching the harness; a crash cannot replay a tool.
                    with self.store.db:
                        self.store.db.execute("UPDATE worker_conversation_commands SET state='uncertain' WHERE id=?", (row['id'],))
                    try:
                        if action == 'stop':
                            runner.interrupt()
                            state = 'stop-requested'
                        elif action == 'answer':
                            runner.answer_question(text(body, 8000), anchors[row['target']])
                            state = 'answer-sent'
                        else:
                            runner.steer(text(body, 8000), str(uuid.uuid5(uuid.NAMESPACE_URL, 'conversation:' + runner.attempt + ':' + str(row['id']))))
                            state = 'steering-accepted'
                    except Exception:
                        state = 'uncertain'
                with self.store.db:
                    self.store.db.execute('UPDATE worker_conversation_commands SET state=? WHERE id=?', (state, row['id']))
            if state != 'queued' and not row['receipt']:
                labels = {'unsupported': 'This worker does not support live guidance.',
                    'stop-requested': 'Stop requested; wait for confirmation that execution ended.',
                    'answer-sent': 'Answer sent to the waiting turn.',
                    'steering-accepted': 'Guidance accepted by the active turn.',
                    'refused': 'Command refused: current authority or target no longer matches.',
                    'uncertain': 'Delivery uncertain; inspect this run before sending again.'}
                self.post(runner.attempt + ':receipt:' + str(row['id']), labels[state], 'receipt',
                          task, runner.attempt, row['id'], state)
                with self.store.db:
                    self.store.db.execute('UPDATE worker_conversation_commands SET receipt=1 WHERE id=?', (row['id'],))
            if state == 'stop-requested': return
            if state == 'uncertain': raise RuntimeError('Conversation delivery uncertain; review required.')
