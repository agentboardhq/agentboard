"""Check a disposable test subnet against host routes and Docker, then optionally run the suite."""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import uuid

APP = Path(__file__).resolve().parents[1]
PRIVATE = [ipaddress.ip_network(x) for x in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')]


def run(*args):
    return subprocess.check_output(args, text=True, encoding='utf-8').strip()


def validate(subnet, routes, allocations):
    candidate = ipaddress.ip_network(subnet, strict=True)
    if candidate.version != 4 or candidate.prefixlen != 24 or not any(candidate.subnet_of(n) for n in PRIVATE):
        raise ValueError('Choose an explicit RFC1918 IPv4 /24 subnet.')
    for source, prefixes in [('host route', routes), ('Docker network', allocations)]:
        for prefix in prefixes:
            n = ipaddress.ip_network(prefix, strict=False)
            # Default routing is not an allocation. More-specific VPN routes, including /1, ARE.
            if n.version == 4 and n.prefixlen and candidate.overlaps(n):
                raise ValueError(f'{candidate} overlaps {source} {n}; choose another subnet.')
    return str(candidate)


def inventory():
    # DOCKER_HOST can silently override the context. Checking local routes for a remote daemon proves nothing.
    endpoint = (None if os.environ.get('DOCKER_CONTEXT') else os.environ.get('DOCKER_HOST'))
    endpoint = endpoint or json.loads(run('docker', 'context', 'inspect'))[0]['Endpoints']['docker']['Host']
    if not endpoint.startswith(('npipe://', 'unix://')):
        raise ValueError('Remote Docker daemon: run this preflight on its host instead.')
    if platform.system() == 'Windows':
        raw = run('powershell.exe', '-NoProfile', '-Command',
                  '@(Get-NetRoute -AddressFamily IPv4 -ErrorAction Stop | Where-Object State -ne Invalid | Select-Object -ExpandProperty DestinationPrefix) | ConvertTo-Json -Compress')
        routes = json.loads(raw)
        if not isinstance(routes, list):
            routes = [routes]
    elif platform.system() == 'Linux':
        rows = json.loads(run('ip', '-j', '-4', 'route', 'show', 'table', 'all'))
        routes = [r['dst'] for r in rows if r.get('dst') not in (None, 'default')]
        if 'microsoft' in platform.release().lower():
            raise ValueError('WSL routes omit Windows LAN/VPN routes. Run with Windows Python instead.')
    else:
        raise ValueError('Host route discovery supports Windows and native Linux; no unchecked fallback.')
    ids = run('docker', 'network', 'ls', '-q').split()
    networks = json.loads(run('docker', 'network', 'inspect', *ids)) if ids else []
    allocations = [c['Subnet'] for n in networks for c in (n.get('IPAM', {}).get('Config') or []) if c.get('Subnet')]
    return routes, allocations


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--subnet', required=True)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--run', action='store_true', help='Run the isolated compose suite, then remove only its fixtures')
    action.add_argument('--command', nargs=argparse.REMAINDER, help='Run a custom test command with the owned network/project environment')
    action.add_argument('--probe', action='store_true', help='Reserve and release the network without starting containers')
    args = parser.parse_args()
    # Docker's guest filesystem can report ample capacity while its host VHDX cannot grow.
    # Refuse new test batches before creating fixtures on an already constrained host.
    if (args.run or args.command is not None) and shutil.disk_usage(APP).free < 10 * 1024 ** 3:
        raise ValueError('Less than 10 GiB free on the checkout volume. Clean owned test artifacts before starting another batch.')
    subnet = validate(args.subnet, *inventory())
    print('Verified: no current host-route or Docker overlap for ' + subnet, flush=True)
    if args.command == []:
        parser.error('--command needs an executable and optional arguments')
    if not (args.run or args.probe or args.command):
        return 0
    # Names are generated, never inherited from COMPOSE_PROJECT_NAME. Docker rejects an overlapping
    # allocation atomically if another agent claims the chosen subnet after our inventory snapshot.
    project = 'abtest-' + uuid.uuid4().hex
    network = project + '-network'
    network_id = run('docker', 'network', 'create', '--internal', '--subnet', subnet,
                     '--label', 'agentboard.disposable-test=' + project, network)
    print('Reserved ' + network + '; project ' + project, flush=True)
    env = dict(os.environ, AGENTBOARD_TEST_NETWORK=network, COMPOSE_PROJECT_NAME=project)
    compose = ['docker', 'compose', '-p', project, '-f', str(APP / 'compose.test.yaml')]
    try:
        if args.probe:
            return 0
        if args.command:
            return subprocess.call(args.command, cwd=APP, env=env)
        # Successful one-shot migrations must not trigger abort-on-container-exit
        # before the API tests run. Wait for services, then propagate the suite's exit.
        started = subprocess.call([*compose, 'up', '-d', '--build', '--wait', 'app', 'app-fresh'], cwd=APP, env=env)
        if started:
            subprocess.run([*compose, 'logs', '--no-color', '--tail', '80'], cwd=APP, env=env)
            return started
        return subprocess.call([*compose, 'run', '--build', '--rm', '--no-deps', 'tests'], cwd=APP, env=env)
    finally:
        # Each run gets unique image tags too. Leaving them behind retains every historical
        # build; local removes Compose-generated images, preserving explicitly tagged bases.
        # Only this newly generated project and the ID returned by network creation are eligible.
        if args.run or args.command:
            subprocess.run([*compose, 'down', '-v', '--rmi', 'local'], cwd=APP, env=env, check=True)
        subprocess.run(['docker', 'network', 'rm', network_id], check=True)


if __name__ == '__main__':
    raise SystemExit(main())
