"""Contract tests use synthetic policy, secret store and provider; never contact a network."""
from dataclasses import replace
import multiprocessing
from pathlib import Path
import tempfile
import unittest

from runtime import Runtime, Principal, Permit, Secret, Outcome, Refused


class Authority:
    def __init__(self):
        self.allowed = {('alice', 'c1', a, 'R1') for a in ('read', 'create', 'update')}
        self.permit = Permit('fixture', 'private-alias', False)
        self.reviewer_enabled = True
        self.calls = []

    def check(self, actor, connection, action, resource):
        self.calls.append((actor.agent, connection, action, resource))
        if (actor.agent, connection, action, resource) not in self.allowed:
            raise Refused('denied')
        return self.permit

    def can_approve(self, reviewer, operation):
        return self.reviewer_enabled and reviewer.agent == 'operator'


class Provider:
    actions = frozenset({'read', 'create', 'update'})

    def __init__(self):
        self.calls = []
        self.outcome = Outcome('succeeded', 'object-1')

    def validate(self, action, payload):
        if not isinstance(payload, dict) or set(payload) != {'text'} or not isinstance(payload['text'], str):
            raise ValueError('bad schema')
        return payload

    def execute(self, op, secret):
        self.calls.append((op.id, op.agent, secret.value))
        if isinstance(self.outcome, BaseException): raise self.outcome
        return self.outcome


