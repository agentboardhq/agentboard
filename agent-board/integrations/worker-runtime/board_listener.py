"""Durable, bounded AgentBoard intake. Execution requires two explicit opt-ins."""
import argparse
import contextlib
import hashlib
import json
import os
import re
from pathlib import Path
import signal
import ssl
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import harnesses
from worker_status import StatusReporter
from task_policy import validate_policy, scoped, run_tasks


CAPACITY_PROVIDER_VERSION = 1
# The authorization rule below, as a capability a host can require (#816): a message is work only when
# its server-set `principal` is on `senders` AND the board answers `givesWork: true`, at intake, again on
# a fresh read before the claim, and once more after the claim and runner construction. A host that
# embeds this listener checks this number rather than a function name, because a copy from before #492
# has the same functions and matches on the `sender` label anyone can type. Raise it only when the rule
# gets stricter; a host refuses any value it does not know.
WORK_GIVER_POLICY_VERSION = 1


class ListenerError(Exception):
    pass


# WHO MAY GIVE THIS WORKER WORK (#492, #512). The board records a server-set `principal` on every message
# -- agent:<id>, human:<account>, operator for the workspace token -- and answers `givesWork` for the agent
# reading it. A message is work only when BOTH agree: the board says this author may give this agent work,
# and the author's exact principal is on this host's `senders`. The `sender` label counts for nothing; the
# workspace token may type any name, a human's included. These are the shapes the board writes; any other
# entry is reported with its replacement and never matched loosely.
PRINCIPAL = re.compile(r'^(operator|agent:[a-z0-9][a-z0-9-]{0,79}|'
                       r'human:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$')
AGENT_ID = re.compile(r'^[a-z0-9][a-z0-9-]{0,79}$')
# Nothing writes under this id since #492: the workspace token is `operator`.
LEGACY_LOCAL_ADMIN = 'human:00000000-0000-0000-0000-000000000001'


def sender_policy(senders):
    """`senders` as configured, split into the principals that are matched and notes for the operator.

    Lists written before #492 named bare agent ids. Those are kept exactly as written -- this code never
    rewrites a configuration -- and match nothing; each note carries the principal it would become, so the
    fix is a copy rather than a guess. A label somebody once typed is not present consent from whatever now
    writes under it, so nothing is translated silently."""
    allow, notes = [], []
    for entry in senders:
        if entry == LEGACY_LOCAL_ADMIN:
            notes.append((entry, 'operator', 'legacy local administrator id; nothing writes under it since #492'))
        elif PRINCIPAL.match(entry):
            if entry not in allow:
                allow.append(entry)
        elif AGENT_ID.match(entry):
            notes.append((entry, 'agent:' + entry, 'a bare agent id is not a principal'))
        else:
            notes.append((entry, None, 'not a principal: operator, agent:<id> or human:<account uuid>'))
    return allow, notes


def migrated_senders(senders):
    """The list to change `senders` to: valid entries kept, legacy ones replaced, the rest dropped."""
    allow, notes = sender_policy(senders)
    return list(dict.fromkeys(allow + [new for _, new, _ in notes if new]))


class Refused(Exception):
    """A definite "no" on a fresh read: recorded as `refused`, never retried, and -- unlike an uncertain
    dispatch -- no reason to halt the worker."""
    def __init__(self, why):
        super().__init__(why)
        self.why = why


def fresh_refusal(store, now, row_id):
    """Why a request read again now may not run, or None. The SAME test intake applied -- still a request
    addressed here (unresolved, unchanged in kind and channel) AND still given by the board and this host --
    because a request answered or retargeted since it was queued is no more runnable than a revoked one."""
    if not isinstance(now, dict) or now.get('id') != row_id:
        return 'unverified'
    if not store.shaped(now):
        return 'request'
    return store.gate(now)


def refused(principal, allow, gives_work):
    """None when the board and this host both allow it; otherwise which side said no."""
    if not principal:
        return 'unverified'
    host, board = principal in allow, gives_work is True
    return None if host and board else 'both' if not host and not board else 'host' if not host else 'board'


def harness_for(runner):
    """The harness descriptor a runner block selects, defaulting to Codex.

    Resolved in one place so that config validation, the binding hash, the metadata label and the
    dispatch factory can never disagree about which harness a worker is. Reading the field
    separately at each of those four sites was the obvious alternative and the one that would
    eventually let a worker validate as one harness and report as another.
    """
    harness = harnesses.resolve(runner.get('harness', harnesses.DEFAULT) if isinstance(runner, dict) else harnesses.DEFAULT)
    if harness is None:
        raise ListenerError('runner.harness must name a registered harness: ' + ', '.join(sorted(harnesses.REGISTRY)) + '.')
    return harness


