"""Durable connector core. No transport, provider or background service is enabled here.

Only a trusted host may construct Principal and implement Authority. These are not
deserializable request DTOs: a future HTTP/MCP host must bind them from verified auth.
"""
from contextlib import contextmanager
from dataclasses import dataclass, field
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import threading
import time
from typing import Callable, Protocol
import uuid


class Refused(ValueError):
    """Stable local reason, without provider response bodies or credential values."""


@dataclass(frozen=True)
class Principal:
    agent: str


@dataclass(frozen=True)
class Permit:
    adapter: str
    credential_ref: str
    approval_required: bool = True


@dataclass(frozen=True)
class Secret:
    value: str = field(repr=False)


@dataclass(frozen=True)
class Operation:
    id: str
    agent: str
    connection: str
    action: str
    resource: str
    payload: dict
    fingerprint: str


class Authority(Protocol):
    def check(self, actor: Principal, connection: str, action: str, resource: str) -> Permit:
        """Fresh enabled/approved actor, bridge, connection and action/resource grants or Refused.

        Production must use the server's central policy, not a cached grant snapshot.
        This core cannot make an uninstalled provider executable on the board.
        """
        ...

    def can_approve(self, reviewer: Principal, operation: Operation) -> bool: ...


@dataclass(frozen=True)
class Outcome:
    # retry is a positive adapter guarantee that the operation was NOT applied.
    # Any timeout with uncertain external effect must instead be uncertain.
    state: str
    reference: str | None = None
    retry_after: float = 0


class Adapter(Protocol):
    actions: frozenset[str]

    def validate(self, action: str, payload: dict) -> dict:
        """Strict allowlisted provider schema; return only persistable operation fields."""
        ...

    def execute(self, operation: Operation, secret: Secret) -> Outcome:
        """Use operation.id as stable provider idempotency key where supported.

        Never return raw responses. reference is a non-secret provider object ID.
        """
        ...


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False)


def identifier(value):
    if not isinstance(value, str) or not value or len(value) > 200 or any(ord(c) < 32 for c in value):
        raise Refused('invalid-identifier')
    return value


def fingerprint(*parts):
    return hashlib.sha256(encoded(parts).encode()).hexdigest()


