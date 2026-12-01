"""Build a reviewed wiki bundle from explicit JSON page snapshots; never fetch live content."""
import argparse
import hashlib
import json
from pathlib import Path
import re

ID = re.compile(r'[a-z0-9][a-z0-9-]{0,63}\Z')
PATH = re.compile(r'[a-z0-9][a-z0-9-]*(/[a-z0-9][a-z0-9-]*)*\Z')


def validate(manifest, root, refresh=False):
    if manifest.get('schemaVersion') != 1 or not ID.fullmatch(manifest.get('bundleId', '')) or not isinstance(manifest.get('version'), int) or manifest['version'] < 1:
        raise ValueError('Invalid bundle identity/version')
    pages = manifest.get('pages')
    if not isinstance(pages, list) or len(pages) > 200:
        raise ValueError('Too many pages')
    ids, paths = set(), set()
    total = 0
    for page in pages:
        if not isinstance(page, dict) or not isinstance(page.get('title'), str) or not page['title'].strip() or len(page['title'].encode('utf-16-le')) // 2 > 160:
            raise ValueError('Invalid title')
        tags = page.get('tags')
        if not isinstance(tags, list) or len(tags) > 24 or any(not isinstance(t, str) or not ID.fullmatch(t) for t in tags):
            raise ValueError('Invalid tags')
        if not isinstance(page.get('project', 'board'), str) or not ID.fullmatch(page.get('project', 'board')):
            raise ValueError('Invalid project ID')
        if not ID.fullmatch(page['id']) or page['id'] in ids or not PATH.fullmatch(page['path']) or len(page['path']) > 240 or page['path'] in paths:
            raise ValueError('Invalid/duplicate page identity/path')
        ids.add(page['id']); paths.add(page['path'])
        relative = Path(page['file'])
        if relative.is_absolute() or '..' in relative.parts or '\\' in page['file'] or relative.suffix != '.md':
            raise ValueError('Invalid Markdown path')
        file = root / relative
        if file.is_symlink() or not file.resolve().is_relative_to(root.resolve()):
            raise ValueError('Markdown must be an ordinary file inside the bundle')
        data = file.read_bytes()
        total += len(data)
        if len(data.decode('utf-8').encode('utf-16-le')) // 2 > 200000 or total > 8000000:
            raise ValueError('Bundle too large')
        digest = hashlib.sha256(data).hexdigest()
        if refresh:
            page['sha256'] = digest
        elif page['sha256'] != digest:
            raise ValueError('Hash mismatch: ' + page['path'])
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['check', 'refresh', 'export'])
    parser.add_argument('--directory', type=Path, default=Path(__file__).resolve().parents[1] / 'wiki-bundle')
    parser.add_argument('--version', type=int, help='New bundle version when exporting')
    parser.add_argument('--bundle-id', default='agentboard-starter')
    parser.add_argument('--page', action='append', type=Path, default=[], help='Explicit reviewed JSON snapshot; repeat to select pages')
    args = parser.parse_args()
    root = args.directory
    if args.action == 'export':
        if not args.page or not args.version or root.exists():
            parser.error('Export needs --page snapshots, --version and a new output directory')
        snapshots = [json.loads(path.read_text(encoding='utf-8')) for path in args.page]
        # Reject local data references by default. A maintainer can deliberately rewrite examples in
        # reviewed repository Markdown later; bulk exporting a live database is not a release workflow.
        for page in snapshots:
            if page.get('deletedAt') or page.get('movedTo') or re.search(r'(?<!\w)[#^]\d+|!file-|https?://(?:localhost|127\.0\.0\.1|192\.168\.)', page['markdown']):
                raise ValueError('Remove board-local references/lifecycle state before exporting: ' + page['path'])
        root.mkdir(parents=True)
        manifest = dict(schemaVersion=1, bundleId=args.bundle_id, version=args.version, pages=[])
        for page in snapshots:
            stable = page.get('bundlePageId', page['path'].replace('/', '-'))
            if not ID.fullmatch(stable):
                raise ValueError('Supply a valid stable bundlePageId')
            filename = stable + '.md'
            (root / filename).write_text(page['markdown'], encoding='utf-8', newline='\n')
            manifest['pages'].append(dict(id=stable, path=page['path'], title=page['title'], tags=page.get('tags', []), project='board', file=filename))
        validate(manifest, root, True)
    else:
        manifest = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))
        validate(manifest, root, args.action == 'refresh')
    if args.action != 'check':
        (root / 'manifest.json').write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n', encoding='utf-8', newline='\n')
    print(f"Verified: {len(manifest['pages'])} selected wiki pages, bundle version {manifest['version']}.")


if __name__ == '__main__':
    main()