def load_config(path):
    cfg = json.loads(Path(path).read_text(encoding='utf-8'))
    required = {'version', 'board_url', 'board_id', 'agent_id', 'project', 'channel',
                'senders', 'state_file', 'initial_cursor', 'token_env', 'runner'}
    if isinstance(cfg, dict) and cfg.get('version') == 2:
        required |= {'credential_file', 'stop_file', 'lifetime_turn_limit'}
    optional = {'ca_file', 'report_results', 'report_status', 'report_activity', 'listen_assignments', 'board_chat', 'board_chat_transport', 'task_policy'} if isinstance(cfg, dict) and cfg.get('version') == 2 else set()
    if not isinstance(cfg, dict) or not required <= set(cfg) or set(cfg) - required - optional or type(cfg['version']) is not int or cfg['version'] not in (1, 2):
        raise ListenerError('Configuration must contain exactly the documented version-1 fields.')
    for key in ['board_url', 'board_id', 'agent_id', 'project', 'channel', 'token_env', 'state_file']:
        if not isinstance(cfg[key], str) or not cfg[key].strip():
            raise ListenerError(f'{key} must be a nonempty string.')
    url = urllib.parse.urlsplit(cfg['board_url'])
    if (url.scheme not in ('http', 'https') or not url.hostname or url.username or
            url.password or url.query or url.fragment or url.path not in ('', '/')):
        raise ListenerError('board_url must be an HTTP(S) origin without credentials.')
    if url.scheme == 'http' and url.hostname not in ('localhost', '127.0.0.1', '::1'):
        raise ListenerError('Non-loopback boards require HTTPS.')
    cfg['board_url'] = cfg['board_url'].rstrip('/')
    if not isinstance(cfg['senders'], list) or not cfg['senders'] or any(
            not isinstance(s, str) or not s for s in cfg['senders']):
        raise ListenerError('senders must be a nonempty list of exact principals (operator, agent:<id>, human:<uuid>).')
    # Default deny, said out loud: a worker none of whose senders is a principal would poll forever and
    # act on nothing, which looks exactly like a quiet inbox. The configuration is not rewritten.
    if not sender_policy(cfg['senders'])[0]:
        raise ListenerError('No entry in senders is a board principal since #492, so nothing could ever be '
                            'acted on. Change senders from ' + json.dumps(cfg['senders']) + ' to ' +
                            json.dumps(migrated_senders(cfg['senders'])) + ', and allow each on this '
                            "agent's work-giver list on the board.")
    if type(cfg['initial_cursor']) is not int or cfg['initial_cursor'] < 0:
        raise ListenerError('initial_cursor must be a nonnegative integer chosen explicitly.')
    if not Path(cfg['state_file']).is_absolute():
        raise ListenerError('state_file must be an absolute path in private local storage.')
    runner = cfg['runner']
    if not isinstance(runner, dict):
        raise ListenerError('runner fields do not match the version-1 contract.')
    # Resolve the harness before deciding which fields are required: each one names its own private
    # home directory, and a config for a harness that is not registered must fail here rather than
    # at dispatch, an hour later, with a turn already half started.
    harness = harness_for(runner)
    runner_fields = {'enabled', 'command', 'workspace', 'max_turns', 'turn_timeout_seconds'}
    # 'harness' is a version-2 field only. Version 1 predates the runner policy block entirely and
    # its field list is frozen; widening it would silently accept configs the v1 code path cannot
    # honour anyway.
    optional_runner = {'configured_model'} | ({'harness'} if cfg['version'] == 2 else set())
    if cfg['version'] == 2:
        runner_fields |= {'mode', 'authorization', 'task_ids', harness.home_field} | harness.required()
        optional_runner |= harness.optional()
        for key in ('credential_file', 'stop_file'):
            if not isinstance(cfg[key], str) or not Path(cfg[key]).is_absolute():
                raise ListenerError(f'{key} must be an absolute path.')
        if type(cfg['lifetime_turn_limit']) is not int or not 1 <= cfg['lifetime_turn_limit'] <= 100:
            raise ListenerError('lifetime_turn_limit must be 1..100; restarts never reset it.')
    if not runner_fields <= set(runner) or set(runner) - runner_fields - optional_runner:
        raise ListenerError('runner fields do not match the version-1 contract.')
    for key, (_, check) in harness.fields.items():
        problem = check(runner[key]) if key in runner else None
        if problem:
            raise ListenerError(f'runner.{key} {problem}.')
    if 'configured_model' in runner and (not isinstance(runner['configured_model'], str) or not runner['configured_model'].strip() or len(runner['configured_model']) > 200):
        raise ListenerError('runner.configured_model must be a nonempty model name of at most 200 characters.')
    if type(runner['enabled']) is not bool or not isinstance(runner['command'], list) or not runner['command']:
        raise ListenerError('runner needs a boolean enabled and an executable argument array.')
    if any(not isinstance(v, str) or not v for v in runner['command']):
        raise ListenerError('runner command arguments must be nonempty strings.')
    if not isinstance(runner['workspace'], str) or not Path(runner['workspace']).is_absolute() or not Path(runner['workspace']).is_dir():
        raise ListenerError('runner.workspace must be an existing absolute directory.')
    for key, low, high in [('max_turns', 1, 20), ('turn_timeout_seconds', 10, 3600)]:
        if type(runner[key]) is not int or not low <= runner[key] <= high:
            raise ListenerError(f'runner.{key} must be between {low} and {high}.')
    if cfg['version'] == 2:
        if runner['mode'] not in ('review', 'execute'):
            raise ListenerError('runner.mode must be review or execute.')
        if not isinstance(runner[harness.home_field], str) or not Path(runner[harness.home_field]).is_absolute():
            raise ListenerError(f'runner.{harness.home_field} must be a dedicated absolute directory.')
        home, workspace = Path(runner[harness.home_field]).resolve(), Path(runner['workspace']).resolve()
        if home.is_relative_to(workspace) or workspace.is_relative_to(home):
            raise ListenerError('Runner home and writable workspace must be separate.')
        for protected in (path, cfg['state_file'], cfg['credential_file'], cfg['stop_file']):
            if Path(protected).resolve().is_relative_to(workspace):
                raise ListenerError('Configuration, credentials and state must be outside the writable workspace.')
        if 'report_status' in cfg and type(cfg['report_status']) is not bool:
            raise ListenerError('report_status must be boolean.')
        if 'report_activity' in cfg and (type(cfg['report_activity']) is not bool or (cfg['report_activity'] and not cfg.get('task_policy'))):
            raise ListenerError('report_activity requires a boolean and an explicit task policy.')
        if 'report_results' in cfg and type(cfg['report_results']) is not bool:
            raise ListenerError('report_results must be boolean.')
        if 'ca_file' in cfg:
            ca = cfg['ca_file']
            if not isinstance(ca, str) or not Path(ca).is_absolute() or not Path(ca).is_file():
                raise ListenerError('ca_file must name an existing absolute PEM file.')
            if url.scheme != 'https' or Path(ca).resolve().is_relative_to(workspace):
                raise ListenerError('Custom CA requires HTTPS and storage outside the writable workspace.')
            try:
                ssl.create_default_context(cafile=ca)
            except (ssl.SSLError, OSError):
                raise ListenerError('Cannot load configured CA file.') from None
        if not isinstance(runner['authorization'], str) or not runner['authorization'].strip():
            raise ListenerError('A local operator authorization is required.')
        if not isinstance(runner['task_ids'], list) or any(type(t) is not int or t < 1 for t in runner['task_ids']):
            raise ListenerError('task_ids must be positive integer IDs.')
        if runner['mode'] == 'execute' and not runner['task_ids'] and not cfg.get('task_policy'):
            raise ListenerError('Execution requires an explicit local task allowlist.')
    if 'listen_assignments' in cfg and type(cfg['listen_assignments']) is not bool:
        raise ListenerError('listen_assignments must be boolean.')
    if cfg.get('listen_assignments') and (runner.get('mode') != 'execute' or not (runner.get('task_ids') or cfg.get('task_policy'))):
        raise ListenerError('Assignment listening requires execute mode and explicit task IDs.')
    if 'board_chat' in cfg and type(cfg['board_chat']) is not bool:
        raise ListenerError('board_chat must be boolean.')
    if cfg.get('board_chat_transport', 'channel') not in ('channel', 'conversation'):
        raise ListenerError('Unsupported worker chat transport.')
    if 'board_chat_transport' in cfg and not cfg.get('board_chat'):
        raise ListenerError('Worker chat transport requires board_chat.')
    if cfg.get('board_chat') and ('board_stop' not in harness.capabilities or runner.get('mode') != 'execute'):
        raise ListenerError('Board chat requires an execute worker with board control support.')
    validate_policy(cfg)
    return cfg


