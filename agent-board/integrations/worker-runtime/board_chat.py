"""Run-scoped board replies, with durable receipts and no uncertain tool replay."""
import json
import uuid
import harnesses
from safe_detail import text


def create_chat(store, board):
    transport = store.cfg.get('board_chat_transport', 'channel')
    if transport == 'conversation':
        from board_conversation import BoardConversation
        return BoardConversation(store, board)
    if transport != 'channel':
        raise ValueError('Unsupported worker chat transport.')
    return BoardChat(store, board)


class BoardChat:
    def __init__(self, store, board):
        self.store, self.board, self.cfg = store, board, store.cfg
        self.live_steering = 'live_steering' in harnesses.resolve(self.cfg['runner'].get('harness', 'codex')).capabilities
        with store.db:
            store.db.execute("CREATE TABLE IF NOT EXISTS worker_chat(id INTEGER PRIMARY KEY, attempt TEXT NOT NULL, target INTEGER NOT NULL, state TEXT NOT NULL, receipt INTEGER NOT NULL DEFAULT 0)")

    def stop_requested(self, attempt):
        # The scheduler must not depend on a transport's private journal schema.
        return self.store.db.execute(
            "SELECT 1 FROM worker_chat WHERE attempt=? AND state='stop-requested'",
            (attempt,)).fetchone() is not None

    def post(self, key, body, kind='update', reply=None, receipt=None):
        # Freeze outbound text and its idempotency key before HTTP; never rebuild a changed retry.
        key = 'worker-chat-post:' + key
        value = self.store.get(key)
        if value is None:
            payload = dict(channel=self.cfg['channel'], sender=self.cfg['agent_id'], kind=kind,
                           format='text', body=body, clientMessageId=str(uuid.uuid4()))
            if reply is not None: payload['replyTo'] = reply
            if receipt is not None: payload['meta'] = {'workerControlReceipt': receipt}
            with self.store.db: self.store.set(key, json.dumps(dict(payload=payload)))
            value = self.store.get(key)
        saved = json.loads(value)
        if 'id' not in saved:
            result = self.board.request('/messages', saved['payload'])
            if type(result.get('id')) is not int: raise RuntimeError('Board chat receipt missing.')
            saved['id'] = result['id']
            with self.store.db: self.store.set(key, json.dumps(saved))
        return saved['id']

    def anchors(self, runner, task):
        attempt = runner.attempt
        guidance = ('Reply to this message to steer this run within its existing scope.' if self.live_steering else 'Live text steering is unavailable for this worker; answer clarification questions through their task reply flow.')
        anchor = self.post(attempt + ':run', f'Task #{task}: worker run active. {guidance} Reply /stop to cancel this run. Replies do not approve tools or change permissions.')
        result = {anchor: None}
        pending = runner.pending_question
        if pending:
            key = attempt + ':question:' + str(pending['call'])
            question = self.post(key, f'Task #{task}: clarification needed. Reply to this question to continue.\n\n' + text(pending['question'], 2000), 'question')
            result[question] = pending['call']
        return result

    def capture(self, page, runner, task):
        anchors = self.anchors(runner, task)
        with self.store.db:
            for message in page.get('items', []):
                if message.get('replyTo') in anchors and type(message.get('id')) is int:
                    self.store.db.execute('INSERT OR IGNORE INTO worker_chat(id,attempt,target,state) VALUES (?,?,?,?)',
                        (message['id'], runner.attempt, message['replyTo'], 'queued'))

    def deliver(self, runner, task, stopped=lambda: False):
        anchors = self.anchors(runner, task)
        rows = self.store.db.execute("SELECT * FROM worker_chat WHERE attempt=? ORDER BY id", (runner.attempt,)).fetchall()
        for row in rows:
            state = row['state']
            if state == 'queued':
                message = self.board.fresh(row['id'])
                allowed = (message.get('replyTo') == row['target'] and row['target'] in anchors
                    and message.get('channel') == self.cfg['channel']
                    and message.get('recipient') == self.cfg['agent_id']
                    and message.get('format', 'text') == 'text'
                    and message.get('kind') in ('message', 'answer')
                    and isinstance(message.get('body'), str) and 0 < len(message['body']) <= 8000
                    and self.store.gate(message) is None)
                current = self.board.get('/tasks/' + str(task))
                allowed = (allowed and current.get('state') == 'claimed'
                    and current.get('assignee') == self.cfg['agent_id']
                    and current.get('channel') == self.cfg['channel'])
                if stopped():
                    return
                if not allowed:
                    state = 'refused'
                elif message['body'].strip() != '/stop' and not self.live_steering:
                    state = 'unsupported'
                elif message['body'].strip() != '/stop' and anchors[row['target']] is None and runner.pending_question:
                    continue  # An answer must target the question, never an unrelated run message.
                else:
                    with self.store.db:
                        self.store.db.execute("UPDATE worker_chat SET state='uncertain' WHERE id=?", (row['id'],))
                    # A lost response must not deliver twice, even after a controller restart.
                    try:
                        if message['body'].strip() == '/stop':
                            runner.interrupt()
                            state = 'stop-requested'
                        elif anchors[row['target']] is not None:
                            runner.answer_question(text(message['body'], 8000), anchors[row['target']])
                            state = 'answer-sent'
                        else:
                            runner.steer(text(message['body'], 8000), str(uuid.uuid5(uuid.NAMESPACE_URL, runner.attempt + ':' + str(row['id']))))
                            state = 'steering-accepted'
                    except Exception:
                        state = 'uncertain'
                with self.store.db:
                    self.store.db.execute('UPDATE worker_chat SET state=? WHERE id=?', (state, row['id']))
            if state != 'queued' and not row['receipt']:
                label = {'unsupported': 'Live text steering is not supported by this worker. This reply was not delivered; use the task clarification flow or /stop.',
                         'stop-requested': 'Cancellation requested for this run; wait for its final status before assuming tools stopped.',
                         'answer-sent': 'Clarification answer sent to the waiting tool; execution outcome not yet known.',
                         'steering-accepted': 'Steering accepted by the active turn; execution outcome not yet known.',
                         'refused': 'Reply refused: authorization, task ownership or run target no longer matches.',
                         'uncertain': 'Delivery uncertain. No automatic retry; inspect this run before sending again.'}[state]
                self.post(runner.attempt + ':receipt:' + str(row['id']), label, reply=row['id'],
                          receipt=dict(version=1, runId=runner.attempt, taskId=task,
                                       messageId=row['id'], targetMessageId=row['target'], state=state))
                with self.store.db:
                    self.store.db.execute('UPDATE worker_chat SET receipt=1 WHERE id=?', (row['id'],))
            if state == 'stop-requested':
                return  # Never deliver queued answers or steering after cancellation.
            if state == 'uncertain':
                raise RuntimeError('Board chat delivery uncertain; operator review required.')
