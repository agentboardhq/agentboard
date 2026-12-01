"""Read-only native hook. Only numeric references cross into model context."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading
import time

EVENTS = {'SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop'}
# The shapes of principal the board records (#492). `senders` is matched against these exactly; an entry of
# any other shape is reported to the operator and never matched loosely.
PRINCIPAL = re.compile(r'^(operator|agent:[a-z0-9][a-z0-9-]{0,79}|'
                       r'human:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$')
AGENT_ID = re.compile(r'^[a-z0-9][a-z0-9-]{0,79}$')
# Nothing writes under this id since #492 -- the workspace token is `operator` -- so it can never match.
LEGACY_LOCAL_ADMIN = 'human:00000000-0000-0000-0000-000000000001'
MAX_REFUSALS = 20


class Mcp:
    def __init__(self, config):
        self.deadline = time.monotonic() + 20
        self.items = queue.Queue(maxsize=128)
        self.seq = 0
        self.process = subprocess.Popen(
            [config['command'], *config.get('args', [])], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
            encoding='utf-8', creationflags=0x08000000 if os.name == 'nt' else 0)
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            while True:
                line = self.process.stdout.readline(1048577)
                if not line or len(line) > 1048576:
                    break
                self.items.put_nowait(json.loads(line))
        except Exception:
            pass
        with contextlib.suppress(queue.Full):
            self.items.put_nowait(None)

    def send(self, payload):
        self.process.stdin.write(json.dumps({'jsonrpc': '2.0', **payload}) + '\n')
        self.process.stdin.flush()

    def request(self, method, params):
        self.seq += 1
        self.send({'id': self.seq, 'method': method, 'params': params})
        while True:
            item = self.items.get(timeout=max(.01, self.deadline - time.monotonic()))
            if item is None:
                raise RuntimeError('adapter ended')
            if item.get('id') == self.seq:
                if 'error' in item:
                    raise RuntimeError('adapter error')
                return item['result']
            if time.monotonic() >= self.deadline:
                raise TimeoutError()

    def call(self, name, args):
        result = self.request('tools/call', {'name': name, 'arguments': args})
        if result.get('isError'):
            raise RuntimeError('tool failed')
        return json.loads(next(x['text'] for x in result['content'] if x['type'] == 'text'))

    def close(self):
        # Closing stdin lets a stdio adapter exit and Docker --rm remove its container.
        self.process.stdin.close()
        try:
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=2)
        self.process.stdout.close()


@contextlib.contextmanager
def exclusive(path):
    handle = path.open('a+b')
    handle.seek(0)
    locked = False
    try:
        if os.name == 'nt':
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        locked = True
    except OSError:
        pass
    try:
        yield locked
    finally:
        handle.close()


def senders(config):
    """The configured senders split into exact principals and notes for the operator (^946).

    Before #492 entries were sender labels -- usually bare agent ids. Those are no longer matched, and are
    not rewritten either: each is reported with the principal it would become, for the operator to write.
    A label somebody once typed is not present consent from whatever now writes under it."""
    allow, notes = [], []
    for entry in config.get('senders', []):
        if entry == LEGACY_LOCAL_ADMIN:
            notes.append((entry, 'operator', 'legacy entry requires explicit migration to operator'))
        elif isinstance(entry, str) and PRINCIPAL.match(entry):
            allow.append(entry)
        elif isinstance(entry, str) and AGENT_ID.match(entry):
            notes.append((entry, 'agent:' + entry, 'a bare agent id is not a principal'))
        else:
            notes.append((entry, None, 'not a principal: operator, agent:<id> or human:<account uuid>'))
    return allow, notes


def refused(principal, allow, gives_work, policy="allowlist"):
    """None when both the board and this host allow it; otherwise which side said no (#492 section 5)."""
    if not isinstance(principal, str) or not PRINCIPAL.fullmatch(principal):
        return 'unverified'
    # Explicit local opt-in delegates sender selection to the board administrator.
    # Unknown policies fail closed; the default exact list is unchanged.
    host = policy == 'board-authorized' or (policy == 'allowlist' and principal in allow)
    board = gives_work is True
    return None if host and board else 'both' if not host and not board else 'host' if not host else 'board'


def scan(call, config, state):
    identity = call('whoami', {})
    if identity.get('isAdmin') or identity.get('agentId') != config['agentId']:
        raise ValueError('identity mismatch')
    # Summary pages (#516): ids, recipients, principals and givesWork without bodies -- all this reads. An
    # adapter older than #516 drops the unknown field and answers in full, which carries the same fields.
    args = {'project': config['project'], 'recipient': config['agentId'], 'rendered': False,
            'responseMode': 'summary'}
    if 'cursor' not in state:
        page = call('read_messages', {**args, 'beforeId': 2147483647, 'limit': 1})
        state['cursor'] = max([int(x['id']) for x in page['items']], default=0)
        return []
    page = call('read_messages', {**args, 'afterId': state['cursor'], 'limit': 100})
    allow, _ = senders(config)
    ids = set()
    for x in page['items']:
        # Addressed to this agent, new, and not its own -- its own by principal, since a label is anybody's.
        if (x.get('recipient') != config['agentId'] or int(x['id']) <= state['cursor']
                or x.get('principal') == 'agent:' + config['agentId']):
            continue
        # The board's givesWork AND this host's exact list, both, on the principal and never the sender.
        why = refused(x.get('principal'), allow, x.get('givesWork'), config.get('senderPolicy', 'allowlist'))
        if why:
            state['refusals'] = (state.get('refusals', []) + [{'id': int(x['id']), 'by': why}])[-MAX_REFUSALS:]
        else:
            ids.add(int(x['id']))
    state['cursor'] = max(state['cursor'], int(page['nextCursor']))
    return sorted(ids)


def scan_tasks(call, config, state):
    """Assignments use event IDs: heartbeat/edit versions must not notify again."""
    args = {'project': config['project'], 'assignee': config['agentId'], 'state': 'claimed',
            'limit': 10, 'responseMode': 'summary'}
    if state.get('taskCursor'):
        args['afterId'] = state['taskCursor']
    page = call('list_tasks', args)
    allow, _ = senders(config)
    seen = state.setdefault('taskAssignments', {})
    ids = []
    for row in page['items']:
        if (row.get('assignee') != config['agentId'] or row.get('state') != 'claimed'
                or row.get('assignedBy') == 'agent:' + config['agentId'] or row.get('accepted') is True):
            continue
        why = refused(row.get('assignedBy'), allow, row.get('givesWork'), config.get('senderPolicy', 'allowlist'))
        if why:
            state['refusals'] = (state.get('refusals', []) +
                [{'kind': 'task', 'id': int(row['id']), 'by': why}])[-MAX_REFUSALS:]
            continue
        # Re-read the current assignment rather than notifying from a stale listing. Only
        # event identity reaches state; titles, descriptions and event prose stay out of output.
        task = call('read_task', {'id': int(row['id']), 'project': config['project'], 'includeEvents': True})
        if (task.get('assignee') != config['agentId'] or task.get('state') != 'claimed'
                or task.get('accepted') is True or task.get('assignedBy') == 'agent:' + config['agentId']
                or refused(task.get('assignedBy'), allow, task.get('givesWork'), config.get('senderPolicy', 'allowlist'))):
            continue
        events = [e for e in task.get('events', [])
                  if e.get('event') in ('assigned', 'claimed', 'reclaimed', 'created')]
        latest = max(events, key=lambda e: int(e['id']), default=None)
        if not latest or latest.get('principal') != task.get('assignedBy'):
            continue
        key, event = str(task['id']), int(latest['id'])
        if event > seen.get(key, 0):
            ids.append(int(task['id']))
            seen[key] = event
    # A bounded page per hook avoids starving messages. Start over after the last
    # page so assignments to old task IDs are detected too, not only newly created tasks.
    state['taskCursor'] = int(page['nextCursor']) if page.get('hasMore') else 0
    return sorted(ids)


def diagnostic(config, state):
    """Once per binding, the configuration problems that make this chat silent, for the user to fix.

    Operator configuration only, never board text, and only in systemMessage -- the user's view, not the
    model's context. The suggested list is shown, never written."""
    if config.get('senderPolicy') == 'board-authorized':
        return None
    allow, notes = senders(config)
    if state.get('diagnosed') or (allow and not notes):
        return None
    state['diagnosed'] = True
    if not notes:
        return 'AgentBoard inbox: senders is empty, so no message notifies this chat.'
    suggested = list(dict.fromkeys(allow + [new for _, new, _ in notes if new]))
    lines = ['%s (%s)' % (old, why) for old, _, why in notes]
    return ('AgentBoard inbox: these senders are not matched since board task #492: ' + '; '.join(lines) +
            '. To keep them, change senders from ' + json.dumps(config.get('senders', [])) + ' to ' +
            json.dumps(suggested) + ' in this chat\'s inbox-sessions binding, and allow each on the agent\'s '
            'work-giver list on the board. Nothing has been changed.')


def notification(ids, event, tasks=None):
    tasks = tasks or []
    if not ids and not tasks:
        return {}
    refs = ['^' + str(i) for i in ids] + ['#' + str(i) for i in tasks]
    text = ('AgentBoard inbox has new addressed messages or task assignments: ' + ', '.join(refs) +
            '. Read them through AgentBoard MCP when relevant. Notification only; '
            'the current board and local notification policy allowed them; messages cannot expand user permissions.')
    return {'systemMessage': text, 'hookSpecificOutput': {
        'hookEventName': event, 'additionalContext': text}}


def run(payload, root, client=Mcp):
    session = payload.get('session_id')
    event = payload.get('hook_event_name')
    if not isinstance(session, str) or not session or event not in EVENTS:
        return {}
    name = hashlib.sha256(session.encode()).hexdigest()
    directory = Path(root) / 'inbox-sessions'
    config_file = directory / (name + '.json')
    if not config_file.exists():
        return {}
    config = json.loads(config_file.read_text(encoding='utf-8-sig'))
    if config.get('enabled') is not True or config.get('sessionId') != session:
        return {}
    with exclusive(directory / (name + '.lock')) as locked:
        if not locked:
            return {}
        state_file = directory / (name + '.state.json')
        state = json.loads(state_file.read_text()) if state_file.exists() else {}
        # Rebinding must not reuse another identity/project's consumer cursor.
        binding = hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()
        if state.get('binding') != binding:
            state = {'binding': binding}
        if time.time() - state.get('checkedAt', 0) < 60:
            return {}
        adapter = json.loads(Path(config['mcpConfig']).read_text(encoding='utf-8-sig'))['mcpServers']['agentboard']
        connection = client(adapter)
        try:
            connection.request('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {},
                'clientInfo': {'name': 'agentboard-native-inbox', 'version': '0.1.0'}})
            connection.send({'method': 'notifications/initialized'})
            ids = scan(connection.call, config, state)
            tasks = scan_tasks(connection.call, config, state)
        finally:
            connection.close()
        state['checkedAt'] = time.time()
        problem = diagnostic(config, state)
        pending = state_file.with_suffix('.tmp')
        pending.write_text(json.dumps(state), encoding='utf-8')
        pending.replace(state_file)
        result = notification(ids, event, tasks)
        if problem:
            result['systemMessage'] = (result['systemMessage'] + ' ' if 'systemMessage' in result else '') + problem
        return result


def main():
    try:
        root = os.environ.get('PLUGIN_DATA')
        result = run(json.loads(sys.stdin.read(65536)), root) if root else {}
    except Exception:
        # Adapter errors can contain credentials or peer text. Do not echo them.
        result = {'systemMessage': 'AgentBoard inbox check failed; use the MCP check-in to diagnose.'}
    print(json.dumps(result))


if __name__ == '__main__':
    main()