@contextlib.contextmanager
def exclusive_lock(path):
    """OS locks disappear on crashes; a stale PID file would require unsafe guessing."""
    path = Path(str(path) + '.lock')
    path.parent.mkdir(parents=True, exist_ok=True)
    file = open(path, 'a+b')
    file.seek(0)
    if os.fstat(file.fileno()).st_size == 0:
        file.write(b'0')
        file.flush()
    file.seek(0)
    try:
        if os.name == 'nt':
            import msvcrt
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        file.close()
        raise ListenerError('Another listener owns this state file.') from None
    try:
        yield
    finally:
        file.close()


def binding(cfg):
    # Changing filters under an old cursor silently skips work. Runner enablement alone may change.
    fields = {k: cfg[k] for k in ['board_url', 'board_id', 'agent_id', 'project', 'channel',
                                  'senders', 'initial_cursor', 'token_env']}
    # Hashed in the pre-#492 spelling: `agent:peer` and the legacy `peer` name the same sender. Otherwise the
    # migration #492 asks every operator to make would change the binding and strand that worker's queued
    # inbox behind "state belongs to another filter" -- and hashing the new spelling instead would change
    # the hash of every existing worker the moment this code shipped. This is identity for the cursor only;
    # authorization never reads it.
    fields['senders'] = [s[len('agent:'):] if s.startswith('agent:') else s for s in cfg['senders']]
    fields['runner_binding'] = {k: cfg['runner'][k] for k in ['command', 'workspace']}
    if cfg.get('version') == 2:
        # The harness name itself is deliberately absent from the hash. Each harness contributes its
        # own home-directory key, so switching harness already changes this dict and correctly
        # rejects the old state file. Adding a separate 'harness' key would instead have changed the
        # hash of every existing Codex worker the moment this code shipped, stranding live inboxes
        # behind "state belongs to another filter/runner binding".
        fields['policy'] = {k: cfg['runner'][k] for k in ['mode', 'authorization', 'task_ids', harness_for(cfg['runner']).home_field]}
    if cfg.get('ca_file'):
        fields['ca_sha256'] = hashlib.sha256(Path(cfg['ca_file']).read_bytes()).hexdigest()
    if cfg.get('report_results'):
        fields['report_results'] = True
    return hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def listener_meta(cfg):
    # These are the listener's own events (claims, heartbeats, releases, result reports), not the
    # model's, so the label is taken from configuration rather than from the running runner. A
    # runner that failed to start still has to produce correctly labelled release and attention
    # events, and asking a possibly absent runner for its label would leave those unlabelled.
    meta = {'harness': cfg['runner'].get('harness', harnesses.DEFAULT), 'producer': 'listener'}
    if cfg['runner'].get('configured_model'):
        meta['configuredModel'] = cfg['runner']['configured_model']
    return meta


# Statuses after which a request is no longer being worked on. needs-attention is finished EXECUTION
# awaiting a human, which is why it ends a run's clock without being success.
FINISHED = ('completed', 'cancelled', 'needs-attention', 'refused')


