"""Read the running rehearsal's kernel settings; never create or change Docker resources."""
import argparse
import json
import subprocess


DB_CAPS = {'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'}
BLOB_CAPS = {'CHOWN', 'DAC_OVERRIDE', 'SETGID', 'SETUID'}


def docker(*args):
    result = subprocess.run(['docker', *args], capture_output=True, text=True, timeout=30)
    if result.returncode:
        # Docker diagnostics can contain configuration; the caller can inspect locally.
        raise RuntimeError('Docker inspection failed: ' + args[0])
    return result.stdout.strip()


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def caps(values):
    return {value.removeprefix('CAP_') for value in values or []}


def verify(container, service):
    config = json.loads(docker('inspect', container))[0]
    host = config['HostConfig']
    require(config['State']['Running'], service + ': container must be running')
    require(not host['Privileged'], service + ': privileged mode is forbidden')
    require(host['NetworkMode'] != 'host' and host['PidMode'] != 'host',
            service + ': host namespaces are forbidden')
    require(any(option in ('no-new-privileges', 'no-new-privileges:true')
                for option in host.get('SecurityOpt') or []), service + ': missing no-new-privileges')
    require('ALL' in caps(host.get('CapDrop')), service + ': default capabilities were not dropped')
    expected = DB_CAPS if service in ('db', 'db-fresh') else BLOB_CAPS if service == 'blobs' else set()
    require(caps(host.get('CapAdd')) == expected, service + ': unexpected initialization capabilities')
    require(host['Memory'] > 0 and host['PidsLimit'] > 0, service + ': resource limits are unbounded')
    require(not config['State'].get('OOMKilled'), service + ': container was OOM-killed')
    require(not any(mount['Type'] == 'bind' for mount in config['Mounts']),
            service + ': rehearsal service unexpectedly mounts host files')

    status = dict(line.split(':', 1) for line in docker('exec', container, 'cat', '/proc/1/status').splitlines()
                  if ':' in line)
    require(status['NoNewPrivs'].strip() == '1', service + ': kernel did not enforce no-new-privileges')
    require(int(status['CapEff'].strip(), 16) == 0, service + ': running service retains effective capabilities')
    if service in ('app', 'app-fresh', 'db', 'db-fresh', 'blobs', 'mcp'):
        require(all(int(uid) != 0 for uid in status['Uid'].split()), service + ': service still runs as root')

    # Inspect the kernel limits too: a Compose field alone does not establish that the daemon applied it.
    memory = docker('exec', container, 'sh', '-c',
                    'if [ -f /sys/fs/cgroup/memory.max ]; then cat /sys/fs/cgroup/memory.max; '
                    'else cat /sys/fs/cgroup/memory/memory.limit_in_bytes; fi')
    pids = docker('exec', container, 'sh', '-c',
                  'if [ -f /sys/fs/cgroup/pids.max ]; then cat /sys/fs/cgroup/pids.max; '
                  'else cat /sys/fs/cgroup/pids/pids.max; fi')
    require(memory.isdecimal() and int(memory) == host['Memory'], service + ': kernel memory limit differs')
    require(pids.isdecimal() and int(pids) == host['PidsLimit'], service + ': kernel PID limit differs')
    bindings = host.get('PortBindings') or {}
    if service in ('db', 'db-fresh', 'blobs', 'mcp'):
        require(not any(bindings.values()), service + ': private service publishes a host port')
    else:
        require(all(binding['HostIp'] in ('127.0.0.1', '::1')
                    for entries in bindings.values() for binding in entries or []),
                service + ': alpha rehearsal publishes beyond loopback')
    print(f'Verified: {service} has kernel-enforced no-new-privileges, zero running capabilities, '
          f'{host["Memory"]} memory bytes and {host["PidsLimit"]} PIDs; private ports remain private.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', required=True, help='Exact disposable Compose project to inspect')
    parser.add_argument('--fresh', action='store_true', help='Also require db-fresh and app-fresh')
    parser.add_argument('--mcp-container', help='Optional separately started hardened MCP container')
    args = parser.parse_args()
    ids = docker('ps', '-q', '--filter', 'label=com.docker.compose.project=' + args.project).splitlines()
    containers = {}
    for container in ids:
        config = json.loads(docker('inspect', container))[0]
        service = config['Config']['Labels'].get('com.docker.compose.service')
        require(service not in containers, 'Ambiguous service replicas in the rehearsal')
        containers[service] = container
    required = ['db', 'blobs', 'app'] + (['db-fresh', 'app-fresh'] if args.fresh else [])
    require(all(service in containers for service in required), 'Required rehearsal services are missing')
    for service in required:
        verify(containers[service], service)
    if args.mcp_container:
        verify(args.mcp_container, 'mcp')


if __name__ == '__main__':
    main()
