"""Reconcile an explicitly reviewed publication archive. No network or Git writes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from urllib.parse import urlsplit
import zipfile

STATE = '.agentboard-publication.json'
MAX_FILE = 4 * 1024 * 1024
MAX_TOTAL = 32 * 1024 * 1024


def digest(data):
    return hashlib.sha256(data).hexdigest()


def valid_path(name):
    if name in ('index.md', 'manifest.json'):
        return
    if not re.fullmatch(r'(tasks/task-[1-9][0-9]*|messages/message-[1-9][0-9]*|pages/[a-z0-9-]+(?:/[a-z0-9-]+)*)\.md', name):
        raise ValueError('Unexpected publication path: ' + name)
    for part in name.split('/'):
        if part.split('.')[0].upper() in {'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(10)), *(f'LPT{i}' for i in range(10))}:
            raise ValueError('Reserved filesystem name: ' + name)


def safe_path(path):
    # Resolve only after inspecting each component; resolving first would hide an existing junction.
    for p in [path, *path.parents]:
        try:
            info = p.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
            raise ValueError('Links/reparse points are not supported: ' + str(p))
    if path.exists() and not path.is_file():
        raise ValueError('Expected a regular file: ' + str(path))


def read_archive(archive):
    files = {}
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        if len(entries) > 202 or sum(e.file_size for e in entries) > MAX_TOTAL:
            raise ValueError('Publication exceeds bounded archive limits')
        for entry in entries:
            valid_path(entry.filename)
            mode = entry.external_attr >> 16
            if entry.filename in files or entry.is_dir() or entry.flag_bits & 1 or stat.S_IFMT(mode) not in (0, stat.S_IFREG) or entry.file_size > MAX_FILE:
                raise ValueError('Duplicate, non-file, encrypted or oversized archive entry')
            data = z.read(entry)
            data.decode('utf-8')
            files[entry.filename] = data
    manifest = json.loads(files.get('manifest.json', b'null'))
    if not isinstance(manifest, dict) or manifest.get('schema') != 1 or not isinstance(manifest.get('items'), list):
        raise ValueError('Expected schema 1 publication manifest')
    board = manifest.get('board')
    if not isinstance(board, str):
        raise ValueError('Missing board origin')
    origin = urlsplit(board)
    if origin.scheme not in ('http', 'https') or not origin.hostname or origin.username or origin.password or origin.query or origin.fragment or origin.path not in ('', '/'):
        raise ValueError('Expected an HTTP(S) origin without credentials or path')
    paths = [item.get('path') for item in manifest['items'] if isinstance(item, dict)]
    if len(paths) != len(manifest['items']) or len(set(paths)) != len(paths) or set(paths) != set(files) - {'index.md', 'manifest.json'} or 'index.md' not in files:
        raise ValueError('Manifest does not match the archive files')
    return files, manifest


def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    safe_path(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        f.write(data)
    try:
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def reconcile(archive, destination, apply=False):
    files, manifest = read_archive(archive)
    root = Path(os.path.abspath(destination))
    state_path = root / STATE
    safe_path(state_path)
    old = json.loads(state_path.read_text(encoding='utf-8')) if state_path.exists() else {'schema': 1, 'board': manifest['board'], 'files': {}}
    if old.get('schema') != 1 or old.get('board') != manifest['board'] or not isinstance(old.get('files'), dict):
        raise ValueError('Ledger schema/source differs; use a separate destination for each board')
    for name, value in old['files'].items():
        valid_path(name)
        if not isinstance(value, str) or not re.fullmatch('[0-9a-f]{64}', value):
            raise ValueError('Invalid ledger digest')
    # Ignore only exporter/time churn, retaining the provenance of the last material snapshot.
    manifest_path = root / 'manifest.json'
    safe_path(manifest_path)
    if manifest_path.exists() and digest(manifest_path.read_bytes()) == old['files'].get('manifest.json'):
        existing = json.loads(manifest_path.read_text(encoding='utf-8'))
        material = lambda m: {k: v for k, v in m.items() if k not in ('exportedAt', 'exporter')}
        if material(existing) == material(manifest):
            files['manifest.json'] = manifest_path.read_bytes()
    actions, baseline = {}, {}
    for name, data in sorted(files.items()):
        path = root / name
        safe_path(path)
        current = path.read_bytes() if path.exists() else None
        baseline[name] = current
        if current == data:
            actions[name] = 'unchanged'
        elif current is None and name not in old['files']:
            actions[name] = 'create'
        elif current is not None and digest(current) == old['files'].get(name):
            actions[name] = 'update'
        else:
            actions[name] = 'conflict'
    retained = sorted(set(old['files']) - set(files))
    result = {'applied': False, 'files': actions, 'retained': retained}
    if not apply or 'conflict' in actions.values():
        return result
    # Refuse observed changes since planning; use a dedicated folder with no concurrent editors.
    # Each replace is atomic, but the collection is not a transaction. An interrupted run fails closed on retry.
    for name, before in baseline.items():
        path = root / name
        safe_path(path)
        if (path.read_bytes() if path.exists() else None) != before:
            raise ValueError('Destination changed during review: ' + name)
    for name, action in actions.items():
        if action in ('create', 'update'):
            atomic_write(root / name, files[name])
    ledger = {'schema': 1, 'board': manifest['board'], 'files': {**old['files'], **{name: digest(data) for name, data in files.items()}}}
    state = (json.dumps(ledger, indent=2, sort_keys=True) + '\n').encode('utf-8')
    if not state_path.exists() or state_path.read_bytes() != state:
        atomic_write(state_path, state)
    result['applied'] = True
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path)
    parser.add_argument('destination', type=Path)
    parser.add_argument('--apply', action='store_true', help='Write the reviewed snapshot; conflicts block every write')
    args = parser.parse_args()
    try:
        result = reconcile(args.archive, args.destination, args.apply)
        print(json.dumps(result, indent=2))
        return 2 if 'conflict' in result['files'].values() else 0
    except (ValueError, OSError, zipfile.BadZipFile, KeyError, TypeError) as error:
        print(json.dumps({'error': str(error)}))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
