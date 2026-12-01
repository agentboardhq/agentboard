"""Release-maintainer wiki selection, live MCP freshness checks and explicit publication approvals."""
import argparse
import contextlib
from datetime import datetime, timezone
import difflib
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import tempfile
import time
from urllib.parse import urlsplit

APP = Path(__file__).resolve().parents[1]
PUBLIC_KEYS = {'id', 'path', 'title', 'tags', 'markdown'}


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


bundle = module('wiki_bundle_release', APP / 'scripts/wiki-bundle.py')


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()


def now():
    return datetime.now(timezone.utc).isoformat()


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def write(path, value):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, indent=2, ensure_ascii=False) + '\n', encoding='utf-8', newline='\n')
    temporary.replace(path)


def private(path):
    path = Path(path).resolve()
    if any((parent / '.git').exists() for parent in (path, *path.parents)) or path.is_relative_to(APP.parent):
        raise ValueError('Keep release state and MCP configuration outside repository checkouts.')
    return path


@contextlib.contextmanager
def source(state):
    config_path = private(state['mcpConfig'])
    config_bytes = config_path.read_bytes()
    if hashlib.sha256(config_bytes).hexdigest() != state['mcpConfigHash']:
        raise ValueError('MCP configuration changed; review the source binding before creating new approvals.')
    config = json.loads(config_bytes)['mcpServers']['agentboard']
    if config.get('env'):
        raise ValueError('Use the plugin command with its private env-file argument; inline environment configuration is unsupported.')
    # Reuse the plugin transport: bounded lines, deadline, no stderr/credential logging, stdin cleanup.
    transport = module('wiki_sync_transport', APP / 'integrations/codex-plugin/agentboard/hooks/inbox.py')
    connection = transport.Mcp(config)
    try:
        connection.request('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'wiki-release-sync', 'version': '1'}})
        connection.send({'method': 'notifications/initialized'})
        def fetch(path):
            connection.deadline = time.monotonic() + 20
            return connection.call('read_wiki_page', {'path': path})
        yield fetch
    finally:
        connection.close()


def snapshot(page, path):
    if page.get('path') != path or page.get('movedTo') or page.get('deletedAt') or not isinstance(page.get('version'), int) or not isinstance(page.get('markdown'), str):
        raise ValueError('Selected wiki source is missing, moved, deleted or invalid: ' + path)
    return {k: page.get(k) for k in ('path', 'version', 'updatedAt', 'title', 'markdown', 'tags', 'project')}


def selected(state):
    pages = state['pages']
    if not pages or len(pages) > 200 or len({p['id'] for p in pages}) != len(pages):
        raise ValueError('Invalid explicit selection.')
    for entry in pages:
        if not bundle.ID.fullmatch(entry['id']) or not bundle.PATH.fullmatch(entry['sourcePath']):
            raise ValueError('Invalid selected page identity.')
        if entry.get('excluded'):
            if not entry.get('exclusionReason', '').strip():
                raise ValueError('Exclusion needs a recorded reason.')
        else:
            yield entry


def candidate_file(ledger, entry):
    return Path(ledger).parent / (Path(ledger).name + '.review') / (entry['id'] + '.json')


def prepare(state, fetch, ledger, root):
    manifest = read(root / 'manifest.json')
    bundle.validate(manifest, root)
    old = {p['id']: p for p in manifest['pages']}
    for entry in selected(state):
        live = snapshot(fetch(entry['sourcePath']), entry['sourcePath'])
        fingerprint = digest(live)
        entry['observed'] = {'version': live['version'], 'modifiedAt': live['updatedAt'], 'hash': fingerprint, 'checkedAt': now()}
        candidate = candidate_file(ledger, entry)
        candidate.parent.mkdir(parents=True, exist_ok=True)
        if entry.get('preparedHash') != fingerprint or not candidate.exists():
            # Candidates are PRIVATE until a maintainer reviews/sanitizes them and approves this exact hash.
            public = {'id': entry['id'], 'path': entry['publicPath'], 'title': live['title'], 'tags': live['tags'] or [], 'markdown': live['markdown']}
            write(candidate, public)
            entry['preparedHash'] = fingerprint
            previous = (root / old[entry['id']]['file']).read_text(encoding='utf-8') if entry['id'] in old else ''
            candidate.with_suffix('.diff').write_text(''.join(difflib.unified_diff(previous.splitlines(True), public['markdown'].splitlines(True), fromfile='bundled', tofile='private-candidate')), encoding='utf-8')
        print(entry['id'] + ': ' + ('approved' if entry.get('approval', {}).get('sourceHash') == fingerprint else 'REVIEW REQUIRED'))


def validate_public(page):
    if set(page) != PUBLIC_KEYS:
        raise ValueError('Candidate must contain only the public page fields.')
    if re.search(r'(?<!\w)[#^]\d+|!file-[a-z0-9]', page['markdown'], re.I):
        raise ValueError('Remove private board references from the public candidate.')
    for match in re.finditer(r'https?://[^\s<>\"`*()]+', page['markdown'], re.I):
        url = urlsplit(match.group())
        # The generic fresh-install origin identifies no publisher. Keep this narrow: a local
        # path/query or a LAN address still needs removal, not an inherited example exemption.
        if url.scheme == 'http' and url.netloc == '127.0.0.1:8080' and url.path in ('', '/') and not url.query and not url.fragment:
            continue
        if url.hostname and (url.hostname == 'localhost' or url.hostname == '127.0.0.1' or url.hostname.startswith('192.168.')):
            raise ValueError('Remove private board references from the public candidate.')
    # Share the startup bundle contract instead of silently accepting a different export format.
    with tempfile.TemporaryDirectory(prefix='ab-public-wiki-') as tmp:
        root = Path(tmp)
        (root / 'page.md').write_text(page['markdown'], encoding='utf-8', newline='\n')
        manifest = {'schemaVersion': 1, 'bundleId': 'review', 'version': 1, 'pages': [dict(id=page['id'], path=page['path'], title=page['title'], tags=page['tags'], file='page.md')]}
        bundle.validate(manifest, root, True)


def review_hash(entry, page):
    return digest({'sourceHash': entry['preparedHash'], 'public': page})


def approve(state, fetch, ledger, page_id, expected):
    entry = next(e for e in selected(state) if e['id'] == page_id)
    page = read(candidate_file(ledger, entry))
    validate_public(page)
    if page['id'] != entry['id'] or page['path'] != entry['publicPath']:
        raise ValueError('Candidate identity differs from the explicit selection.')
    reviewed = review_hash(entry, page)
    if expected != reviewed:
        raise ValueError('Approval hash differs from the reviewed source/content pair.')
    live = snapshot(fetch(entry['sourcePath']), entry['sourcePath'])
    if digest(live) != entry['preparedHash']:
        raise ValueError('Source changed during review; prepare and review again.')
    entry['approval'] = {'sourceHash': digest(live), 'sourceVersion': live['version'], 'sourceModifiedAt': live['updatedAt'], 'publicHash': digest(page), 'approvedAt': now(), 'public': page}


def approved_pages(state, fetch):
    result = []
    for entry in selected(state):
        live = snapshot(fetch(entry['sourcePath']), entry['sourcePath'])
        approval = entry.get('approval', {})
        page = approval.get('public')
        if approval.get('sourceHash') != digest(live) or not page or approval.get('publicHash') != digest(page):
            raise ValueError('Unapproved/stale selected page: ' + entry['id'])
        validate_public(page)
        if page['id'] != entry['id'] or page['path'] != entry['publicPath']:
            raise ValueError('Approval no longer matches the explicit selection.')
        result.append(page)
    if not result:
        raise ValueError('No approved public pages remain.')
    return result


def public_bundle(pages, current):
    rows, files = [], {}
    old = {p['id']: p for p in current['pages']}
    for page in pages:
        filename = old.get(page['id'], {}).get('file', page['id'] + '.md')
        data = page['markdown'].encode('utf-8')
        files[filename] = data
        rows.append(dict(id=page['id'], path=page['path'], title=page['title'], tags=page['tags'], file=filename, sha256=hashlib.sha256(data).hexdigest()))
    # Compare normalized public fields; private observations/timestamps never affect public bytes.
    normalized = [{k: p[k] for k in rows[0]} for p in current['pages']]
    changed = rows != normalized
    return dict(schemaVersion=1, bundleId=current['bundleId'], version=current['version'] + int(changed), pages=rows), files


def check(state, fetch, manifest, files):
    wanted, content = public_bundle(approved_pages(state, fetch), manifest)
    if wanted != manifest or content != files:
        raise ValueError('Committed bundle differs from the freshly verified approvals; export and commit first.')
    with tempfile.TemporaryDirectory(prefix='ab-wiki-check-') as tmp:
        root = Path(tmp)
        for name, data in files.items():
            relative = Path(name)
            if relative.is_absolute() or '..' in relative.parts or '\\' in name or relative.suffix != '.md':
                raise ValueError('Invalid public Markdown path')
            (root / relative).parent.mkdir(parents=True, exist_ok=True)
            (root / relative).write_bytes(data)
        bundle.validate(manifest, root)
    return wanted


def check_archive(ledger, archive):
    ledger = private(ledger)
    state = read(ledger)
    prefix = 'agent-board/wiki-bundle/'
    manifest = json.loads(archive.read(prefix + 'manifest.json'))
    names = [n for n in archive.namelist() if n.startswith(prefix) and not n.endswith('/')]
    expected = {prefix + 'manifest.json', *(prefix + p['file'] for p in manifest['pages'])}
    if set(names) != expected:
        raise ValueError('Unlisted content in the committed public bundle.')
    files = {p['file']: archive.read(prefix + p['file']) for p in manifest['pages']}
    with source(state) as fetch:
        check(state, fetch, manifest, files)


def apply_selection(state, selection):
    paths = selection.get('paths')
    if selection.get('schemaVersion') != 1 or not isinstance(paths, list) or not paths or len(paths) > 200 or len(set(paths)) != len(paths):
        raise ValueError('Selection must contain 1-200 unique wiki paths.')
    if any(not isinstance(p, str) or not bundle.PATH.fullmatch(p) for p in paths):
        raise ValueError('Invalid wiki selection path.')
    known = {p['sourcePath']: p for p in state['pages']}
    for entry in state['pages']:
        if entry['sourcePath'] not in paths:
            entry.update(excluded=True, exclusionReason='Deselected in board export selection', excludedAt=now())
    for path in paths:
        if path not in known:
            state['pages'].append(dict(id='wiki-'+hashlib.sha256(path.encode()).hexdigest()[:24], sourcePath=path, publicPath=path))
        else:
            entry = known[path]
            if entry.pop('excluded', False):
                entry.pop('approval', None)
            entry.pop('exclusionReason', None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['selection', 'init', 'prepare', 'review-hash', 'approve', 'exclude', 'export', 'check'])
    parser.add_argument('--ledger', required=True, type=Path)
    parser.add_argument('--directory', type=Path, default=APP / 'wiki-bundle')
    parser.add_argument('--mcp-config', type=Path)
    parser.add_argument('--source-label', help='Private source-board identity, never exported')
    parser.add_argument('--page', action='append', default=[], help='Explicit existing bundle page ID; repeat for selection')
    parser.add_argument('--selection', type=Path, help='Admin-downloaded starter wiki selection JSON')
    parser.add_argument('--reviewed-sha')
    parser.add_argument('--reason')
    parser.add_argument('--output', type=Path, help='New public bundle directory; never overwrite an existing bundle')
    args = parser.parse_args()
    ledger = private(args.ledger)
    if args.action == 'init':
        if ledger.exists() or not args.page or not args.source_label or not args.mcp_config:
            parser.error('init needs new private ledger, --source-label, --mcp-config and explicit --page IDs')
        config = private(args.mcp_config)
        manifest = read(args.directory / 'manifest.json')
        bundle.validate(manifest, args.directory)
        selected_ids = set(args.page)
        pages = [dict(id=p['id'], publicPath=p['path'], sourcePath=p['path']) for p in manifest['pages'] if p['id'] in selected_ids]
        if {p['id'] for p in pages} != selected_ids:
            parser.error('Unknown selected bundle page ID')
        state = dict(schemaVersion=1, sourceLabel=args.source_label, mcpConfig=str(config), mcpConfigHash=hashlib.sha256(config.read_bytes()).hexdigest(), pages=pages)
        ledger.parent.mkdir(parents=True, exist_ok=True)
        write(ledger, state)
        return
    state = read(ledger)
    if args.action == 'selection':
        if not args.selection: parser.error('selection needs --selection JSON')
        apply_selection(state, read(args.selection))
    elif args.action == 'exclude':
        if len(args.page) != 1 or not args.reason or not args.reason.strip():
            parser.error('exclude needs one --page and a non-empty --reason')
        entry = next(e for e in state['pages'] if e['id'] == args.page[0])
        entry.update(excluded=True, exclusionReason=args.reason, excludedAt=now())
    elif args.action == 'review-hash':
        for entry in selected(state):
            if not args.page or entry['id'] in args.page:
                print(entry['id'] + ' ' + review_hash(entry, read(candidate_file(ledger, entry))))
        return
    else:
        with source(state) as fetch:
            if args.action == 'prepare':
                prepare(state, fetch, ledger, args.directory)
            elif args.action == 'approve':
                if len(args.page) != 1 or not args.reviewed_sha:
                    parser.error('approve needs one --page and --reviewed-sha after review')
                approve(state, fetch, ledger, args.page[0], args.reviewed_sha)
            else:
                manifest = read(args.directory / 'manifest.json')
                bundle.validate(manifest, args.directory)
                if args.action == 'check':
                    check(state, fetch, manifest, {p['file']: (args.directory / p['file']).read_bytes() for p in manifest['pages']})
                    print('Verified: selected live sources, approvals and public bundle agree.')
                else:
                    if not args.output or args.output.exists():
                        parser.error('export needs a new --output directory')
                    exported, files = public_bundle(approved_pages(state, fetch), manifest)
                    # Validate everything before creating public output. Only explicitly approved public fields cross.
                    with tempfile.TemporaryDirectory(prefix='ab-wiki-export-') as tmp:
                        staging = Path(tmp)
                        for name, data in files.items():
                            (staging / name).parent.mkdir(parents=True, exist_ok=True)
                            (staging / name).write_bytes(data)
                        bundle.validate(exported, staging)
                        args.output.mkdir(parents=True)
                        for name, data in files.items():
                            (args.output / name).parent.mkdir(parents=True, exist_ok=True)
                            (args.output / name).write_bytes(data)
                        write(args.output / 'manifest.json', exported)
                    for entry in selected(state):
                        entry.update(lastExportedAt=now(), exportedSourceHash=entry['approval']['sourceHash'], exportedSourceVersion=entry['approval']['sourceVersion'], exportedBundleVersion=exported['version'])
                    print('Exported approved public bundle version ' + str(exported['version']))
    write(ledger, state)


if __name__ == '__main__':
    main()