class Runtime:
    """Single-owner private SQLite state; separate processes fail closed on the owner lock.

    Network work is outside SQLite transactions. A crash after reserving dispatch is
    ambiguous, so restart quarantines it instead of risking a duplicate external write.
    """
    def __init__(self, path, authority: Authority, adapters: dict[str, Adapter],
                 resolve_secret: Callable[[str], Secret], clock=time.time, max_attempts=5):
        if type(max_attempts) is not int or not 1 <= max_attempts <= 100:
            raise Refused('invalid-attempt-limit')
        self.authority, self.adapters = authority, dict(adapters)
        self.resolve_secret, self.clock, self.max_attempts = resolve_secret, clock, max_attempts
        self._mutex = threading.RLock()
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = open(str(path) + '.lock', 'a+b')
        try:
            # Windows mandatory byte locks also deny reads of the locked byte. Size
            # inspection avoids reading another live owner's lock before acquiring it.
            if os.fstat(self._lock.fileno()).st_size == 0:
                self._lock.write(b'0'); self._lock.flush()
            self._lock.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(self._lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self._lock.close()
            raise Refused('runtime-already-owned') from None
        try:
            self.db = sqlite3.connect(path, isolation_level=None)
            self.db.row_factory = sqlite3.Row
            if self.db.execute('PRAGMA user_version').fetchone()[0] not in (0, 1):
                raise Refused('unsupported-state-version')
            self.db.execute('PRAGMA journal_mode=WAL')
            self.db.execute('PRAGMA synchronous=FULL')
            self.db.executescript('''
                CREATE TABLE IF NOT EXISTS operations (
                  id TEXT PRIMARY KEY, agent TEXT NOT NULL, request_id TEXT NOT NULL,
                  connection TEXT NOT NULL, action TEXT NOT NULL, resource TEXT NOT NULL,
                  payload TEXT NOT NULL, fingerprint TEXT NOT NULL, adapter TEXT NOT NULL,
                  state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                  next_at REAL NOT NULL, reason TEXT, external_ref TEXT,
                  approval_hash TEXT, approved_by TEXT, approval_until REAL,
                  UNIQUE(agent, request_id));
                CREATE TABLE IF NOT EXISTS receipts (
                  connection TEXT NOT NULL, resource TEXT NOT NULL, event_id TEXT NOT NULL,
                  hash TEXT NOT NULL, PRIMARY KEY(connection,resource,event_id));
                CREATE TABLE IF NOT EXISTS source_objects (
                  connection TEXT NOT NULL, resource TEXT NOT NULL, object_id TEXT NOT NULL,
                  revision INTEGER NOT NULL, payload TEXT NOT NULL,
                  PRIMARY KEY(connection,resource,object_id));
                CREATE TABLE IF NOT EXISTS checkpoints (
                  connection TEXT NOT NULL, resource TEXT NOT NULL, cursor TEXT NOT NULL,
                  PRIMARY KEY(connection,resource));
                PRAGMA user_version=1;
            ''')
            self.db.execute("UPDATE operations SET state='uncertain', reason='interrupted-dispatch' WHERE state='dispatching'")
        except BaseException:
            if hasattr(self, 'db'): self.db.close()
            self._lock.close()
            raise

    def close(self):
        self.db.close()
        self._lock.close()

    @contextmanager
    def transaction(self):
        self.db.execute('BEGIN IMMEDIATE')
        try:
            yield
            self.db.execute('COMMIT')
        except BaseException:
            self.db.execute('ROLLBACK')
            raise

    def _permit(self, actor, connection, action, resource):
        identifier(actor.agent); identifier(connection); identifier(resource)
        permit = self.authority.check(actor, connection, action, resource)
        adapter = self.adapters.get(permit.adapter)
        if adapter is None or action not in adapter.actions:
            raise Refused('unsupported-operation')
        return permit, adapter

    def _payload(self, adapter, action, value):
        # Validation is required before persistence and again after adapter upgrades.
        # Credential resolution never participates in validation or serialization.
        try:
            cleaned = adapter.validate(action, json.loads(encoded(value)))
            raw = encoded(cleaned)
            if not isinstance(cleaned, dict) or len(raw.encode()) > 262144:
                raise ValueError()
            return raw
        except Exception:
            raise Refused('invalid-payload') from None

    def enqueue(self, actor, request_id, connection, action, resource, payload):
        with self._mutex:
            identifier(request_id)
            if action == 'read': raise Refused('use-inbound-path')
            permit, adapter = self._permit(actor, connection, action, resource)
            raw = self._payload(adapter, action, payload)
            digest = fingerprint(actor.agent, connection, action, resource, json.loads(raw))
            with self.transaction():
                old = self.db.execute('SELECT id,fingerprint FROM operations WHERE agent=? AND request_id=?',
                                      (actor.agent, request_id)).fetchone()
                if old:
                    if old['fingerprint'] != digest: raise Refused('idempotency-conflict')
                    return old['id']
                op_id = str(uuid.uuid4())
                state = 'awaiting-approval' if permit.approval_required else 'queued'
                self.db.execute('''INSERT INTO operations
                    (id,agent,request_id,connection,action,resource,payload,fingerprint,adapter,state,next_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)''', (op_id, actor.agent, request_id, connection,
                    action, resource, raw, digest, permit.adapter, state, self.clock()))
                return op_id

    def _operation(self, row):
        return Operation(row['id'], row['agent'], row['connection'], row['action'],
                         row['resource'], json.loads(row['payload']), row['fingerprint'])

    def _owned(self, actor, op_id):
        row = self.db.execute('SELECT * FROM operations WHERE id=? AND agent=?', (op_id, actor.agent)).fetchone()
        if row is None: raise Refused('not-found')
        self._permit(actor, row['connection'], row['action'], row['resource'])
        return row

    def status(self, actor, op_id):
        with self._mutex:
            row = self._owned(actor, op_id)
            return {key: row[key] for key in ('id', 'state', 'attempts', 'reason', 'external_ref')}

    def approve(self, reviewer, op_id, expected_fingerprint, valid_for=3600):
        with self._mutex:
            if not math.isfinite(valid_for) or not 0 < valid_for <= 86400:
                raise Refused('invalid-approval-expiry')
            row = self.db.execute('SELECT * FROM operations WHERE id=?', (op_id,)).fetchone()
            if row is None or not self.authority.can_approve(reviewer, self._operation(row)):
                raise Refused('approval-denied')
            if row['state'] not in ('awaiting-approval', 'queued', 'retry'):
                raise Refused('not-approvable')
            if row['fingerprint'] != expected_fingerprint: raise Refused('approval-mismatch')
            self._permit(Principal(row['agent']), row['connection'], row['action'], row['resource'])
            self.db.execute('''UPDATE operations SET approval_hash=?,approved_by=?,approval_until=?,
                state='queued',reason=NULL WHERE id=?''',
                (expected_fingerprint, identifier(reviewer.agent), self.clock() + valid_for, op_id))

    def preview(self, actor, op_id):
        with self._mutex:
            row = self.db.execute('SELECT * FROM operations WHERE id=?', (op_id,)).fetchone()
            if row is None: raise Refused('not-found')
            op = self._operation(row)
            if actor.agent == op.agent:
                self._owned(actor, op_id)
            elif not self.authority.can_approve(actor, op):
                raise Refused('not-found')
            return op

    def _state(self, op_id, state, reason=None, reference=None, next_at=0):
        self.db.execute('''UPDATE operations SET state=?,reason=?,external_ref=?,next_at=? WHERE id=?''',
                        (state, reason, reference, next_at, op_id))

    def resume_blocked(self, actor, op_id):
        with self._mutex:
            row = self._owned(actor, op_id)
            if row['state'] != 'blocked': raise Refused('not-blocked')
            # Dispatch still rechecks approval, adapter schema and fresh permissions.
            self._state(op_id, 'queued', next_at=self.clock())

    def reconcile(self, reviewer, op_id, succeeded, reference=None):
        """Trusted reviewer records checked external evidence; never resends an uncertain write."""
        with self._mutex:
            row = self.db.execute('SELECT * FROM operations WHERE id=?', (op_id,)).fetchone()
            if row is None or not self.authority.can_approve(reviewer, self._operation(row)):
                raise Refused('reconciliation-denied')
            if row['state'] != 'uncertain' or type(succeeded) is not bool:
                raise Refused('not-reconcilable')
            if reference is not None and not re.fullmatch(r'[A-Za-z0-9_.:-]{1,200}', reference):
                raise Refused('invalid-reference')
            self._state(op_id, 'succeeded' if succeeded else 'failed', 'reviewer-reconciled', reference)

    def dispatch_one(self):
        with self._mutex:
            row = self.db.execute("""SELECT * FROM operations WHERE state IN ('queued','retry')
                AND next_at<=? ORDER BY next_at,id LIMIT 1""", (self.clock(),)).fetchone()
            if row is None: return None
            op = self._operation(row)
            try:
                permit, adapter = self._permit(Principal(op.agent), op.connection, op.action, op.resource)
                if permit.adapter != row['adapter'] or self._payload(adapter, op.action, op.payload) != row['payload']:
                    raise Refused('adapter-changed')
                if permit.approval_required and (row['approval_hash'] != op.fingerprint
                    or row['approval_until'] is None or row['approval_until'] <= self.clock()
                    or not self.authority.can_approve(Principal(row['approved_by']), op)):
                    self._state(op.id, 'awaiting-approval', 'approval-required')
                    return op.id
                secret = self.resolve_secret(permit.credential_ref)
                if not isinstance(secret, Secret) or not secret.value: raise Refused('credential-unavailable')
                # Resolution can block or trigger refresh. Close that window with another fresh check.
                fresh, _ = self._permit(Principal(op.agent), op.connection, op.action, op.resource)
                if fresh != permit: raise Refused('policy-changed')
            except Exception:
                # Neither policy errors nor secret-store exceptions are safe diagnostic strings.
                self._state(op.id, 'blocked', 'preflight-denied-or-unavailable')
                return op.id
            self.db.execute("UPDATE operations SET state='dispatching',attempts=attempts+1 WHERE id=?", (op.id,))
            try:
                outcome = adapter.execute(op, secret)
                if outcome.state not in ('succeeded', 'retry', 'failed', 'uncertain'):
                    raise ValueError()
                if outcome.reference is not None and not re.fullmatch(r'[A-Za-z0-9_.:-]{1,200}', outcome.reference):
                    raise ValueError()
                if not math.isfinite(outcome.retry_after) or outcome.retry_after < 0:
                    raise ValueError()
            except Exception:
                self._state(op.id, 'uncertain', 'provider-outcome-unknown')
                return op.id
            state = outcome.state
            attempts = row['attempts'] + 1
            if state == 'retry' and attempts >= self.max_attempts:
                state = 'failed'
            delay = max(min(3600, 2 ** attempts), outcome.retry_after)
            self._state(op.id, state, 'retry-limit' if state == 'failed' and outcome.state == 'retry' else None,
                        outcome.reference, self.clock() + delay if state == 'retry' else 0)
            return op.id

    def ingest_page(self, actor, connection, resource, expected_cursor, next_cursor, events):
        """Trusted adapter-normalized page: atomic receipts, projections and checkpoint.

        revision is a monotonic integer within one source object, not an arrival time.
        ETag-only providers must implement their own ordering strategy before using this API.
        """
        with self._mutex:
            _, adapter = self._permit(actor, connection, 'read', resource)
            identifier(next_cursor)
            if len(events) > 1000: raise Refused('page-too-large')
            normalized = []
            for event in events:
                if set(event) != {'id', 'object', 'revision', 'resource', 'payload'} or event['resource'] != resource:
                    raise Refused('invalid-event-scope')
                if type(event['revision']) is not int or not 0 <= event['revision'] <= 9223372036854775807:
                    raise Refused('invalid-source-revision')
                raw = self._payload(adapter, 'read', event['payload'])
                normalized.append((identifier(event['id']), identifier(event['object']), event['revision'], raw))
            self._permit(actor, connection, 'read', resource)
            with self.transaction():
                current = self.db.execute('SELECT cursor FROM checkpoints WHERE connection=? AND resource=?',
                                          (connection, resource)).fetchone()
                if (current['cursor'] if current else None) != expected_cursor:
                    raise Refused('checkpoint-conflict')
                for event_id, object_id, revision, raw in normalized:
                    digest = fingerprint(object_id, revision, raw)
                    old = self.db.execute('SELECT hash FROM receipts WHERE connection=? AND resource=? AND event_id=?',
                                          (connection, resource, event_id)).fetchone()
                    if old:
                        if old['hash'] != digest: raise Refused('event-id-conflict')
                        continue
                    existing = self.db.execute('SELECT revision,payload FROM source_objects WHERE connection=? AND resource=? AND object_id=?',
                                               (connection, resource, object_id)).fetchone()
                    if existing and existing['revision'] == revision and existing['payload'] != raw:
                        raise Refused('source-revision-conflict')
                    if existing is None or revision > existing['revision']:
                        self.db.execute('''INSERT INTO source_objects VALUES (?,?,?,?,?)
                            ON CONFLICT(connection,resource,object_id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload''',
                            (connection, resource, object_id, revision, raw))
                    self.db.execute('INSERT INTO receipts VALUES (?,?,?,?)', (connection, resource, event_id, digest))
                self.db.execute('''INSERT INTO checkpoints VALUES (?,?,?)
                    ON CONFLICT(connection,resource) DO UPDATE SET cursor=excluded.cursor''', (connection, resource, next_cursor))

    def read_source(self, actor, connection, resource, object_id):
        with self._mutex:
            self._permit(actor, connection, 'read', resource)
            row = self.db.execute('SELECT revision,payload FROM source_objects WHERE connection=? AND resource=? AND object_id=?',
                                  (connection, resource, object_id)).fetchone()
            return None if row is None else {'revision': row['revision'], 'payload': json.loads(row['payload'])}

    def checkpoint(self, actor, connection, resource):
        with self._mutex:
            self._permit(actor, connection, 'read', resource)
            row = self.db.execute('SELECT cursor FROM checkpoints WHERE connection=? AND resource=?', (connection, resource)).fetchone()
            return None if row is None else row['cursor']
