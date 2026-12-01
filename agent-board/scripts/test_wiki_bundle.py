"""Offline exporter contract tests: python scripts/test_wiki_bundle.py. No board or credentials."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name('wiki-bundle.py')


class WikiBundleExportTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='agentboard-wiki-export-')
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def invoke(self, *args, ok=True):
        result = subprocess.run([sys.executable, str(SCRIPT), *map(str, args)],
                                capture_output=True, text=True, timeout=15)
        if ok:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('Verified:', result.stdout)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
            self.assertNotIn('Verified:', result.stdout)
        return result

    def snapshot(self, name='guide', body='# Guide\n\nPortable content.\n', **extra):
        page = dict(path='setup/' + name, title='Local setup', markdown=body, tags=['setup'])
        page.update(extra)
        path = self.root / (name + '.json')
        path.write_text(json.dumps(page), encoding='utf-8')
        return path

    def export(self, name='bundle', snapshot=None):
        target = self.root / name
        self.invoke('export', '--directory', target, '--version', '3', '--page', snapshot or self.snapshot())
        return target

    def manifest(self, directory, change):
        path = directory / 'manifest.json'
        value = json.loads(path.read_text(encoding='utf-8'))
        change(value)
        path.write_text(json.dumps(value), encoding='utf-8')

    def test_export_is_deterministic_and_preserves_explicit_selection(self):
        selected = self.snapshot(body='# Setup\n\nNon-ASCII: café 🚀\n')
        self.snapshot('private', body='Do not export this unselected page.')
        one, two = self.export('one', selected), self.export('two', selected)
        files = lambda d: {p.name: p.read_bytes() for p in d.iterdir()}
        self.assertEqual(files(one), files(two))
        manifest = json.loads((one / 'manifest.json').read_text(encoding='utf-8'))
        self.assertEqual(len(manifest['pages']), 1)
        entry = manifest['pages'][0]
        self.assertEqual(entry['path'], 'setup/guide')
        self.assertEqual(entry['project'], 'board')
        self.assertEqual(entry['sha256'], hashlib.sha256((one / entry['file']).read_bytes()).hexdigest())
        self.invoke('check', '--directory', one)
        print('Verified: explicit selected exports are byte-identical and exclude unselected snapshots.')

    def test_malformed_metadata_cannot_report_a_verified_bundle(self):
        changes = [
            lambda m: m.pop('pages'),
            lambda m: m.update(pages={}),
            lambda m: m['pages'][0].update(title=''),
            lambda m: m['pages'][0].update(title=' '),
            lambda m: m['pages'][0].update(title='a' * 161),
            lambda m: m['pages'][0].update(tags=['BAD TAG']),
            lambda m: m['pages'][0].update(tags=None),
            lambda m: m['pages'][0].update(tags=['tag'] * 25),
            lambda m: m['pages'][0].update(project='Bad Project'),
            lambda m: m['pages'][0].update(id='../escape'),
            lambda m: m['pages'][0].update(path='../escape'),
            lambda m: m['pages'].append(dict(m['pages'][0])),
        ]
        for index, change in enumerate(changes):
            with self.subTest(index=index):
                directory = self.export('bad-' + str(index))
                self.manifest(directory, change)
                self.invoke('check', '--directory', directory, ok=False)
        print('Verified: malformed titles, tags, projects, paths, identities and page lists fail validation.')

    def test_local_references_and_lifecycle_pages_are_refused_before_output(self):
        cases = [dict(markdown='See #42'), dict(markdown='See ^99'), dict(markdown='!file-private'),
                 dict(markdown='http://127.0.0.1/private'), dict(markdown='https://192.168.1.2/private'),
                 dict(markdown='http://localhost/private'), dict(deletedAt='2026-01-01'),
                 dict(movedTo='setup/new')]
        for index, extra in enumerate(cases):
            with self.subTest(index=index):
                snapshot = self.snapshot(**extra)
                output = self.root / ('refused-' + str(index))
                self.invoke('export', '--directory', output, '--version', '1', '--page', snapshot, ok=False)
                self.assertFalse(output.exists())
        print('Verified: private board references, deleted pages and redirects are not exported.')

    def test_hash_corruption_is_detected_and_refresh_is_explicit(self):
        directory = self.export()
        page = directory / 'setup-guide.md'
        page.write_text('Changed by reviewer\n', encoding='utf-8')
        self.invoke('check', '--directory', directory, ok=False)
        self.invoke('refresh', '--directory', directory)
        self.invoke('check', '--directory', directory)
        manifest = json.loads((directory / 'manifest.json').read_text(encoding='utf-8'))
        self.assertEqual(manifest['pages'][0]['sha256'], hashlib.sha256(page.read_bytes()).hexdigest())
        print('Verified: corruption fails checks until an explicit refresh records reviewed bytes.')

    def test_path_traversal_is_refused(self):
        directory = self.export()
        (self.root / 'outside.md').write_text('outside', encoding='utf-8')
        self.manifest(directory, lambda m: m['pages'][0].update(file='../outside.md'))
        self.invoke('check', '--directory', directory, ok=False)
        print('Verified: Markdown outside the bundle cannot be selected by traversal.')

    def test_existing_destination_is_not_overwritten(self):
        directory = self.export()
        before = {p.name: p.read_bytes() for p in directory.iterdir()}
        self.invoke('export', '--directory', directory, '--version', '4', '--page', self.snapshot(body='replacement'), ok=False)
        self.assertEqual(before, {p.name: p.read_bytes() for p in directory.iterdir()})
        print('Verified: export refuses an existing directory and leaves its contents unchanged.')

    def test_runtime_utf16_markdown_limit_is_enforced(self):
        # Python counts one code point per emoji; .NET's validated wiki contract counts two UTF-16
        # units. Offline approval must not produce a bundle that can never start the server.
        directory = self.root / 'too-large'
        source = self.snapshot(body='🚀' * 100001)
        self.invoke('export', '--directory', directory, '--version', '1', '--page', source, ok=False)
        print('Verified: astral Unicode cannot bypass the runtime Markdown length limit.')


if __name__ == '__main__':
    unittest.main(verbosity=2)
