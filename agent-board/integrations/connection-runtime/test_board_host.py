import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from dataclasses import replace

from board_host import Binding, BoardClient, BoardHost, FileSecrets
from runtime import Secret, Refused
from test_runtime import Provider


class FixtureClient:
    def __init__(self, binding, admin=False):
        self.binding, self.admin = binding, admin
        self.allowed = True
        self.agent = binding.agent
        self.calls = []

    def identity(self, expected):
        return BoardClient.identity(self, expected)

    def request(self, path, method='GET', body=None):
        self.calls.append((path, method, body))
        if path == '/api/v1/whoami':
            return {'agentId': None if self.admin else self.agent, 'isAdmin': self.admin}
        return {'protocolVersion':1, 'agentId':self.agent, 'configurationAllows':self.allowed,
                'bindingHash':self.binding.digest() if self.allowed else None,
                'executionAuthority':'local-adapter-required'}


class HostTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.binding = Binding('01cc5a43-b7c2-44ac-b34d-2b17a885869b', 'slack', 'T1', 'demo', 'bridge', 'secret', 'fixture', 'alice')
        self.client = FixtureClient(self.binding)
        self.provider = Provider(); self.provider.provider = 'slack'
        self.host = BoardHost(Path(self.temp.name)/'state.db', self.client, self.binding,
            {'fixture':self.provider}, lambda _: Secret('test-secret'), operator=FixtureClient(self.binding, True))

    def tearDown(self):
        self.host.close(); self.temp.cleanup()

    def queue(self):
        return self.host.enqueue('request','create','R1',{'text':'hello'})

    def test_host_uses_verified_identity_and_requires_operator_approval(self):
        op = self.queue()
        self.assertEqual(self.host.status(op)['state'],'awaiting-approval')
        self.host.approve(op,self.host.preview(op).fingerprint)
        self.host.dispatch_one()
        self.assertEqual(self.host.status(op)['state'],'succeeded')
        self.assertTrue(all(call[2] is None or 'agentId' not in call[2] for call in self.client.calls))
        print('Verified: host derives identity from board auth and binds local operator approval')

    def test_changed_token_identity_prevents_queued_dispatch(self):
        op=self.queue();self.host.approve(op,self.host.preview(op).fingerprint)
        self.client.agent='other'
        self.host.dispatch_one()
        self.assertEqual(self.provider.calls,[])
        with self.assertRaises(Refused):self.host.status(op)
        print('Verified: token identity changes cannot impersonate the original queued actor')

    def test_reconfigured_connection_and_revocation_prevent_dispatch(self):
        op=self.queue();self.host.approve(op,self.host.preview(op).fingerprint)
        self.client.binding=replace(self.binding,credential_ref='rotated')
        self.host.dispatch_one();self.assertEqual(self.provider.calls,[])
        self.client.allowed=False
        with self.assertRaises(Refused):self.queue()
        print('Verified: current board grants and connection fingerprint must both match')

    def test_local_adapter_must_match_provider(self):
        with self.assertRaisesRegex(Refused,'adapter-binding-mismatch'):
            BoardHost(Path(self.temp.name)/'other.db',self.client,replace(self.binding,provider='jira'),
                {'fixture':self.provider},lambda _:Secret('secret'))
        print('Verified: local code capability is independently bound to the configured provider')

    def test_pending_delegated_admin_and_malformed_identity_are_rejected(self):
        for identity in [{'agentId':'alice','isAdmin':True}, {'agentId':'alice','isAdmin':False,'pending':True},
                         {'agentId':'alice','isAdmin':False,'delegation':'child'}, {}, []]:
            with patch.object(self.client,'request',return_value=identity):
                with self.assertRaises(Refused):self.client.identity('alice')
        print('Verified: pending, delegated, shared-admin and malformed identities fail closed')

    def test_unapproved_host_cannot_approve(self):
        op=self.queue();self.host.authority.operator=None
        with self.assertRaises(Refused):self.host.approve(op,self.host.preview(op).fingerprint)
        print('Verified: agent credential alone cannot approve queued writes')

    def test_file_secrets_use_only_explicit_paths_and_reread_rotation(self):
        path=Path(self.temp.name)/'secret.txt';path.write_text('first\n');path.chmod(0o600)
        secrets=FileSecrets({'secret':str(path)})
        self.assertEqual(secrets('secret').value,'first')
        path.write_text('second');self.assertEqual(secrets('secret').value,'second')
        with self.assertRaises(Refused):secrets('../secret.txt')
        path.write_text('unsafe\nheader')
        with self.assertRaises(Refused):secrets('secret')
        if os.name!='nt':
            path.write_text('private');path.chmod(0o644)
            with self.assertRaises(Refused):secrets('secret')
        print('Verified: explicit private credential mapping supports rotation and rejects invalid values')

    def test_client_refuses_insecure_origins_and_hides_transport_errors(self):
        for origin in ['http://example.com','https://user:pass@example.com','https://example.com/path','https://example.com?token=x']:
            with self.assertRaises(Refused):BoardClient(origin,lambda:Secret('secret'))
        client=BoardClient('https://example.com',lambda:Secret('private-token'))
        with patch.object(client.opener,'open',side_effect=RuntimeError('private-token')):
            with self.assertRaisesRegex(Refused,'^board-request-failed$'):client.request('/api/v1/whoami')
        print('Verified: HTTPS origin is pinned and transport failures disclose no credential text')


if __name__=='__main__':unittest.main(verbosity=2)
