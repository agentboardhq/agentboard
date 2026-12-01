"""Run one low-limit fixture inside test-network.py's owned Compose project."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

APP = Path(__file__).resolve().parents[1]
CASES = {
    'writes': ({'Board__RateLimit__WritesPerMinute': '5'},
               {'BOARD_WRITE_LIMIT_PER_MINUTE': '5'}, 'ratelimit.test.mjs'),
    'admission': ({'Board__RateLimit__AdmissionPerSourcePerMinute': '3'},
                  {}, 'admission.test.mjs'),
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--case', choices=CASES, required=True)
    args = parser.parse_args()
    project = os.environ.get('COMPOSE_PROJECT_NAME', '')
    network = os.environ.get('AGENTBOARD_TEST_NETWORK', '')
    if not re.fullmatch(r'abtest-[a-f0-9]{32}', project) or network != project + '-network':
        parser.error('Run through scripts/test-network.py --subnet <unused-private-/24> --command first.')
    # The network wrapper owns teardown. Keep limits out of the ordinary suite: its setup traffic
    # would consume this tiny allowance before the security guarantee could be exercised.
    app_env, test_env, test_file = CASES[args.case]
    override = {'services': {'app': {'environment': app_env}, 'tests': {'environment': test_env}}}
    with tempfile.NamedTemporaryFile(mode='w', suffix='.json', encoding='utf-8', delete=False) as stream:
        json.dump(override, stream)
        override_path = Path(stream.name)
    try:
        return subprocess.call([
            'docker', 'compose', '-p', project, '-f', str(APP / 'compose.test.yaml'),
            '-f', str(override_path), 'run', '--build', '--rm', 'tests',
            'node', '--test', '--test-reporter=spec', test_file,
        ], cwd=APP)
    finally:
        override_path.unlink()


if __name__ == '__main__':
    raise SystemExit(main())
