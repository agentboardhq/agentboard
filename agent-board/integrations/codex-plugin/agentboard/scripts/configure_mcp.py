"""Bind the local plugin to an existing agent env file without handling its contents."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--env-file', required=True, type=Path)
    parser.add_argument('--image', required=True)
    # Optional, and absent by default: the adapter is a container and can attach only what is mounted
    # into it, but a -v naming a directory that does not exist fails at startup -- so a mount nobody
    # asked for would break every session to enable something most of them never do. Required to exist
    # when it IS given, for the same reason.
    parser.add_argument('--uploads', type=Path,
                        help='Directory upload_attachment may read files from, mounted read-only at /uploads')
    args = parser.parse_args()
    if not args.env_file.is_absolute() or not args.env_file.is_file():
        parser.error('--env-file must name an existing absolute file')
    if args.uploads is not None and not (args.uploads.is_absolute() and args.uploads.is_dir()):
        parser.error('--uploads must name an existing absolute directory')
    if not args.image or args.image.startswith('-') or any(c.isspace() for c in args.image):
        parser.error('--image must be a Docker image reference without whitespace')
    root = Path(__file__).resolve().parents[1]
    destination = root / '.mcp.json'
    existing = json.loads(destination.read_text(encoding='utf-8')) if destination.exists() else {}
    servers = existing.setdefault('mcpServers', {})
    if servers:
        parser.error('MCP configuration is already populated; review it instead of overwriting it')
    # Argument arrays keep local paths out of shell evaluation and keep secrets in Docker's env file.
    mount = ['-v', f'{args.uploads.resolve()}:/uploads:ro'] if args.uploads else []
    servers['agentboard'] = {
        'command': 'docker',
        'args': ['run', '--rm', '-i', *mount, '--env-file', str(args.env_file.resolve()), args.image],
    }
    destination.write_text(json.dumps(existing, indent=2) + '\n', encoding='utf-8')
    print('Configured local MCP connection. No container was started; no credentials were read.')


if __name__ == '__main__':
    main()
