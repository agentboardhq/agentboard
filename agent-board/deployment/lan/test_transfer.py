import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import transfer


class TransferTests(unittest.TestCase):
    def test_manifest_requires_every_payload_and_detects_changed_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            for name in ('board.dump','images.tar','deployment.json','transfer.py','README.md'):
                (root/name).write_text('{}')
            manifest={'format':1,'files':{p.name:transfer.digest(p) for p in root.iterdir()}}
            transfer.save(root/'manifest.json',manifest)
            transfer.load_bundle(root)
            (root/'board.dump').write_text('changed')
            with self.assertRaises(transfer.TransferError): transfer.load_bundle(root)
            manifest['files']['../escape']='hash'
            transfer.save(root/'manifest.json',manifest)
            with self.assertRaises(transfer.TransferError): transfer.load_bundle(root)
        print('Verified: changed payloads and unexpected manifest paths refuse restoration.')

    def test_source_and_existing_projects_cannot_be_restore_targets(self):
        with patch('transfer.docker',return_value='') as docker:
            with self.assertRaises(transfer.TransferError): transfer.fresh_project('agent-board','agent-board')
            docker.assert_not_called()
        with patch('transfer.docker',return_value='stopped-container') as docker:
            with self.assertRaises(transfer.TransferError): transfer.fresh_project('desktop-test','agent-board')
            self.assertIn('-a',docker.call_args.args)
        print('Verified: source project and stopped target containers block a restore.')

    def test_compose_keeps_postgres_private_and_credentials_literal(self):
        settings={'db_environment':{'POSTGRES_PASSWORD':'literal$secret'},
                  'app_environment':{'Board__ApiToken':'literal${secret}'}}
        manifest={'images':{'app':{'tag':'test-app'},'db':{'tag':'test-db'}}}
        cfg=transfer.compose_config(manifest,settings,'127.0.0.1',18081,True)
        self.assertNotIn('ports',cfg['services']['db'])
        self.assertEqual(cfg['services']['app']['ports'],['127.0.0.1:18081:8080'])
        self.assertEqual(cfg['services']['app']['environment']['Board__ApiToken'],'literal$${secret}')
        self.assertEqual(cfg['services']['app']['pull_policy'],'never')
        self.assertNotIn('build',cfg['services']['app'])
        print('Verified: only the app is published, secrets are literal and images cannot rebuild or pull.')

    def test_wildcard_public_and_linklocal_bindings_are_rejected(self):
        for address in ('0.0.0.0','8.8.8.8','169.254.1.1','224.0.0.1','::1'):
            with self.assertRaises(transfer.TransferError): transfer.validate_bind(address)
        transfer.validate_bind('127.0.0.1')
        print('Verified: publishing requires a concrete private or loopback IPv4 interface.')


if __name__=='__main__':unittest.main()
