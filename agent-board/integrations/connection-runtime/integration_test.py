"""Real isolated Board API + authenticated local host + synthetic provider end-to-end."""
from dataclasses import replace
import os
from pathlib import Path
import tempfile
import time
import unittest
import uuid

from board_host import Binding, BoardClient, BoardHost, FileSecrets
from runtime import Refused, Secret
from test_runtime import Provider


@unittest.skipUnless(os.environ.get('TEST_CONNECTION_BOARD') == '1', 'isolated board fixture only')
class BoardIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        origin = os.environ['BOARD_URL']
        token = os.environ['BOARD_API_TOKEN']
        if origin != 'http://app:8080' or token != 'test-workspace-token-not-for-deployment':
            raise RuntimeError('This fixture only runs in the isolated compose test network')
        cls.origin = origin
        cls.admin = BoardClient(origin, lambda: Secret(token), test_http=True)
        for _ in range(120):
            try:
                cls.admin.request('/api/v1/whoami'); break
            except Refused: time.sleep(.5)
        else: raise RuntimeError('isolated board unavailable')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        suffix = uuid.uuid4().hex[:12]
        self.owner, self.agent, self.bridge = 'owner-'+suffix, 'actor-'+suffix, 'bridge-'+suffix
        self.project = 'project-'+suffix
        self.admin.request('/api/v1/users','POST',{'id':self.owner,'displayName':'Synthetic connection fixture'})
        self.admin.request('/api/v1/projects','POST',{'id':self.project,'name':'Synthetic connection fixture'})
        self.admin.request('/api/v1/agents','POST',{'id':self.bridge,'userId':self.owner})
        created = self.admin.request('/api/v1/agents','POST',{'id':self.agent,'userId':self.owner})
        self.token_path = Path(self.temp.name)/'agent-token'
        self.token_path.write_text(created['token']);self.token_path.chmod(0o600)
        self.provider_path = Path(self.temp.name)/'provider-token'
        self.provider_path.write_text('synthetic-provider-secret');self.provider_path.chmod(0o600)
        self.secrets = FileSecrets({'board':str(self.token_path),'provider':str(self.provider_path)})
        self.client = BoardClient(self.origin, lambda:self.secrets('board'),test_http=True)
        self.input = {'id':str(uuid.uuid4()),'expectedVersion':0,'name':'Fixture', 'provider':'slack',
            'tenant':'fixture-tenant','project':self.project,'bridgeAgent':self.bridge,'credentialRef':'provider',
            'resources':['R1'],'state':'configured','grants':[{'agent':self.agent,'actions':['read','create'],'resources':['R1']}]}
        self.row = self.admin.request('/api/v1/connections','POST',self.input)
        self.binding=Binding(self.input['id'],'slack','fixture-tenant',self.project,self.bridge,'provider','fixture',self.agent)
        self.provider=Provider();self.provider.provider='slack'
        self.host=None
        self.open()

    def open(self):
        self.host=BoardHost(Path(self.temp.name)/'state.db',self.client,self.binding,
            {'fixture':self.provider},self.secrets,operator=self.admin)

    def tearDown(self):
        if self.host:self.host.close()
        self.temp.cleanup()

    def edit(self, **changes):
        self.input={**self.input,**changes,'expectedVersion':self.row['version']}
        self.row=self.admin.request('/api/v1/connections/'+self.row['id'],'PUT',self.input)

    def queued(self):
        op=self.host.enqueue('request','create','R1',{'text':'synthetic message'})
        self.host.approve(op,self.host.preview(op).fingerprint)
        return op

    def test_real_board_identity_grant_approval_restart_and_dispatch(self):
        op=self.queued();self.host.close();self.host=None;self.open()
        self.assertEqual(self.host.enqueue('request','create','R1',{'text':'synthetic message'}),op)
        self.host.dispatch_one()
        self.assertEqual(self.host.status(op)['state'],'succeeded')
        self.assertEqual(self.provider.calls,[(op,self.agent,'synthetic-provider-secret')])
        self.assertNotIn('synthetic-provider-secret','\n'.join(self.host.runtime.db.iterdump()))
        print('Verified: real Board auth and central policy govern durable fake-provider execution')

    def test_board_revocation_blocks_approved_queued_write(self):
        op=self.queued();self.edit(state='revoked');self.host.dispatch_one()
        self.assertEqual(self.provider.calls,[])
        with self.assertRaises(Refused):self.host.status(op)
        print('Verified: real connection revocation prevents approved local dispatch')

    def test_board_credential_routing_change_invalidates_old_host_profile(self):
        self.queued();self.edit(credentialRef='rotated');self.host.dispatch_one()
        self.assertEqual(self.provider.calls,[])
        print('Verified: board credential-alias rotation invalidates a stale runtime binding')

    def test_disabled_bridge_blocks_current_runtime_even_with_cached_identity(self):
        self.queued();self.admin.request('/api/v1/agents/'+self.bridge,'DELETE');self.host.dispatch_one()
        self.assertEqual(self.provider.calls,[])
        print('Verified: disabled bridge is checked in the fresh central policy query')

    def test_disabled_initiator_blocks_queued_dispatch(self):
        self.queued();self.admin.request('/api/v1/agents/'+self.agent,'DELETE');self.host.dispatch_one()
        self.assertEqual(self.provider.calls,[])
        print('Verified: disabled initiating agent cannot execute queued work')

    def test_self_only_policy_rejects_identity_injection_and_wrong_resources(self):
        with self.assertRaises(Refused):self.host.enqueue('bad','create','R2',{'text':'outside'})
        with self.assertRaises(Refused):self.client.request('/api/v1/connection-access/'+self.row['id']+'/runtime-policy','POST',
            {'action':'create','resource':'R1','bindingHash':self.binding.digest(),'agentId':self.bridge})
        print('Verified: real endpoint rejects sender injection and out-of-scope resources')

    def test_real_inbound_read_grant_controls_projection_and_checkpoint(self):
        actor=self.host.actor()
        self.host.runtime.ingest_page(actor,self.row['id'],'R1',None,'cursor-1',
            [{'id':'event-1','object':'object-1','revision':1,'resource':'R1','payload':{'text':'synthetic inbound'}}])
        self.assertEqual(self.host.runtime.checkpoint(actor,self.row['id'],'R1'),'cursor-1')
        self.edit(grants=[])
        with self.assertRaises(Refused):self.host.runtime.read_source(actor,self.row['id'],'R1','object-1')
        print('Verified: real board read revocation blocks persisted provider projections')


if __name__=='__main__':unittest.main(verbosity=2)
