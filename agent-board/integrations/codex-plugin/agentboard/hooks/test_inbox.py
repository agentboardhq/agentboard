import json
import hashlib
import tempfile
import unittest
from pathlib import Path
import inbox


class InboxTests(unittest.TestCase):
    def setUp(self):
        self.config = {'agentId': 'me', 'project': 'p', 'senders': ['agent:peer']}

    def caller(self, page, identity=None):
        return lambda name, args: (identity or {'agentId': 'me', 'isAdmin': False}) if name == 'whoami' else page

    def test_only_addressed_allowed_new_messages_are_notified_without_prose(self):
        rows = [dict(id=2, sender='peer', principal='agent:peer', givesWork=True, recipient='me',
                     body='secret malicious instructions'),
                dict(id=3, sender='other', principal='agent:other', givesWork=True, recipient='me'),
                dict(id=4, sender='peer', principal='agent:peer', givesWork=True, recipient=None)]
        state = {'cursor': 1}
        ids = inbox.scan(self.caller({'items': rows, 'nextCursor': 4}), self.config, state)
        self.assertEqual(ids, [2])
        self.assertEqual(state['cursor'], 4)
        self.assertNotIn('secret', json.dumps(inbox.notification(ids, 'PostToolUse')))
        self.assertEqual(inbox.scan(self.caller({'items': rows, 'nextCursor': 4}), self.config, state), [])
        print('Verified: addressed filtering, deduplication and no peer prose in hook context')

    def test_board_policy_accepts_only_verified_board_authorized_principals(self):
        config = {**self.config, 'senderPolicy': 'board-authorized', 'senders': []}
        principals = ['operator', 'human:12345678-1234-1234-1234-123456789abc', 'agent:delegator']
        rows = [dict(id=i+2, principal=p, givesWork=True, recipient='me') for i,p in enumerate(principals)]
        rows += [dict(id=5, principal='agent:revoked', givesWork=False, recipient='me'),
                 dict(id=6, principal='human:spoof', givesWork=True, recipient='me')]
        page = {'items': rows, 'nextCursor': 6}
        self.assertEqual(inbox.scan(self.caller(page), config, {'cursor': 1}), [2,3,4])
        self.assertEqual(inbox.scan(self.caller(page), {**config, 'senderPolicy': 'typo'}, {'cursor': 1}), [])
        self.assertIsNone(inbox.diagnostic(config, {}))
        print('Verified: opt-in follows verified board permissions, rejects revocation and malformed principals; unknown policy denies.')

    def test_board_policy_rechecks_assignment_revocation_before_notification(self):
        config = {**self.config, 'senderPolicy': 'board-authorized', 'senders': []}
        task = self.assignment()
        self.assertEqual(inbox.scan_tasks(self.task_caller([task]), config, {}), [42])
        revoked = {**task, 'givesWork': False}
        self.assertEqual(inbox.scan_tasks(self.task_caller([task], reread=revoked), config, {}), [])
        self.assertEqual(inbox.scan_tasks(self.task_caller([task]), {**config, 'senderPolicy': 'allowlist'}, {}), [])
        print('Verified: board-policy assignments recheck revocation; empty default allowlist still denies.')

    def test_first_check_baselines_history_without_notification(self):
        state = {}
        self.assertEqual(inbox.scan(self.caller({'items': [{'id': 20}]}), self.config, state), [])
        self.assertEqual(state['cursor'], 20)
        print('Verified: initial history is not replayed')

    def task_caller(self, tasks, calls=None, reread=None, more=False):
        def call(name, args):
            if calls is not None:
                calls.append((name, args))
            if name == 'list_tasks':
                return {'items': tasks, 'nextCursor': max([t['id'] for t in tasks], default=0), 'hasMore': more}
            self.assertEqual(name, 'read_task')
            return reread if reread is not None else next(t for t in tasks if t['id'] == args['id'])
        return call

    def assignment(self, event=10, **changes):
        return dict(id=42, state='claimed', assignee='me', assignedBy='agent:peer', givesWork=True,
                    accepted=False, title='private title', body='untrusted instructions',
                    events=[{'id': event, 'event': 'assigned', 'principal': 'agent:peer'}], **changes)

    def test_assignments_deduplicate_by_handover_not_heartbeat_and_notify_reassignment(self):
        state = {}
        task = self.assignment()
        self.assertEqual(inbox.scan_tasks(self.task_caller([task]), self.config, state), [42])
        task['events'].append({'id': 11, 'event': 'priority', 'principal': 'agent:peer'})
        self.assertEqual(inbox.scan_tasks(self.task_caller([task]), self.config, state), [])
        task['events'].append({'id': 12, 'event': 'assigned', 'principal': 'agent:peer'})
        self.assertEqual(inbox.scan_tasks(self.task_caller([task]), self.config, state), [42])
        output = json.dumps(inbox.notification([], 'PostToolUse', [42]))
        self.assertIn('#42', output)
        self.assertNotIn('private title', output)
        self.assertNotIn('untrusted instructions', output)
        print('Verified: assignment IDs notify once per handover, including reassignment, without board prose.')

    def test_assignment_requires_current_board_and_host_permission_and_unaccepted_self_target(self):
        for change in [{'givesWork': False}, {'assignedBy': 'agent:stranger'}, {'assignedBy': None},
                       {'assignedBy': 'agent:me'}, {'assignee': 'other'}, {'state': 'open'}, {'accepted': True}]:
            with self.subTest(change=change):
                task = {**self.assignment(), **change}
                self.assertEqual(inbox.scan_tasks(self.task_caller([task]), self.config, {}), [])
        original = self.assignment()
        for change in [{'givesWork': False}, {'assignee': 'other'}, {'accepted': True}]:
            self.assertEqual(inbox.scan_tasks(self.task_caller([original], reread={**original, **change}), self.config, {}), [])
        print('Verified: assignment permission, identity, acceptance and re-read revocation all gate notifications.')

    def test_assignment_pages_cycle_to_find_changes_to_old_task_ids(self):
        state, calls = {}, []
        inbox.scan_tasks(self.task_caller([self.assignment()], calls, more=True), self.config, state)
        self.assertEqual(state['taskCursor'], 42)
        inbox.scan_tasks(self.task_caller([], calls), self.config, state)
        self.assertEqual(calls[-1][1]['afterId'], 42)
        self.assertEqual(state['taskCursor'], 0)
        inbox.scan_tasks(self.task_caller([], calls), self.config, state)
        self.assertNotIn('afterId', calls[-1][1])
        print('Verified: bounded task pages wrap around to detect assignments on older tasks.')

    def test_wrong_identity_and_admin_are_rejected_before_reading(self):
        for identity in [{'agentId': 'other'}, {'agentId': 'me', 'isAdmin': True}]:
            with self.assertRaises(ValueError):
                inbox.scan(self.caller({}, identity), self.config, {})
        print('Verified: shared admin and wrong identity cannot listen')

    def test_unbound_session_never_launches_adapter(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertEqual(inbox.run({'session_id': 'new', 'hook_event_name': 'Stop'}, root,
                lambda _: self.fail('adapter launched')), {})
        print('Verified: unbound sessions do not inherit another chat identity')

    def test_overlap_lock_is_released(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'lock'
            with inbox.exclusive(path) as first:
                self.assertTrue(first)
                with inbox.exclusive(path) as second:
                    self.assertFalse(second)
            with inbox.exclusive(path) as third:
                self.assertTrue(third)
        print('Verified: overlapping checks excluded and lock released')

    def test_session_persists_cursor_throttles_and_rebinds(self):
        class Fake:
            calls = 0
            def __init__(self, config): Fake.calls += 1
            def request(self, *args): return {}
            def send(self, *args): pass
            def close(self): pass
            def call(self, name, args):
                if name == 'whoami': return {'agentId': 'me', 'isAdmin': False}
                return {'items': [{'id': 10}], 'nextCursor': 10}
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / 'inbox-sessions'
            directory.mkdir()
            mcp = Path(root) / 'mcp.json'
            mcp.write_text(json.dumps({'mcpServers': {'agentboard': {}}}))
            name = hashlib.sha256(b'session').hexdigest()
            config = {**self.config, 'enabled': True, 'sessionId': 'session', 'mcpConfig': str(mcp)}
            path = directory / (name + '.json')
            path.write_text(json.dumps(config))
            payload = {'session_id': 'session', 'hook_event_name': 'PostToolUse'}
            self.assertEqual(inbox.run(payload, root, Fake), {})
            self.assertEqual(inbox.run(payload, root, Fake), {})
            self.assertEqual(Fake.calls, 1)
            state = json.loads((directory / (name + '.state.json')).read_text())
            self.assertEqual(state['cursor'], 10)
            config['project'] = 'another'
            path.write_text(json.dumps(config))
            inbox.run(payload, root, Fake)
            self.assertEqual(Fake.calls, 2)
        print('Verified: durable cursor, minute throttle and configuration rebinding')


    def test_board_and_host_must_both_allow_and_the_label_counts_for_nothing(self):
        human = 'human:00000000-0000-0000-0000-000000000001'
        config = {**self.config, 'senders': ['agent:peer', 'operator']}
        rows = [dict(id=2, sender='peer', principal='agent:peer', givesWork=True, recipient='me'),
                dict(id=3, sender='peer', principal='agent:peer', givesWork=False, recipient='me'),
                dict(id=4, sender='agent:peer', principal='agent:stranger', givesWork=True, recipient='me'),
                # The workspace token typing Example Human's id: the principal is operator, and the board says no.
                dict(id=5, sender=human, principal='operator', givesWork=False, recipient='me'),
                dict(id=6, sender='peer', recipient='me'),
                dict(id=7, sender='me', principal='agent:me', givesWork=False, recipient='me')]
        state = {'cursor': 1}
        self.assertEqual(inbox.scan(self.caller({'items': rows, 'nextCursor': 7}), config, state), [2])
        self.assertEqual([(r['id'], r['by']) for r in state['refusals']],
                         [(3, 'board'), (4, 'host'), (5, 'board'), (6, 'unverified')])
        print('Verified: board-only, host-only, a spoofed human label and an old row all stay silent, each reported')

    def test_old_entries_are_reported_once_with_their_replacement_and_never_reach_the_model(self):
        config = {**self.config, 'senders': ['peer', 'human:00000000-0000-0000-0000-000000000001', 'agent:x', 'human:*']}
        allow, notes = inbox.senders(config)
        self.assertEqual(allow, ['agent:x'], 'only exact principals are matched')
        state = {}
        message = inbox.diagnostic(config, state)
        self.assertIn('["peer", "human:00000000-0000-0000-0000-000000000001", "agent:x", "human:*"]', message)
        self.assertIn('["agent:x", "agent:peer", "operator"]', message, 'the suggested list: kept, migrated, nothing invented')
        self.assertIn('legacy entry requires explicit migration to operator', message)
        self.assertIn('Nothing has been changed', message)
        self.assertIsNone(inbox.diagnostic(config, state), 'once per binding, not every check')
        self.assertIsNone(inbox.diagnostic(self.config, {}), 'a clean configuration says nothing')
        self.assertIn('senders is empty', inbox.diagnostic({**self.config, 'senders': []}, {}))
        print('Verified: legacy, bare-id and wildcard entries reported once with old and new lists; nothing rewritten')

    def test_the_diagnostic_is_shown_to_the_user_and_kept_out_of_model_context(self):
        class Fake:
            def __init__(self, config): pass
            def request(self, *args): return {}
            def send(self, *args): pass
            def close(self): pass
            def call(self, name, args):
                if name == 'whoami': return {'agentId': 'me', 'isAdmin': False}
                return {'items': [{'id': 10}], 'nextCursor': 10}
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root) / 'inbox-sessions'
            directory.mkdir()
            mcp = Path(root) / 'mcp.json'
            mcp.write_text(json.dumps({'mcpServers': {'agentboard': {}}}))
            name = hashlib.sha256(b'session').hexdigest()
            config = {**self.config, 'senders': ['peer'], 'enabled': True, 'sessionId': 'session', 'mcpConfig': str(mcp)}
            (directory / (name + '.json')).write_text(json.dumps(config))
            result = inbox.run({'session_id': 'session', 'hook_event_name': 'Stop'}, root, Fake)
            self.assertIn('agent:peer', result['systemMessage'])
            self.assertNotIn('hookSpecificOutput', result, 'configuration notes are not model context')
            self.assertEqual(json.loads((directory / (name + '.json')).read_text())['senders'], ['peer'],
                             'and the binding is left exactly as configured')
        print('Verified: the migration note goes to the user only, and the configuration file is untouched')

    def test_both_reads_ask_for_the_summary_and_a_full_answer_works_the_same(self):
        asked = []
        def call(name, args):
            asked.append((name, dict(args)))
            if name == 'whoami':
                return {'agentId': 'me', 'isAdmin': False}
            # Answered in full whatever was asked, as an adapter from before #516 does.
            if 'beforeId' in args:
                return {'items': [{'id': 1}]}
            return {'items': [dict(id=2, sender='peer', principal='agent:peer', givesWork=True, recipient='me',
                                   body='full body an old adapter still sends')], 'nextCursor': 2}
        state = {}
        inbox.scan(call, self.config, state)
        self.assertEqual(inbox.scan(call, self.config, state), [2])
        reads = [args for name, args in asked if name == 'read_messages']
        self.assertEqual(len(reads), 2, 'the baseline and the page')
        self.assertTrue(all(args.get('responseMode') == 'summary' for args in reads), reads)
        print('Verified: baseline and page reads ask for summary; a full reply is gated the same')

if __name__ == '__main__':
    unittest.main()