def try_owner(path, channel):
    try:
        r = Runtime(path, Authority(), {'fixture': Provider()}, lambda _: Secret('test'))
        r.close()
        channel.put('unexpected-owner')
    except Refused as e:
        channel.put(str(e))


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / 'private' / 'runtime.db'
        self.policy, self.provider = Authority(), Provider()
        self.now = 1000.0
        self.secret_calls = []
        self.actor, self.reviewer = Principal('alice'), Principal('operator')
        self.open()

    def resolve(self, alias):
        self.secret_calls.append(alias)
        return Secret('synthetic-secret-not-for-logs')

    def open(self):
        self.runtime = Runtime(self.path, self.policy, {'fixture': self.provider}, self.resolve, lambda: self.now)

    def restart(self):
        self.runtime.close(); self.open()

    def tearDown(self):
        self.runtime.close(); self.temp.cleanup()

    def queue(self, request='request-1', actor=None, resource='R1', payload=None):
        return self.runtime.enqueue(actor or self.actor, request, 'c1', 'create', resource, payload or {'text': 'hello'})

    def state(self, op):
        return self.runtime.status(self.actor, op)['state']

    def approve(self, op):
        self.runtime.approve(self.reviewer, op, self.runtime.preview(self.reviewer, op).fingerprint)

    def event(self, event='e1', obj='o1', revision=1, text='first', resource='R1'):
        return {'id': event, 'object': obj, 'revision': revision, 'resource': resource, 'payload': {'text': text}}

    def page(self, events, previous=None, next_cursor='p1'):
        self.runtime.ingest_page(self.actor, 'c1', 'R1', previous, next_cursor, events)

    def verified(self, text):
        print('Verified: ' + text)

    def test_allowed_write_survives_restart_and_preserves_initiator(self):
        op = self.queue(); self.restart()
        self.assertEqual(self.runtime.dispatch_one(), op)
        self.assertEqual(self.state(op), 'succeeded')
        self.assertEqual(self.provider.calls, [(op, 'alice', 'synthetic-secret-not-for-logs')])
        self.assertIsNone(self.runtime.dispatch_one())
        self.verified('durable queued write dispatches once as its initiating agent')

    def test_idempotent_retry_returns_same_id_and_changed_payload_conflicts(self):
        op = self.queue(); self.restart()
        self.assertEqual(op, self.queue())
        with self.assertRaisesRegex(Refused, 'idempotency-conflict'):
            self.queue(payload={'text': 'different'})
        self.verified('idempotency is durable and binds the exact operation payload')

    def test_ungranted_actor_resource_and_action_never_queue(self):
        for actor, resource in [(Principal('bridge'), 'R1'), (self.actor, 'R2')]:
            with self.assertRaises(Refused): self.queue(actor=actor, resource=resource)
        with self.assertRaises(Refused):
            self.runtime.enqueue(self.actor, 'delete', 'c1', 'delete', 'R1', {'text': 'x'})
        self.assertEqual(self.runtime.db.execute('SELECT COUNT(*) FROM operations').fetchone()[0], 0)
        self.assertEqual(self.secret_calls, [])
        self.verified('bridge identity, wrong resources and ungranted actions cannot borrow authority')

    def test_missing_adapter_or_capability_stays_denied(self):
        self.policy.permit = replace(self.policy.permit, adapter='absent')
        with self.assertRaisesRegex(Refused, 'unsupported-operation'): self.queue()
        self.policy.permit = replace(self.policy.permit, adapter='fixture')
        self.provider.actions = frozenset({'read'})
        with self.assertRaisesRegex(Refused, 'unsupported-operation'): self.queue()
        self.verified('configuration grants do not invent provider capabilities')

    def test_revocation_after_enqueue_blocks_dispatch_and_status_reads(self):
        op = self.queue(); self.policy.allowed.clear(); self.restart()
        self.runtime.dispatch_one()
        self.assertEqual(self.provider.calls, [])
        self.assertEqual(self.secret_calls, [])
        with self.assertRaises(Refused): self.runtime.status(self.actor, op)
        self.assertEqual(self.runtime.db.execute('SELECT state FROM operations').fetchone()[0], 'blocked')
        self.verified('revocation is rechecked after restart before dispatch and access')

    def test_revocation_during_credential_refresh_blocks_dispatch(self):
        self.queue()
        def resolve(_):
            self.policy.allowed.clear()
            return Secret('secret')
        self.runtime.resolve_secret = resolve
        self.runtime.dispatch_one()
        self.assertEqual(self.provider.calls, [])
        self.verified('credential refresh cannot retain stale permission to dispatch')

    def test_approval_binds_exact_payload_and_requires_authorized_reviewer(self):
        self.policy.permit = replace(self.policy.permit, approval_required=True)
        op = self.queue()
        self.assertEqual(self.state(op), 'awaiting-approval')
        self.assertIsNone(self.runtime.dispatch_one())
        digest = self.runtime.preview(self.actor, op).fingerprint
        with self.assertRaises(Refused): self.runtime.approve(self.actor, op, digest)
        with self.assertRaisesRegex(Refused, 'approval-mismatch'):
            self.runtime.approve(self.reviewer, op, 'wrong')
        self.approve(op); self.runtime.dispatch_one()
        self.assertEqual(self.state(op), 'succeeded')
        self.verified('only authorized exact-payload approval releases the operation')

    def test_new_approval_requirement_stops_previously_queued_write(self):
        op = self.queue(); self.policy.permit = replace(self.policy.permit, approval_required=True)
        self.runtime.dispatch_one()
        self.assertEqual(self.state(op), 'awaiting-approval')
        self.assertEqual(self.provider.calls, [])
        self.verified('queued operations honor a newly enabled approval requirement')

    def test_expired_or_revoked_reviewer_approval_stops_execution(self):
        for revoke in (False, True):
            self.policy.reviewer_enabled = True
            self.policy.permit = replace(self.policy.permit, approval_required=True)
            op = self.queue(str(revoke)); self.approve(op)
            if revoke: self.policy.reviewer_enabled = False
            else: self.now += 3601
            self.runtime.dispatch_one()
            self.assertEqual(self.state(op), 'awaiting-approval')
        self.assertEqual(self.provider.calls, [])
        self.verified('approval expiry and reviewer revocation are checked at execution')

    def test_policy_change_during_secret_resolution_fails_closed(self):
        op = self.queue()
        def resolve(_):
            self.policy.permit = replace(self.policy.permit, approval_required=True)
            return Secret('secret')
        self.runtime.resolve_secret = resolve
        self.runtime.dispatch_one()
        self.assertEqual(self.state(op), 'blocked')
        self.assertEqual(self.provider.calls, [])
        self.verified('late approval policy changes cannot slip through secret resolution')

    def test_definite_rate_limit_retries_after_backoff_with_same_key(self):
        op = self.queue(); self.provider.outcome = Outcome('retry', retry_after=30)
        self.runtime.dispatch_one(); self.restart()
        self.assertEqual(self.state(op), 'retry'); self.assertIsNone(self.runtime.dispatch_one())
        self.now += 30; self.provider.outcome = Outcome('succeeded', 'ok')
        self.runtime.dispatch_one()
        self.assertEqual([c[0] for c in self.provider.calls], [op, op])
        self.assertEqual(self.state(op), 'succeeded')
        self.verified('definite non-application retries honor backoff and stable idempotency')

    def test_retry_rechecks_current_grants(self):
        self.queue(); self.provider.outcome = Outcome('retry')
        self.runtime.dispatch_one(); self.now += 30; self.policy.allowed.clear()
        self.runtime.dispatch_one()
        self.assertEqual(len(self.provider.calls), 1)
        self.verified('permission revoked during retry delay prevents another provider call')

    def test_retry_budget_is_bounded(self):
        op = self.queue(); self.provider.outcome = Outcome('retry')
        for _ in range(10):
            self.runtime.dispatch_one(); self.now += 4000
        self.assertEqual(len(self.provider.calls), 5)
        self.assertEqual(self.state(op), 'failed')
        self.verified('retry budget prevents infinite provider loops')

    def test_unknown_exception_is_quarantined_without_secret_output(self):
        op = self.queue(); self.provider.outcome = RuntimeError('synthetic-secret-not-for-logs')
        self.runtime.dispatch_one(); self.restart()
        self.assertEqual(self.state(op), 'uncertain')
        self.assertIsNone(self.runtime.dispatch_one())
        dump = '\n'.join(self.runtime.db.iterdump())
        self.assertNotIn('synthetic-secret-not-for-logs', dump)
        self.assertNotIn('synthetic-secret-not-for-logs', repr(Secret('synthetic-secret-not-for-logs')))
        self.verified('unknown outcomes are not retried and exception/credential text is not persisted')

    def test_crash_after_dispatch_is_uncertain_on_restart_and_requires_reconciliation(self):
        op = self.queue(); self.provider.outcome = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt): self.runtime.dispatch_one()
        self.restart()
        self.assertEqual(self.state(op), 'uncertain'); self.assertIsNone(self.runtime.dispatch_one())
        with self.assertRaises(Refused): self.runtime.resume_blocked(self.actor, op)
        with self.assertRaises(Refused): self.runtime.reconcile(self.actor, op, True)
        self.runtime.reconcile(self.reviewer, op, True, 'verified-object')
        self.assertEqual(self.state(op), 'succeeded'); self.assertEqual(len(self.provider.calls), 1)
        self.verified('interrupted dispatch cannot silently resend; reconciliation records external evidence')

    def test_private_store_failure_is_blocked_and_explicitly_resumable(self):
        op = self.queue()
        self.runtime.resolve_secret = lambda _: (_ for _ in ()).throw(RuntimeError('private-value'))
        self.runtime.dispatch_one(); self.assertEqual(self.state(op), 'blocked')
        self.assertNotIn('private-value', '\n'.join(self.runtime.db.iterdump()))
        self.runtime.resolve_secret = self.resolve
        self.runtime.resume_blocked(self.actor, op); self.runtime.dispatch_one()
        self.assertEqual(self.state(op), 'succeeded')
        self.verified('credential-store failure does not leak values and requires explicit recovery')

    def test_schema_change_blocks_previously_valid_queued_payload(self):
        op = self.queue()
        self.provider.validate = lambda action, value: {'text': value['text'] + '!'}
        self.runtime.dispatch_one()
        self.assertEqual(self.state(op), 'blocked'); self.assertEqual(self.provider.calls, [])
        self.verified('adapter changes cannot silently change an approved or queued payload')

    def test_invalid_payload_is_rejected_before_persistence(self):
        with self.assertRaises(Refused): self.queue(payload={'text': 'ok', 'token': 'secret'})
        self.assertNotIn('secret', '\n'.join(self.runtime.db.iterdump()))
        self.verified('adapter schema rejects unexpected payload fields before persistence')

    def test_other_agent_cannot_observe_operations(self):
        op = self.queue()
        with self.assertRaises(Refused): self.runtime.status(Principal('other'), op)
        with self.assertRaises(Refused): self.runtime.preview(Principal('other'), op)
        self.verified('operation status and payload require owner or authorized reviewer')

    def test_inbound_duplicate_and_out_of_order_events_preserve_newest_source(self):
        self.page([self.event(revision=2, text='new')]); self.restart()
        self.page([self.event(revision=2, text='new'), self.event('e2', revision=1)], 'p1', 'p2')
        self.assertEqual(self.runtime.read_source(self.actor, 'c1', 'R1', 'o1'),
                         {'revision': 2, 'payload': {'text': 'new'}})
        self.assertEqual(self.runtime.checkpoint(self.actor, 'c1', 'R1'), 'p2')
        self.verified('restart, duplicate events and old revisions do not regress source state')

    def test_conflicting_event_rolls_back_entire_page_and_checkpoint(self):
        self.page([self.event()])
        with self.assertRaisesRegex(Refused, 'event-id-conflict'):
            self.page([self.event('e2', 'o2'), self.event(text='changed')], 'p1', 'p2')
        self.assertIsNone(self.runtime.read_source(self.actor, 'c1', 'R1', 'o2'))
        self.assertEqual(self.runtime.checkpoint(self.actor, 'c1', 'R1'), 'p1')
        self.verified('conflicting receipt rolls back both objects and checkpoint atomically')

    def test_equal_revision_conflicts_and_stale_checkpoint_are_rejected(self):
        self.page([self.event()])
        with self.assertRaisesRegex(Refused, 'source-revision-conflict'):
            self.page([self.event('e2', text='changed')], 'p1', 'p2')
        with self.assertRaisesRegex(Refused, 'checkpoint-conflict'):
            self.page([self.event('e3', revision=3)], None, 'p3')
        self.verified('source revision conflicts and stale checkpoint writers cannot overwrite state')

    def test_denied_or_mixed_scope_page_never_persists_partial_data(self):
        with self.assertRaisesRegex(Refused, 'invalid-event-scope'):
            self.page([self.event(), self.event('e2', resource='R2')])
        self.assertIsNone(self.runtime.read_source(self.actor, 'c1', 'R1', 'o1'))
        self.policy.allowed.clear()
        with self.assertRaises(Refused): self.page([self.event()])
        self.assertEqual(self.runtime.db.execute('SELECT COUNT(*) FROM receipts').fetchone()[0], 0)
        self.verified('read authorization and whole-page resource validation precede persistence')

    def test_revocation_blocks_cached_source_and_checkpoint_reads(self):
        self.page([self.event()]); self.policy.allowed.clear()
        with self.assertRaises(Refused): self.runtime.read_source(self.actor, 'c1', 'R1', 'o1')
        with self.assertRaises(Refused): self.runtime.checkpoint(self.actor, 'c1', 'R1')
        self.verified('persisted source data does not bypass revoked read grants')

    def test_second_process_cannot_take_active_runtime_ownership(self):
        context = multiprocessing.get_context('spawn')
        channel = context.Queue()
        process = context.Process(target=try_owner, args=(str(self.path), channel))
        process.start(); process.join(10)
        if process.is_alive():
            process.terminate(); process.join(); self.fail('lock test timed out')
        self.assertEqual(process.exitcode, 0)
        self.assertEqual(channel.get(timeout=2), 'runtime-already-owned')
        channel.close(); channel.join_thread()
        self.verified('a second process cannot recover or dispatch another live runtime state')


if __name__ == '__main__':
    unittest.main(verbosity=2)