class Store:
    def __init__(self, cfg):
        self.cfg = cfg
        self.db = sqlite3.connect(cfg['state_file'])
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS inbox(
              board TEXT NOT NULL, id INTEGER NOT NULL, payload TEXT NOT NULL,
              status TEXT NOT NULL, attempt TEXT, thread_id TEXT, turn_id TEXT, note TEXT,
              PRIMARY KEY(board,id));
            CREATE TABLE IF NOT EXISTS reports(
              id INTEGER PRIMARY KEY, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
              sent INTEGER NOT NULL DEFAULT 0, retry_at REAL NOT NULL DEFAULT 0);
        ''')
        # When each request arrived, started and finished (#102), so a viewer can say how long work waited,
        # ran and has been idle from recorded transitions rather than from whatever is on screen now. Added
        # in place, nullable: a state file written before this keeps working, and its old rows simply have
        # no timing -- which the viewer reports as unavailable rather than guessing.
        columns = {row[1] for row in self.db.execute('PRAGMA table_info(inbox)')}
        for column in ('received_at', 'started_at', 'finished_at'):
            if column not in columns:
                self.db.execute(f'ALTER TABLE inbox ADD COLUMN {column} REAL')
        self.allow, self.sender_notes = sender_policy(cfg['senders'])
        known = self.get('binding')
        if known and known != binding(cfg):
            self.db.close()
            raise ListenerError('State belongs to another filter/runner binding; choose a new state file.')
        with self.db:
            self.set('binding', binding(cfg))
            if self.get('cursor') is None:
                self.set('cursor', str(cfg['initial_cursor']))
            # A lost response can hide a running turn. Never retry it without a human reconciliation.
            self.db.execute("UPDATE inbox SET status='needs-attention', note='Restart during dispatch; inspect runner history before retrying.' WHERE status IN ('starting','dispatched')")
            if cfg.get('report_results'):
                for row in self.db.execute("SELECT id FROM inbox WHERE status='needs-attention' AND attempt IS NOT NULL").fetchall():
                    self.queue_report(row['id'], 'needs-attention')

    def get(self, key):
        row = self.db.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
        return row[0] if row else None

    def set(self, key, value):
        self.db.execute('INSERT OR REPLACE INTO settings VALUES (?,?)', (key, str(value)))

    @property
    def cursor(self):
        return int(self.get('cursor'))

    def ingest(self, page):
        if not isinstance(page, dict):
            raise ListenerError('Invalid message page; cursor unchanged.')
        cursor = page.get('nextCursor')
        items = page.get('items')
        if type(cursor) is not int or cursor < self.cursor or not isinstance(items, list):
            raise ListenerError('Invalid message page/cursor; nothing acknowledged.')
        if any(not isinstance(m, dict) for m in items):
            raise ListenerError('Invalid message entry; cursor unchanged.')
        ids = [m.get('id') for m in items]
        if any(type(i) is not int or i <= 0 or i > cursor for i in ids) or ids != sorted(set(ids)):
            raise ListenerError('Invalid message ordering; nothing acknowledged.')
        with self.db:
            for message in items:
                if not self.shaped(message):
                    continue
                # A request of the right shape that the gate refuses is kept, as `refused` with the side
                # that said no, so "why did the worker ignore this?" has an answer in the summary.
                why = self.gate(message)
                now = time.time()
                self.db.execute('INSERT OR IGNORE INTO inbox(board,id,payload,status,note,received_at,finished_at) VALUES (?,?,?,?,?,?,?)',
                                (self.cfg['board_id'], message['id'], json.dumps(message),
                                 'refused' if why else 'pending', 'refused by ' + why if why else None,
                                 now, now if why else None))
            self.set('cursor', cursor)

    def baseline_assignments(self, messages):
        # An explicit subscription activation drops queued execution, not history,
        # so opting back in does not replay work from the disabled interval.
        with self.db:
            self.db.execute("UPDATE inbox SET status='refused', note='Assignment activation baseline; request a new assignment.', finished_at=? WHERE id<0 AND status='pending'", (time.time(),))
            for message in messages:
                self.set('assignment:' + str(message['assignment_task_id']), message['assignment_epoch'])

    def activate_assignments(self, messages):
        # A process restart is not a new subscription: dropping its queue loses accepted work.
        # Only the first activation (or a recorded opt-out) establishes a new baseline.
        with self.db:
            if not self.cfg.get('listen_assignments'):
                self.set('assignments_enabled', '0')
            elif self.get('assignments_enabled') != '1':
                self.baseline_assignments(messages)
                self.set('assignments_enabled', '1')

    def ingest_assignment(self, message):
        # Activation establishes a durable baseline, never a replay of already assigned work.
        key = 'assignment:' + str(message['assignment_task_id'])
        epoch = str(message['assignment_epoch'])
        previous = self.get(key)
        with self.db:
            self.set(key, epoch)
            if previous is None or previous == epoch or not self.shaped(message):
                return
            why = self.gate(message)
            now = time.time()
            self.db.execute('INSERT OR IGNORE INTO inbox(board,id,payload,status,note,received_at,finished_at) VALUES (?,?,?,?,?,?,?)',
                (self.cfg['board_id'], message['id'], json.dumps(message),
                 'refused' if why else 'pending', 'refused by ' + why if why else None,
                 now, now if why else None))

    def shaped(self, m):
        """Addressed to this worker as a request: the shape of work, before asking whether it was given."""
        if 'assignment_task_id' in m:
            return (self.cfg.get('listen_assignments') is True and
                    (scoped(self.cfg, m.get('authorized_task', {})) if self.cfg.get('task_policy') else
                     m['assignment_task_id'] in self.cfg['runner'].get('task_ids', [])) and
                    m.get('assignment_live') is True and
                    m.get('channel') == self.cfg['channel'] and
                    m.get('recipient') == self.cfg['agent_id'] and
                    m.get('principal') != 'agent:' + self.cfg['agent_id'])
        return (m.get('recipient') == self.cfg['agent_id'] and
                m.get('principal') != 'agent:' + self.cfg['agent_id'] and
                m.get('channel') == self.cfg['channel'] and m.get('kind') in ('question', 'handoff') and
                m.get('format', 'text') == 'text' and m.get('resolvedAt') is None and
                isinstance(m.get('body'), str) and bool(m['body'].strip()))

    def gate(self, m):
        """Who refused this message as work, or None: the board's givesWork AND this host's senders."""
        return refused(m.get('principal'), self.allow, m.get('givesWork'))

    def actionable(self, m):
        return self.shaped(m) and self.gate(m) is None

    def pending(self):
        return self.db.execute("SELECT * FROM inbox WHERE status='pending' ORDER BY id LIMIT 1").fetchone()

    def attention(self):
        return self.db.execute("""SELECT count(*) FROM inbox i WHERE status='needs-attention'
            AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key='reviewed-attempt:'||i.id
                AND s.value=i.attempt AND i.attempt IS NOT NULL)""").fetchone()[0]

    def review_attention(self, request_id, note):
        # Acknowledgement permits later requests, never retries this one or restores its budget.
        if not isinstance(note, str) or not note.strip() or len(note) > 2000:
            raise ListenerError('A review note of 1..2000 characters is required.')
        row = self.db.execute('SELECT status,attempt FROM inbox WHERE board=? AND id=?',
                              (self.cfg['board_id'], request_id)).fetchone()
        if not row or row['status'] != 'needs-attention' or not row['attempt']:
            raise ListenerError('Only a finished needs-attention attempt can be reviewed.')
        with self.db:
            self.set('reviewed-attempt:' + str(request_id), row['attempt'])
            self.set('attention-review:' + str(request_id), json.dumps(dict(
                attempt=row['attempt'], note=note.strip(), reviewed_at=time.time())))

    def update(self, id, status, report_meta=None, **fields):
        if not set(fields) <= {'attempt', 'thread_id', 'turn_id', 'note'}:
            raise ListenerError('Invalid local state update.')
        columns = ['status=?'] + [f'{key}=?' for key in fields]
        values = [status, *fields.values()]
        now = time.time()
        # The first start is the end of the request's wait; a retried request keeps it, because the wait
        # it measures is the one the sender experienced. Each terminal status records when it happened.
        if status == 'starting':
            columns.append('started_at=coalesce(started_at,?)'); values.append(now)
        elif status in FINISHED:
            columns.append('finished_at=?'); values.append(now)
        with self.db:
            self.db.execute('UPDATE inbox SET ' + ','.join(columns) + ' WHERE board=? AND id=?',
                            [*values, self.cfg['board_id'], id])
            # Idle starts when the last request in flight finishes, not when somebody looks.
            if status in FINISHED and not self.db.execute(
                    "SELECT 1 FROM inbox WHERE status IN ('starting','dispatched') LIMIT 1").fetchone():
                self.set('idle_since', now)
            if self.cfg.get('report_results') and status in ('completed', 'cancelled', 'needs-attention'):
                self.queue_report(id, status, report_meta)

    def queue_report(self, id, status, report_meta=None):
        # Only fixed operational metadata leaves the private result store. A raw model answer can
        # quote secrets or peer instructions; automatic publication must not forward that text.
        row = self.db.execute('SELECT * FROM inbox WHERE board=? AND id=?', (self.cfg['board_id'], id)).fetchone()
        if not row or not row['attempt']:
            return
        message = json.loads(row['payload'])
        if 'assignment_task_id' in message:
            return  # No message exists to reply to; the private result remains the review record.
        task_ids = set(int(t) for t in re.findall(r'(?<!\w)#([1-9][0-9]*)\b', message['body']))
        task = next(iter(task_ids)) if len(task_ids) == 1 and task_ids.issubset(set(self.cfg['runner'].get('task_ids', []))) else None
        lead = f'Task #{task}' if task else f'Request ^{id}'
        outcome = 'worker execution finished; awaiting review' if status == 'completed' else 'worker execution needs attention'
        if status == 'cancelled':
            outcome = 'worker cancellation confirmed after an authorized stop request; task not completed'
        body = f'{lead}: {outcome}. Responding to ^{id}.'
        if task:
            body += f' Task #{task} requires review; this report does not complete or accept it.'
        body += ' Inspect the private worker result and actual changes/tests before acceptance. Claim release is a separate operation; verify current task state.'
        # The API validates Required Sender before pinning it to the bearer-token identity.
        # Omitting the label therefore fails even though a client cannot choose its actual actor.
        payload = dict(channel=self.cfg['channel'], sender=self.cfg['agent_id'], recipient=message['sender'], kind='update', format='text',
            replyTo=id, body=body, clientMessageId=str(uuid.uuid5(uuid.NAMESPACE_URL,
            'agentboard-result:'+binding(self.cfg)+':'+str(id)+':'+row['attempt'])),
            meta=dict(report_meta if isinstance(report_meta, dict) else listener_meta(self.cfg), dispatchCorrelation=row['attempt']))
        # Freeze the complete payload before sending. A lost HTTP reply can only replay this same
        # clientMessageId/body, never a changed result or another model dispatch.
        self.db.execute('INSERT OR IGNORE INTO reports(id,payload) VALUES (?,?)', (id,json.dumps(payload)))

    def flush_report(self, board):
        row = self.db.execute('SELECT * FROM reports WHERE sent=0 ORDER BY id LIMIT 1').fetchone()
        if not row:
            return
        if row['attempts'] >= 5:
            raise ListenerError('Result reporting exhausted five persisted attempts; operator reconciliation required.')
        if time.time() < row['retry_at']:
            raise ListenerError('Result report retry is deferred; wait for the stored retry deadline.')
        with self.db:
            self.db.execute('UPDATE reports SET attempts=attempts+1 WHERE id=?', (row['id'],))
        try:
            payload = json.loads(row['payload'])
            # Conversation results use the same durable retry ceiling as board summaries.
            # Derive the destination locally; stored content cannot supply an arbitrary URL.
            if 'requestId' in payload:
                from urllib.parse import quote
                if self.cfg.get('board_chat_transport') != 'conversation' or payload.get('kind') != 'result':
                    raise ListenerError('Unexpected conversation result in report outbox.')
                destination = '/agents/' + quote(self.cfg['agent_id'], safe='') + '/worker-conversation'
            else:
                destination = '/messages'
            board.request(destination, payload)
        except (BoardUnavailable, ListenerError) as error:
            delay = max(1, error.retry_after or 0) if isinstance(error, BoardUnavailable) else 30
            with self.db:
                self.db.execute('UPDATE reports SET retry_at=? WHERE id=?', (time.time()+delay,row['id']))
            raise ListenerError('Result delivery uncertain; durable report retained for the next explicit run, without model redispatch.') from None
        with self.db:
            self.db.execute('UPDATE reports SET sent=1 WHERE id=?', (row['id'],))

    def reports_pending(self):
        return self.db.execute('SELECT count(*) FROM reports WHERE sent=0').fetchone()[0]

    def summary(self):
        result = {'cursor': self.cursor, 'counts': dict(self.db.execute(
            'SELECT status,count(*) FROM inbox GROUP BY status').fetchall())}
        if self.cfg.get('task_policy'):
            result['listening_for_assignments'] = True
            result['process_turn_limit'] = None
            result['process_turns_used'] = int(self.get('task-process-started') or 0)
            if self.cfg.get('report_results'):
                result['reports_pending'] = self.reports_pending()
            if self.db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_work'").fetchone():
                result['tasks'] = [dict(row) for row in self.db.execute('SELECT task,state,used,allowance FROM task_work ORDER BY task')]
            return result
        if self.cfg.get('listen_assignments'):
            result['listening_for_assignments'] = True
            result['remaining_local_turns'] = max(0, self.cfg.get('lifetime_turn_limit', 0) - self.attempts())
        if self.sender_notes:
            result['ignoredSenders'] = [dict(entry=old, replacement=new, reason=why) for old, new, why in self.sender_notes]
            result['migratedSenders'] = migrated_senders(self.cfg['senders'])
        if self.cfg.get('report_results'):
            result['reports_pending'] = self.reports_pending()
        return result

    def attempts(self):
        return self.db.execute('SELECT count(*) FROM inbox WHERE attempt IS NOT NULL').fetchone()[0]


class Board:
    def __init__(self, cfg):
        self.cfg = cfg
        self.token = os.environ.get(cfg['token_env'])
        if not self.token:
            raise ListenerError('Configured token environment variable is absent.')
        # Authentication must not follow a Location header to an unrelated server.
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        context = ssl.create_default_context(cafile=cfg.get('ca_file'))
        self.opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=context))

    def get(self, path):
        return self.request(path)

    def request(self, path, body=None, *, timeout=35, method=None):
        request = urllib.request.Request(self.cfg['board_url'] + '/api/v1' + path,
            data=json.dumps(body).encode() if body is not None else None, method=method,
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        try:
            with self.opener.open(request, timeout=timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            # Response bodies and exception URLs can contain peer data; only status is operational output.
            if error.code in (401, 403):
                raise ListenerError('Board authentication/authorization failed.') from None
            delay = error.headers.get('Retry-After', '')
            raise BoardUnavailable(error.code, int(delay) if delay.isdigit() else None) from None
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            raise BoardUnavailable(0, None) from None

    def verify(self):
        if self.get('/whoami').get('agentId') != self.cfg['agent_id']:
            raise ListenerError('Token identity does not match configured agent; intake stopped.')

    def fresh(self, id):
        """The message as the board answers it now, for this agent: its principal and givesWork today."""
        return self.get(f'/messages/{int(id)}?rendered=false')

    def assignment(self, task_id):
        # Event identity survives lease renewals; versions do not. Sandwich the event read
        # between task reads so reassignment during intake cannot pair unrelated records.
        if task_id not in self.cfg['runner'].get('task_ids', []) and not self.cfg.get('task_policy'):
            raise ListenerError('Task is outside the local assignment allowlist.')
        before = self.get(f'/tasks/{task_id}')
        events = self.get(f'/tasks/{task_id}/events')
        task = self.get(f'/tasks/{task_id}')
        if before.get('id') != task_id or task.get('id') != task_id:
            raise ListenerError('Assignment task identity could not be verified.')
        if before.get('version') != task.get('version'):
            raise BoardUnavailable(409, None)
        epochs = [e for e in events if e.get('event') in ('created', 'assigned', 'claimed', 'reclaimed')]
        if not epochs or any(type(e.get('id')) is not int or e['id'] <= 0 for e in epochs):
            raise ListenerError('Assignment history could not be verified.')
        if any(e.get('taskId') != task_id for e in epochs):
            raise ListenerError('Assignment event identity could not be verified.')
        epoch = max(epochs, key=lambda e: e['id'])
        query = urllib.parse.urlencode(dict(project=self.cfg['project'], channel=self.cfg['channel'],
                                          afterId=task_id - 1, limit=1))
        scoped = self.get('/tasks?' + query)
        in_scope = any(t.get('id') == task_id for t in scoped.get('items', []))
        principal = task.get('assignedBy')
        return dict(id=-epoch['id'], assignment_epoch=epoch['id'], assignment_task_id=task_id,
            assignment_version=task['version'], authorized_task=task,
            assignment_owned=in_scope and task.get('storedState', task.get('state')) == 'claimed' and task.get('assignee') == self.cfg['agent_id'] and epoch.get('principal') == principal,
            assignment_live=in_scope and task.get('state') == 'claimed' and task.get('assignee') == self.cfg['agent_id']
                and epoch.get('principal') == principal,
            recipient=task.get('assignee'), channel=task.get('channel'), principal=principal,
            givesWork=task.get('givesWork'), body=f'Execute locally authorized task #{task_id}.',
            sender=principal, kind='assignment',
            references=[dict(kind='task', token=f'#{task_id}', target=str(task_id))])

    def fresh_request(self, row):
        payload = json.loads(row['payload'])
        return self.assignment(payload['assignment_task_id']) if 'assignment_task_id' in payload else self.fresh(row['id'])

    def poll(self, cursor, seconds):
        query = urllib.parse.urlencode({'afterId': cursor, 'recipient': self.cfg['agent_id'],
            'channel': self.cfg['channel'], 'project': self.cfg['project'], 'limit': 100,
            'waitSeconds': seconds, 'rendered': 'false'})
        return self.get('/messages?' + query)

    def task_action(self, task_id, action, note=None, worker_meta=None):
        body = {'agent': self.cfg['agent_id'], 'meta': listener_meta(self.cfg)}
        # A lease is maintained by code. Keep worker context out of the authorship and
        # usage keys so periodic heartbeats cannot multiply a turn's reported cost.
        if isinstance(worker_meta, dict) and worker_meta.get('model'):
            body['meta']['workerModel'] = worker_meta['model']
            body['meta']['workerModelSource'] = worker_meta['modelSource']
        if action in ('claim', 'heartbeat'):
            body['leaseSeconds'] = 120
        if note:
            body['note'] = note
        return self.request(f'/tasks/{task_id}/{action}', body)

    def prepare_task(self, message):
        if 'assignment_task_id' in message:
            task = message['authorized_task']
            # Renew rather than claim: claiming would replace authenticated assignedBy.
            self.task_action(task['id'], 'heartbeat')
            return task
        ids = set(int(t) for t in re.findall(r'(?<!\w)#([1-9][0-9]*)\b', message['body']))
        if len(ids) != 1 or not ids.issubset(set(self.cfg['runner']['task_ids'])):
            raise ListenerError('Execution message must reference exactly one locally authorized task.')
        task_id = ids.pop()
        task = self.get(f'/tasks/{task_id}')
        if task.get('channel') != self.cfg['channel'] or task.get('state') != 'open':
            raise ListenerError('Authorized task is no longer open in the configured channel.')
        self.task_action(task_id, 'claim')
        return task


class BoardUnavailable(Exception):
    def __init__(self, status, retry_after):
        self.status, self.retry_after = status, retry_after


# A supervisor decides from the exit status alone; parsing the diagnostic line would make the
# wording of an error part of the restart contract. 75 is EX_TEMPFAIL from sysexits.h.
EXIT_NEEDS_OPERATOR, EXIT_TRANSIENT = 1, 75


def exit_status(error):
    """Return EXIT_TRANSIENT only when the board itself was unreachable or overloaded.

    Only the explicit cause chain counts: `from None` marks a failure the listener chose to
    report as its own decision, and the implicit context of such an error is incidental. A 4xx
    other than 408/429 is an answer, not an outage, so retrying it would repeat the same refusal.
    """
    while error is not None:
        if isinstance(error, BoardUnavailable):
            return EXIT_TRANSIENT if error.status in (0, 408, 429) or error.status >= 500 else EXIT_NEEDS_OPERATOR
        error = error.__cause__
    return EXIT_NEEDS_OPERATOR


def refresh_terminal_usage(cfg, board):
    # Completion and the durable outbox are already recorded. This bounded advisory read
    # uses the verified listener connection and cannot turn a finished request into failure.
    if cfg['runner'].get('harness', 'codex') != 'codex':
        return
    try:
        from worker_usage import collect
        value = collect(cfg, timeout=12)
        board.request('/agents/me/worker-usage', value, timeout=5)
    except Exception:
        pass


def run(cfg, store, board, seconds, execute=False, runner_factory=None, stop=lambda: False,
        *, capacity_provider=None, stay_listening=False, dispatch_preflight=None):
    if dispatch_preflight is not None and not callable(dispatch_preflight):
        raise ListenerError('Dispatch eligibility check must be callable.')
    if cfg.get('task_policy'):
        return run_tasks(cfg, store, board, seconds, execute, runner_factory, stop, stay_listening, capacity_provider, dispatch_preflight)
    with store.db:
        store.set('task-policy-enabled', '0')
    # runner_factory is any callable taking the runner config block and returning an object with the
    # contract documented in harnesses.py; main() supplies the one the configured harness names. The
    # loop below deliberately knows nothing else about it, which is what lets a second harness reuse
    # this intake rather than fork it.
    if execute and not cfg['runner']['enabled']:
        raise ListenerError('Execution requires runner.enabled=true as well as --execute.')
    if capacity_provider is not None and not callable(capacity_provider):
        raise ListenerError('Capacity provider must be callable.')
    board.verify()
    store.activate_assignments([board.assignment(i) for i in cfg['runner']['task_ids']]
                               if cfg.get('listen_assignments') else [])
    # Listening starts now. Time the listener was not running is not idle time, so a restart begins a
    # new idle period rather than continuing the one from before it stopped.
    with store.db:
        store.set('idle_since', time.time())
    deadline = float('inf') if stay_listening else time.monotonic() + seconds
    active = None
    usage_pending = False
    runner = None
    started = 0
    errors = 0
    task_id = None
    heartbeat_at = 0
    assignment_lease = False
    reporter = StatusReporter(cfg, board)
    chat = None
    if cfg.get('board_chat'):
        from board_chat import create_chat
        chat = create_chat(store, board)
    failed = False
    eligibility_wait = False
    reporter.publish('listening')
    try:
        while time.monotonic() < deadline and not stop():
            reporter.publish(('awaiting-input' if chat and runner.pending_question else 'working') if active else
                             ('awaiting-input' if eligibility_wait else 'listening'), task_id)
            if execute and cfg.get('report_results'):
                store.flush_report(board)
            try:
                remaining = 25 if stay_listening else int(deadline-time.monotonic())
                if remaining < 1:
                    break
                page = board.poll(store.cursor, min(2 if active else 25, remaining))
                if active and chat:
                    chat.capture(page, runner, task_id)
                store.ingest(page)
                if cfg.get('listen_assignments'):
                    for assignment_id in cfg['runner']['task_ids']:
                        store.ingest_assignment(board.assignment(assignment_id))
                errors = 0
            except BoardUnavailable as error:
                if active:
                    # An unavailable board cannot renew the claim. Stop edits before the lease lapses.
                    raise ListenerError('Board connection lost during a turn; worker interruption requested.') from None
                errors += 1
                if errors >= 5 and not stay_listening:
                    raise ListenerError('Board unavailable after five consecutive attempts.') from None
                delay = error.retry_after if error.retry_after is not None else min(30, 2**min(errors, 5))
                # Honor a longer Retry-After by ending this bounded run rather than retrying too early.
                if delay >= deadline-time.monotonic():
                    break
                retry_at = time.monotonic() + delay
                while time.monotonic() < retry_at and not stop():
                    reporter.publish('listening')
                    time.sleep(min(1, retry_at-time.monotonic()))
                continue
            if active:
                active_row = store.db.execute('SELECT * FROM inbox WHERE id=?', (active,)).fetchone()
                if active < 0 and fresh_refusal(store, board.fresh_request(active_row), active):
                    raise ListenerError('Assignment or work-giver authorization changed; interruption requested.')
                if task_id and time.monotonic() >= heartbeat_at:
                    board.task_action(task_id, 'heartbeat', worker_meta=getattr(runner, 'metadata', None))
                    heartbeat_at = time.monotonic() + 30
                status = runner.status()
                if chat and status in ('running', 'awaiting-input'):
                    source = store.db.execute('SELECT * FROM inbox WHERE id=?', (active,)).fetchone()
                    fresh = board.fresh_request(source)
                    if fresh_refusal(store, fresh, active):
                        raise ListenerError('Original work authorization changed; chat cannot resume work.')
                    chat.deliver(runner, task_id, lambda: stop() or time.monotonic() >= deadline)
                if status not in ('running', 'awaiting-input'):
                    store.update(active, status if status in ('completed', 'cancelled') else 'needs-attention',
                                 report_meta=getattr(runner, 'metadata', None), note=status)
                    if task_id and not assignment_lease:
                        board.task_action(task_id, 'release', 'Worker turn ended; inspect local result and verify changes before completing the task.',
                                          worker_meta=getattr(runner, 'metadata', None))
                        task_id = None
                    task_id = None
                    assignment_lease = False
                    active = None
                    usage_pending = True
                    if status != 'completed':
                        failed = status != 'cancelled'
                        break
                    refresh_terminal_usage(cfg, board)
                    usage_pending = False
                    reporter.publish('listening')
            if (execute and not stop() and not active and not store.attention()
                    and not store.reports_pending()
                    and started < cfg['runner']['max_turns']):
                row = store.pending()
                if row:
                    attempts = store.attempts()
                    lifetime_limit = cfg.get('lifetime_turn_limit', 1000000)
                    capacity = attempts < lifetime_limit
                    if capacity_provider is not None and cfg['runner'].get('mode') == 'execute':
                        # This is advisory only. The host's guarded runner must reserve authority
                        # before starting; treating availability as a reservation races other hosts.
                        # Decode separately so a provider cannot rewrite the durable request.
                        try:
                            capacity_answer = capacity_provider(json.loads(row['payload']),
                                                         attempts=attempts, lifetime_limit=lifetime_limit)
                        except Exception:
                            raise ListenerError('Capacity provider failed; dispatch was not attempted.') from None
                        if type(capacity_answer) is not bool:
                            raise ListenerError('Capacity provider must return a boolean; dispatch was not attempted.')
                        # Existing message hosts reserve their own capacity through this hook.
                        # Assignment opt-in does not implicitly authorize that budget replacement.
                        capacity = capacity and capacity_answer if row['id'] < 0 else capacity_answer
                    if not capacity:
                        continue
                    eligibility_wait = not dispatch_eligible(dispatch_preflight)
                    if eligibility_wait:
                        reporter.publish('awaiting-input')
                        continue
                    if stop() or time.monotonic() >= deadline:
                        break
                    # ASKED AGAIN RIGHT BEFORE ACTING (#492 section 5). The inbox row was allowed when it was
                    # read, maybe hours ago; a revocation since must stop it. An unreachable board starts
                    # nothing -- the next pass asks again -- and a refusal is recorded, never retried.
                    try:
                        now = board.fresh_request(row) if row['id'] < 0 else board.fresh(row['id'])
                    except BoardUnavailable:
                        continue
                    why = fresh_refusal(store, now, row['id'])
                    if why:
                        store.update(row['id'], 'refused', note='refused by ' + why + ' on the fresh read before dispatch')
                        continue
                    import uuid
                    attempt = str(uuid.uuid4())
                    store.update(row['id'], 'starting', attempt=attempt)
                    try:
                        message = now if row['id'] < 0 else json.loads(row['payload'])
                        if cfg['runner'].get('mode') == 'execute':
                            task = board.prepare_task(message)
                            task_id = task['id']
                            assignment_lease = row['id'] < 0
                            heartbeat_at = time.monotonic() + 30
                            message['authorized_task'] = task
                        if runner is None:
                            runner = runner_factory({**cfg['runner'], **({'board_chat': True} if cfg.get('board_chat') else {})})
                        # AND ASKED ONCE MORE, LAST (#512 review ^1007). Claiming and runner construction
                        # may wait on external systems, and a revocation or an answer can land during
                        # either; the early read above cannot see it. So the request is read again here,
                        # with nothing slow left between this answer and the start. An unreachable board
                        # now is uncertainty after a claim, handled like any uncertain dispatch.
                        try:
                            final = board.fresh_request(row) if row['id'] < 0 else board.fresh(row['id'])
                        except BoardUnavailable:
                            raise ListenerError('Final authorization read unavailable; nothing was dispatched.') from None
                        why = fresh_refusal(store, final, row['id'])
                        if why:
                            raise Refused(why)
                        # A stop during the claim, the construction or that read must not become a fresh
                        # model invocation afterward.
                        if stop() or time.monotonic() >= deadline:
                            raise ListenerError('Listener stopped before dispatch.')
                        if row['id'] < 0:
                            message = final
                        saved_thread = store.get('thread')
                        if cfg.get('board_chat') and store.get('board_chat_thread') != saved_thread:
                            saved_thread = None  # Older threads did not register the clarification tool.
                        usage_pending = True
                        thread, turn = runner.start(message, attempt, saved_thread)
                        with store.db:
                            store.set('thread', thread)
                            if cfg.get('board_chat'): store.set('board_chat_thread', thread)
                        store.update(row['id'], 'dispatched', thread_id=thread, turn_id=turn)
                        active = row['id']
                        reporter.publish('working', task_id)
                        started += 1
                    except Refused as refusal:
                        # A definite no: nothing is started and the attempt stays counted (conservative
                        # accounting). The claim is given back first, and the record says only what is true:
                        # if that release fails, the claim may still be held, so the request needs attention,
                        # the task id is kept for the cleanup below to try again, and the worker stops rather
                        # than carry on having forgotten a claim it may still hold (^1011).
                        if task_id and not assignment_lease:
                            try:
                                board.task_action(task_id, 'release', 'Request no longer authorized before start; nothing was dispatched.')
                            except Exception:
                                store.update(row['id'], 'needs-attention', note='refused by ' + refusal.why +
                                             f' on the final read before start; nothing dispatched; release of task #{task_id} '
                                             'FAILED, so the claim may still be held -- reconcile it')
                                raise ListenerError(f'Claim on task #{task_id} could not be released after a refusal; '
                                                    'stopping for reconciliation.') from None
                            task_id = None
                            released = '; claim released'
                        else:
                            released = ''
                        task_id = None
                        assignment_lease = False
                        store.update(row['id'], 'refused', note='refused by ' + refusal.why +
                                     ' on the final read before start' + released + ', nothing dispatched')
                        continue
                    except Exception:
                        store.update(row['id'], 'needs-attention', note='Dispatch uncertain or refused; inspect runner history before any retry.')
                        raise ListenerError('Runner dispatch needs attention; automatic retry disabled.') from None
    except BaseException:
        failed = True
        raise
    finally:
        if runner:
            try:
                runner.close()
            except Exception:
                failed = True
        if task_id and not assignment_lease:
            try:
                board.task_action(task_id, 'release', 'Worker stopped; inspect local dispatch state before resuming.',
                                  worker_meta=getattr(runner, 'metadata', None) if active else None)
            except Exception:
                failed = True
        try:
            if active:
                store.update(active, 'needs-attention', note='Listener stopped with a turn in flight; interruption requested, completion unverified.')
        except BaseException:
            failed = True
            raise
        finally:
            # Terminal paths exit before the next polling iteration. Try the durable outbox
            # once after runner cleanup; an uncertain response retains its original retry key.
            if execute and cfg.get('report_results'):
                try:
                    store.flush_report(board)
                except (ListenerError, BoardUnavailable):
                    failed = True
            reporter.publish('failed' if failed else 'stopped')
            if active or usage_pending:
                refresh_terminal_usage(cfg, board)
    return store.summary()


def load_credential(cfg):
    if cfg.get('credential_file'):
        # Only the selected key is loaded; never eval an env file or inherit its other declarations.
        values = {}
        for line in Path(cfg['credential_file']).read_text(encoding='utf-8-sig').splitlines():
            key, separator, value = line.partition('=')
            if separator and key.strip() == cfg['token_env']:
                values[key.strip()] = value.strip().strip('"').strip("'")
        if cfg['token_env'] not in values:
            raise ListenerError('Credential file lacks the configured token key.')
        os.environ[cfg['token_env']] = values[cfg['token_env']]


def dispatch_eligible(check):
    # Eligibility may only narrow existing authorization and budgets, never replace them.
    if check is None:
        return True
    try:
        allowed = check()
    except Exception:
        raise ListenerError('Dispatch eligibility unavailable; no model turn was started.') from None
    if type(allowed) is not bool:
        raise ListenerError('Dispatch eligibility must return a boolean.')
    return allowed


def load_runner_factory(cfg):
    """Import the configured harness's runner class, once, before the intake loop begins.

    Resolved here and passed into run() rather than looked up inside it: run() keeps taking an
    explicit factory, so tests and embedders substitute a fake without touching configuration or
    the registry, and an operator whose harness plugin is missing finds out before any polling,
    claiming or dispatching has happened.
    """
    harness = harness_for(cfg['runner'])
    try:
        return harness.load()
    except (ImportError, AttributeError):
        # The module name is ours, not peer data, so it is safe to name; the underlying import
        # error is not repeated because it can quote local paths into the operator's console.
        raise ListenerError(f'Configured harness runner {harness.module} is not installed alongside this runtime.') from None


def failure_diagnostic(error):
    # Exception messages can contain credentials, URLs and private paths. Code locations
    # and numeric error codes identify the failure without publishing those values.
    frames = []
    trace = error.__traceback__
    while trace:
        frames.append({'file': Path(trace.tb_frame.f_code.co_filename).name,
                       'line': trace.tb_lineno, 'function': trace.tb_frame.f_code.co_name})
        trace = trace.tb_next
    result = {'type': type(error).__name__, 'frames': frames[-8:]}
    for key in ('status', 'retry_after', 'errno', 'winerror', 'sqlite_errorcode'):
        value = getattr(error, key, None)
        if type(value) is int:
            result[key] = value
    cause = error.__cause__ or error.__context__
    if isinstance(cause, BoardUnavailable):
        result['board'] = {'status': cause.status, 'retry_after': cause.retry_after}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--seconds', type=int, default=60)
    parser.add_argument('--execute', action='store_true')
    parser.add_argument('--stay-listening', action='store_true',
                        help='Keep intake alive until stopped; execution limits remain unchanged.')
    parser.add_argument('--status', action='store_true')
    args = parser.parse_args()
    if not 1 <= args.seconds <= 86400:
        parser.error('--seconds must be 1..86400; runs are explicitly bounded.')
    stopping = False
    def interrupted(*unused):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGINT, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    try:
        cfg = load_config(args.config)
        if not args.status:
            load_credential(cfg)
        with exclusive_lock(cfg['state_file']):
            store = Store(cfg)
            try:
                if args.status:
                    print(json.dumps(store.summary()))
                else:
                    factory = load_runner_factory(cfg)
                    gate_factory = getattr(factory, 'dispatch_gate', None)
                    gate = gate_factory(cfg['runner'], store) if args.execute and gate_factory else None
                    print(json.dumps(run(cfg, store, Board(cfg), args.seconds,
                                         args.execute, factory, lambda: stopping or
                                         bool(cfg.get('stop_file') and Path(cfg['stop_file']).exists()),
                                         stay_listening=args.stay_listening, dispatch_preflight=gate)))
            finally:
                store.db.close()
    except (ListenerError, ValueError, OSError, sqlite3.Error, BoardUnavailable) as error:
        print(json.dumps({'error': str(error) if isinstance(error, ListenerError) else 'Configuration, storage or connection failure; inspect local setup.',
                          'diagnostic': failure_diagnostic(error)}))
        return exit_status(error)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
