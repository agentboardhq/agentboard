import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

spec = importlib.util.spec_from_file_location('publication_sync', Path(__file__).with_name('publication-sync.py'))
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class PublicationSyncTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.dest = self.root / 'docs'
        self.archive = self.root / 'publication.zip'

    def bundle(self, body='First', board='https://board.example', timestamp='one', omitted=False, extra=None):
        files = {'index.md': '# Index\n'}
        if not omitted:
            files['tasks/task-42.md'] = body
        manifest = {'schema': 1, 'board': board, 'exportedAt': timestamp, 'exporter':'agent:test',
                    'items': [{'kind':'task','id':42,'path':'tasks/task-42.md'}] if not omitted else []}
        files['manifest.json'] = json.dumps(manifest)
        files.update(extra or {})
        with zipfile.ZipFile(self.archive, 'w') as z:
            for name, text in files.items():
                z.writestr(name, text)
        return self.archive

    def test_preview_writes_nothing_and_repeated_export_preserves_provenance_and_mtimes(self):
        self.bundle()
        result = sync.reconcile(self.archive, self.dest)
        self.assertFalse(self.dest.exists())
        self.assertFalse(result['applied'])
        sync.reconcile(self.archive, self.dest, True)
        before = {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.dest.rglob('*') if p.is_file()}
        self.bundle(timestamp='two')
        result = sync.reconcile(self.archive, self.dest, True)
        self.assertEqual(set(result['files'].values()), {'unchanged'})
        self.assertEqual(before, {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in before})
        print('Verified: preview writes nothing and an unchanged re-export does not churn files or export provenance.')

    def test_source_updates_apply_but_human_edits_block_the_entire_batch(self):
        self.bundle(); sync.reconcile(self.archive, self.dest, True)
        self.bundle('Second'); sync.reconcile(self.archive, self.dest, True)
        task = self.dest / 'tasks/task-42.md'
        self.assertEqual(task.read_text(), 'Second')
        task.write_text('Human edit')
        self.bundle('Third', extra={'pages/new.md':'New content'})
        # Make the new page a valid selected item, so rejection really is the local conflict.
        with zipfile.ZipFile(self.archive) as z:
            files = {n:z.read(n) for n in z.namelist()}
        manifest = json.loads(files['manifest.json']); manifest['items'].append({'path':'pages/new.md'})
        files['manifest.json'] = json.dumps(manifest).encode()
        with zipfile.ZipFile(self.archive, 'w') as z:
            for name, data in files.items(): z.writestr(name, data)
        result = sync.reconcile(self.archive, self.dest, True)
        self.assertFalse(result['applied']); self.assertEqual(result['files']['tasks/task-42.md'], 'conflict')
        self.assertFalse((self.dest / 'pages/new.md').exists())
        self.assertEqual(task.read_text(), 'Human edit')
        print('Verified: source updates apply only to unchanged generated files; one human edit blocks every write.')

    def test_missing_selected_files_conflict_and_omitted_items_are_retained(self):
        self.bundle(); sync.reconcile(self.archive, self.dest, True)
        self.bundle(omitted=True)
        result = sync.reconcile(self.archive, self.dest, True)
        self.assertEqual(result['retained'], ['tasks/task-42.md'])
        self.assertTrue((self.dest / 'tasks/task-42.md').exists())
        (self.dest / 'tasks/task-42.md').unlink()
        self.bundle()
        self.assertEqual(sync.reconcile(self.archive, self.dest, True)['files']['tasks/task-42.md'], 'conflict')
        print('Verified: omitted items stay on disk and locally deleted selected items require conflict resolution.')

    def test_another_board_cannot_overwrite_the_same_item_ids(self):
        self.bundle(); sync.reconcile(self.archive, self.dest, True)
        self.bundle(board='https://other.example')
        with self.assertRaisesRegex(ValueError, 'source differs'):
            sync.reconcile(self.archive, self.dest, True)
        print('Verified: a collection is bound to its source board, preventing cross-board ID collisions.')

    def test_traversal_device_and_unlisted_archive_files_are_rejected_before_writes(self):
        for name in ['../escape.md','/absolute.md','tasks\\evil.md','pages/con.md','pages/file.md:stream','.git/config','pages/unlisted.md']:
            self.bundle(extra={name:'bad'})
            with self.assertRaises(ValueError, msg=name): sync.reconcile(self.archive, self.dest, True)
            self.assertFalse(self.dest.exists())
        print('Verified: traversal, device names, streams, repository metadata and unlisted files are refused.')

    def test_archive_links_and_duplicate_entries_are_refused(self):
        self.bundle()
        with zipfile.ZipFile(self.archive, 'a') as z:
            entry = zipfile.ZipInfo('pages/link.md'); entry.external_attr = 0o120777 << 16
            z.writestr(entry, '../elsewhere')
        with self.assertRaises(ValueError): sync.reconcile(self.archive, self.dest, True)
        self.bundle()
        with zipfile.ZipFile(self.archive, 'a') as z: z.writestr('index.md', 'duplicate')
        with self.assertRaises(ValueError): sync.reconcile(self.archive, self.dest, True)
        print('Verified: ZIP links and duplicate files never reach the destination.')

    def test_destination_links_are_refused(self):
        self.bundle()
        outside = self.root / 'outside'; outside.mkdir()
        try: self.dest.symlink_to(outside, target_is_directory=True)
        except OSError: self.skipTest('Host does not permit symlinks; run this case in Linux CI')
        with self.assertRaisesRegex(ValueError, 'Links/reparse'): sync.reconcile(self.archive, self.dest, True)
        self.assertEqual(list(outside.iterdir()), [])
        print('Verified: destination links cannot redirect publication writes outside the chosen folder.')

    def test_archive_limits_are_enforced_before_extraction(self):
        self.bundle(extra={'pages/large.md':'x' * (sync.MAX_FILE + 1)})
        with self.assertRaises(ValueError): sync.reconcile(self.archive, self.dest, True)
        self.assertFalse(self.dest.exists())
        print('Verified: oversized archive members are rejected before any destination is created.')


if __name__ == '__main__':
    unittest.main()
