"""Publication guarantees without a real board, credentials, or Docker."""
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('sync', Path(__file__).with_name('wiki-sync.py'))
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class ReleaseTests(unittest.TestCase):
    def test_board_selection_preserves_ids_but_does_not_approve_new_pages(self):
        state = {'pages': [dict(id='old', sourcePath='old', publicPath='old', approval={'sourceHash':'x'})]}
        sync.apply_selection(state, {'schemaVersion':1, 'paths':['new/page']})
        self.assertTrue(state['pages'][0]['excluded'])
        self.assertNotIn('approval', state['pages'][1])
        new_id = state['pages'][1]['id']
        sync.apply_selection(state, {'schemaVersion':1, 'paths':['old', 'new/page']})
        self.assertNotIn('approval', state['pages'][0])
        self.assertEqual(state['pages'][1]['id'], new_id)
        print('Verified: downloaded selection excludes old pages and requires fresh review for new or reselected pages.')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.ledger = self.root / 'private.json'
        self.public = dict(id='intro', path='intro', title='Public intro', tags=['help'], markdown='Safe public guide.\n')
        self.live = dict(path='private/intro', version=3, updatedAt='2026-10-09', title='Internal title', tags=['internal'], markdown='PRIVATE SOURCE CONTENT', project='private-project')
        self.entry = dict(id='intro', publicPath='intro', sourcePath='private/intro')
        self.state = dict(pages=[self.entry], sourceLabel='PRIVATE BOARD')
        self.calls = []
        self.entry['preparedHash'] = sync.digest(sync.snapshot(self.live, 'private/intro'))
        file = sync.candidate_file(self.ledger, self.entry)
        file.parent.mkdir()
        sync.write(file, self.public)
        sync.approve(self.state, self.fetch, self.ledger, 'intro', sync.review_hash(self.entry, self.public))
        self.manifest = dict(schemaVersion=1, bundleId='starter', version=2, pages=[dict(id='intro', path='intro', title='Public intro', tags=['help'], file='intro.md', sha256=__import__('hashlib').sha256(self.public['markdown'].encode()).hexdigest())])

    def fetch(self, path):
        self.calls.append(path)
        self.assertEqual(path, 'private/intro')
        return copy.deepcopy(self.live)

    def test_only_explicit_sources_are_read_and_private_metadata_is_not_exported(self):
        manifest, files = sync.public_bundle(sync.approved_pages(self.state, self.fetch), self.manifest)
        serialized = json.dumps(manifest) + str(files)
        for secret in ['PRIVATE', 'private/intro', 'private-project', 'sourceLabel', 'updatedAt', 'approvedAt']:
            self.assertNotIn(secret, serialized)
        self.assertEqual(set(self.calls), {'private/intro'})
        print('Verified: only explicit wiki paths read; public output excludes source metadata and unreviewed text.')

    def test_source_edit_invalidates_approval_even_if_public_candidate_is_unchanged(self):
        self.live['version'] += 1
        with self.assertRaisesRegex(ValueError, 'stale'):
            sync.approved_pages(self.state, self.fetch)
        with self.assertRaisesRegex(ValueError, 'changed during review'):
            sync.approve(self.state, self.fetch, self.ledger, 'intro', sync.review_hash(self.entry, self.public))
        print('Verified: edits invalidate approval and a source changing during review cannot be approved.')

    def test_unreviewed_candidate_edits_cannot_inherit_old_approval_hash(self):
        old_hash = sync.review_hash(self.entry, self.public)
        self.public['markdown'] = 'different content'
        sync.write(sync.candidate_file(self.ledger, self.entry), self.public)
        with self.assertRaisesRegex(ValueError, 'differs'):
            sync.approve(self.state, self.fetch, self.ledger, 'intro', old_hash)
        print('Verified: approval names the exact reviewed sanitized content and source pair.')

    def test_repeat_export_is_deterministic_and_only_changed_content_bumps_version(self):
        pages = sync.approved_pages(self.state, self.fetch)
        first, files = sync.public_bundle(pages, self.manifest)
        self.assertEqual(first, self.manifest)
        self.assertEqual(sync.public_bundle(pages, first), (first, files))
        pages[0]['markdown'] = 'New public text'
        changed, changed_files = sync.public_bundle(pages, first)
        self.assertEqual(changed['version'], 3)
        self.assertEqual(sync.public_bundle(pages, changed), (changed, changed_files))
        print('Verified: deterministic repeated exports; actual public changes increment bundle version once.')

    def test_stale_bundle_tampering_and_manifest_private_fields_block_release(self):
        files = {'intro.md': self.public['markdown'].encode()}
        sync.check(self.state, self.fetch, self.manifest, files)
        with self.assertRaises(ValueError):
            sync.check(self.state, self.fetch, self.manifest, {'intro.md': b'tampered'})
        self.manifest['privateSource'] = 'DO NOT PUBLISH'
        with self.assertRaises(ValueError):
            sync.check(self.state, self.fetch, self.manifest, files)
        print('Verified: changed bytes and extra private manifest metadata fail the release gate.')

    def test_exclusions_require_reason_and_are_never_fetched(self):
        self.state['pages'].append(dict(id='excluded', sourcePath='secret', excluded=True, exclusionReason='Not public'))
        sync.approved_pages(self.state, self.fetch)
        self.state['pages'][-1]['exclusionReason'] = ''
        with self.assertRaises(ValueError): list(sync.selected(self.state))
        print('Verified: recorded exclusions are not read or exported; empty exclusion reason refused.')

    def test_prepare_detects_change_preserves_review_edits_until_source_changes(self):
        self.live['version'] = 4
        root = self.root / 'bundle'
        root.mkdir()
        (root / 'intro.md').write_bytes(self.public['markdown'].encode('utf-8'))
        sync.write(root / 'manifest.json', self.manifest)
        sync.prepare(self.state, self.fetch, self.ledger, root)
        candidate = sync.candidate_file(self.ledger, self.entry)
        self.assertEqual(sync.read(candidate)['markdown'], 'PRIVATE SOURCE CONTENT')
        self.assertTrue(candidate.with_suffix('.diff').exists())
        sync.write(candidate, self.public)
        sync.prepare(self.state, self.fetch, self.ledger, root)
        self.assertEqual(sync.read(candidate), self.public)
        self.assertNotEqual(self.entry['approval']['sourceHash'], self.entry['preparedHash'])
        print('Verified: changed source prepares private diff, retains reviewer edits on repeated prepare, remains stale.')

    def test_repository_ledger_is_refused_and_board_references_require_sanitization(self):
        with self.assertRaises(ValueError): sync.private(sync.APP / 'private-release.json')
        for md in ['See #42', 'See ^123', '!file-secret', 'http://192.168.0.1/private']:
            with self.assertRaises(ValueError): sync.validate_public(dict(self.public, markdown=md))
        print('Verified: ledger cannot live in the repository; obvious private references fail publication validation.')

    def test_real_mcp_transport_and_packager_fail_closed_before_writing_stale_zip(self):
        import io
        import sys
        import zipfile
        from unittest.mock import patch
        adapter = self.root / 'fake_adapter.py'
        database = self.root / 'wiki.json'
        calls = self.root / 'calls.jsonl'
        adapter.write_text("""import sys,json
from pathlib import Path
for line in sys.stdin:
    request=json.loads(line)
    if 'id' not in request: continue
    if request['method']=='initialize':
        result={'protocolVersion':'2024-11-05','capabilities':{},'serverInfo':{'name':'test','version':'1'}}
    else:
        params=request['params']
        with open(sys.argv[2],'a',encoding='utf-8') as f: f.write(json.dumps(params)+'\\n')
        if params['name']!='read_wiki_page' or params['arguments']!={'path':'private/intro'}: raise RuntimeError('unexpected tool')
        result={'content':[{'type':'text','text':Path(sys.argv[1]).read_text(encoding='utf-8')}]}
    print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':result}),flush=True)
""", encoding='utf-8')
        config = self.root / 'mcp.json'
        sync.write(config, {'mcpServers': {'agentboard': {'command': sys.executable, 'args': [str(adapter), str(database), str(calls)]}}})
        sync.write(database, self.live)
        self.state.update(mcpConfig=str(config), mcpConfigHash=__import__('hashlib').sha256(config.read_bytes()).hexdigest())
        sync.write(self.ledger, self.state)
        content = io.BytesIO()
        with zipfile.ZipFile(content, 'w') as archive:
            archive.writestr('agent-board/wiki-bundle/manifest.json', json.dumps(self.manifest))
            archive.writestr('agent-board/wiki-bundle/intro.md', self.public['markdown'])
        pack = sync.module('package_test', Path(__file__).with_name('package-colleague.py'))
        with patch.object(pack.subprocess, 'check_output', side_effect=lambda args, **kw: 'abc123' if 'rev-parse' in args else content.getvalue()):
            pack.package(self.root, 'HEAD', self.root / 'fresh.zip', release_ledger=self.ledger)
            self.assertTrue((self.root / 'fresh.zip').exists())
            self.live['version'] += 1
            sync.write(database, self.live)
            with self.assertRaisesRegex(ValueError, 'stale'):
                pack.package(self.root, 'HEAD', self.root / 'stale.zip', release_ledger=self.ledger)
            self.assertFalse((self.root / 'stale.zip').exists())
            count = calls.read_bytes()
            pack.package(self.root, 'HEAD', self.root / 'offline.zip', offline_snapshot=True)
            self.assertEqual(calls.read_bytes(), count)
            with self.assertRaises(ValueError): pack.package(self.root, 'HEAD', self.root / 'implicit.zip')
        print('Verified: real stdio MCP reads only selected wiki pages; stale release emits no ZIP; explicit offline packaging needs no board.')

    def test_export_cli_records_private_provenance_and_public_result_passes_offline_validation(self):
        from contextlib import contextmanager
        root = self.root / 'bundle'
        root.mkdir()
        (root / 'intro.md').write_bytes(self.public['markdown'].encode())
        sync.write(root / 'manifest.json', self.manifest)
        sync.write(self.ledger, self.state)
        output = self.root / 'exported'
        @contextmanager
        def local_source(state): yield self.fetch
        with patch.object(sync, 'source', local_source), patch('sys.argv', ['wiki-sync.py', 'export', '--ledger', str(self.ledger), '--directory', str(root), '--output', str(output)]):
            sync.main()
        exported = sync.read(output / 'manifest.json')
        sync.bundle.validate(exported, output)
        self.assertEqual(exported, self.manifest)
        entry = sync.read(self.ledger)['pages'][0]
        self.assertEqual(entry['exportedSourceVersion'], 3)
        self.assertIn('lastExportedAt', entry)
        self.assertEqual(set(p.name for p in output.iterdir()), {'intro.md', 'manifest.json'})
        print('Verified: export CLI records provenance privately; resulting bundle validates offline with no source metadata.')

    def test_generic_setup_origin_and_sigil_grammar_are_not_private_references(self):
        sync.validate_public(dict(self.public, markdown='Use `!file-` with a returned ID. Open **http://127.0.0.1:8080**.'))
        for md in ['!file-secret', 'http://127.0.0.1:8080/private', 'http://127.0.0.1:8080?token=secret', 'http://localhost:8080/internal']:
            with self.assertRaises(ValueError): sync.validate_public(dict(self.public, markdown=md))
        print('Verified: generic setup origin/sigil grammar allowed; actual file IDs and local paths/queries remain refused.')


if __name__ == '__main__': unittest.main()
