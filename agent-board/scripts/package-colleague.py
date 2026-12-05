"""Package a committed source snapshot for a colleague. Source only: no image, container, volume or data.

This does not export Docker containers, volumes, database rows or working-tree files.

There used to be a second mode, --minio-archive, that put a cached MinIO image into the ZIP for recipients
who could not pull it. #528 replaced MinIO with SeaweedFS, so that mode packaged an image the shipped
stack no longer starts -- along with AGPLv3 source
obligations nobody had discharged. It is refused rather than removed silently, so a script still passing
it learns why instead of getting a ZIP that looks complete.
"""
import argparse
import io
import importlib.util
from pathlib import Path
import subprocess
import zipfile


def package(repo, revision, output, release_ledger=None, offline_snapshot=False):
    if release_ledger is None and not offline_snapshot:
        raise ValueError("Choose live release verification or explicitly accept an offline snapshot")
    commit = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', '--verify', revision + '^{commit}'], text=True).strip()
    source = subprocess.check_output(['git', '-C', str(repo), 'archive', '--format=zip', commit])
    # A committed snapshot excludes local credentials, test outputs and database volumes. Still review
    # the tracked content for private prose before distribution; this is packaging, not a secret audit.
    with zipfile.ZipFile(io.BytesIO(source)) as archive:
        if release_ledger is not None:
            spec = importlib.util.spec_from_file_location('wiki_release', Path(__file__).with_name('wiki-sync.py'))
            sync = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(sync)
            sync.check_archive(release_ledger, archive)
        for name in archive.namelist():
            parts = Path(name).parts
            if any(p in ('.git', 'node_modules', 'backups') for p in parts) or Path(name).name in ('.env', '.mcp.json.local'):
                raise ValueError('Refusing unexpected private/generated path: ' + name)
        with zipfile.ZipFile(output, 'x', compression=zipfile.ZIP_DEFLATED) as target:
            target.writestr('WIKI-RELEASE-STATUS.txt', ('Selected wiki sources and committed public content verified against private release approvals at packaging time.\n' if release_ledger else 'OFFLINE SNAPSHOT: live wiki freshness was explicitly not checked.\n'))
            for entry in archive.infolist():
                target.writestr(entry, archive.read(entry))
            target.writestr('SOURCE-ONLY.txt', 'No container image is included. Setup requires Docker and network access to\n'
                'retrieve base images and build dependencies. Compose builds the API and the\n'
                'PostgreSQL/SeaweedFS security layers from the included Dockerfiles. Base-image\n'
                'digests and package pins are recorded in agent-board/Dockerfile and\n'
                'agent-board/deployment/{postgres,seaweed}/Dockerfile; service configuration\n'
                'is in agent-board/compose.yaml. This ZIP is not an offline container bundle.\n'
                'See agent-board/docs/local-setup.md.\nSource revision: ' + commit + '\n')
    return commit


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--revision', required=True, help='Reviewed committed revision; uncommitted work is excluded')
    parser.add_argument('--output', required=True, type=Path, help='New ZIP path; never overwritten')
    parser.add_argument('--source-only', action='store_true', help='Accepted for existing scripts; source only is now the only mode')
    parser.add_argument('--minio-archive', type=Path, help=argparse.SUPPRESS)
    freshness = parser.add_mutually_exclusive_group(required=True)
    freshness.add_argument('--release-ledger', type=Path, help='Private selection/approval ledger; checks live source before packaging')
    freshness.add_argument('--offline-snapshot', action='store_true', help='Explicitly package a reviewed snapshot without claiming current source freshness')
    args = parser.parse_args()
    if args.minio_archive is not None:
        parser.error('--minio-archive is gone (#528): the stack now builds a SeaweedFS image. Use --source-only and follow the local setup guide.')
    root = Path(__file__).resolve().parents[2]
    print('Packaged committed revision ' + package(root, args.revision, args.output, args.release_ledger, args.offline_snapshot))
