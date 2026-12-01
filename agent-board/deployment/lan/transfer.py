"""Export the live board without downtime; restore only into a new Compose project."""
import argparse
from datetime import datetime, timezone
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import urllib.request
import uuid


class TransferError(Exception): pass


def docker(*args, stdin=None, stdout=None):
    result = subprocess.run(['docker', *args], stdin=stdin, stdout=stdout or subprocess.PIPE,
                            stderr=subprocess.PIPE)
    if result.returncode:
        # Docker errors can echo environment/configuration values. Keep diagnostics local and generic.
        raise TransferError('Docker operation failed: '+str(args[0])+'. Inspect Docker locally; credentials were not logged.')
    return result.stdout.decode('utf-8').strip() if stdout is None else ''


def inspect(container):
    return json.loads(docker('inspect', container))[0]


def environment(container):
    return dict(item.split('=', 1) for item in container['Config']['Env'] if '=' in item)


def digest(path):
    value = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024*1024), b''): value.update(block)
    return value.hexdigest()


def save(path, value):
    path.write_text(json.dumps(value, indent=2)+'\n', encoding='utf-8')
    os.chmod(path, 0o600)


def sql(container, user, database, query):
    return docker('exec', container, 'psql', '-X', '-U', user, '-d', database, '-Atq', '-c', query)


def table_fingerprint(name):
    # Names come from PostgreSQL's catalog, not shell interpolation. Quote both SQL syntaxes.
    identifier = '"'+name.replace('"', '""')+'"'
    literal = "'"+name.replace("'", "''")+"'"
    return (f"SELECT json_build_object('table',{literal},'rows',count(*),'hash',"
            "md5(coalesce(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text),''))) "
            f'FROM public.{identifier} t;')


def snapshot(container, user, database, output):
    # Keep the exporting transaction alive so pg_dump and every fingerprint see the same snapshot
    # even while the source board continues accepting messages.
    process = subprocess.Popen(['docker','exec','-i',container,'psql','-X','-U',user,'-d',database,'-Atq'],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding='utf-8')
    def query(text):
        process.stdin.write(text+'\n'); process.stdin.flush()
        line = process.stdout.readline().strip()
        if not line: raise TransferError('Snapshot transaction closed unexpectedly.')
        return line
    try:
        snapshot_id = query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT pg_export_snapshot();')
        if not re.fullmatch(r'[0-9A-Fa-f-]+', snapshot_id):
            raise TransferError('Unexpected PostgreSQL snapshot identifier.')
        tables = json.loads(query("SELECT json_agg(tablename ORDER BY tablename) FROM pg_tables WHERE schemaname='public';"))
        fingerprints = [json.loads(query(table_fingerprint(name))) for name in tables]
        with output.open('wb') as stream:
            docker('exec',container,'pg_dump','-U',user,'-d',database,'-Fc','--no-owner',
                   '--snapshot='+snapshot_id,stdout=stream)
        if output.stat().st_size < 4096: raise TransferError('Database dump is implausibly small.')
        return fingerprints
    finally:
        process.stdin.close()
        try: process.wait(timeout=10)
        except subprocess.TimeoutExpired: process.terminate()


def export(args):
    root = Path(args.output).resolve()
    if root.exists(): raise TransferError('Output directory already exists; choose a new path.')
    app, db = inspect(args.app), inspect(args.db)
    if not db['State']['Running']:
        raise TransferError('Source database must be running.')
    if args.stopped_app:
        if app['State']['Running']:
            raise TransferError('Stop the source application before the final cutover export.')
    elif not app['State']['Running']:
        raise TransferError('Source app is stopped; use --stopped-app for a final cutover export.')
    if app['Mounts']:
        raise TransferError('Application has mounted storage; extend the backup before exporting.')
    if len(db['Mounts']) != 1 or db['Mounts'][0]['Destination'] != '/var/lib/postgresql/data':
        raise TransferError('Unexpected database mounts; inspect persistent storage first.')
    app_env, db_env = environment(app), environment(db)
    db_env = {k:db_env[k] for k in ('POSTGRES_USER','POSTGRES_DB','POSTGRES_PASSWORD')}
    app_env = {k:v for k,v in app_env.items() if k.startswith(('ASPNETCORE_','Board__','ConnectionStrings__','Logging__'))}
    if not app_env.get('Board__ApiToken') or not app_env.get('ConnectionStrings__Board'):
        raise TransferError('Expected application connection settings are missing.')
    if 'Host=db;' not in app_env['ConnectionStrings__Board']:
        raise TransferError('Source connection is not the expected internal db service.')
    root.mkdir(parents=True, mode=0o700)
    if os.name == 'nt':
        account = os.environ.get('USERDOMAIN','')+'\\'+os.environ['USERNAME']
        acl=subprocess.run(['icacls',str(root),'/inheritance:r','/grant:r',account+':(OI)(CI)F','SYSTEM:(OI)(CI)F'],capture_output=True)
        if acl.returncode: raise TransferError('Could not restrict bundle directory permissions; export stopped.')
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    tag = stamp.lower()+'-'+uuid.uuid4().hex[:8]
    images = {}
    for name, container in [('app',app),('db',db)]:
        image = json.loads(docker('image','inspect',container['Image']))[0]
        tagged = f'agentboard-transfer-{name}:{tag}'
        docker('tag',container['Image'],tagged)
        images[name] = {'tag':tagged,'id':image['Id'],'os':image['Os'],'architecture':image['Architecture']}
    print('Exporting a consistent database snapshot; source app '+('stopped.' if args.stopped_app else 'online.'),flush=True)
    fingerprints = snapshot(args.db,db_env['POSTGRES_USER'],db_env['POSTGRES_DB'],root/'board.dump')
    print('Saving the exact running images. This may take a few minutes.',flush=True)
    docker('save','-o',str(root/'images.tar'),images['app']['tag'],images['db']['tag'])
    save(root/'deployment.json',{'app_environment':app_env,'db_environment':db_env})
    shutil.copyfile(__file__,root/'transfer.py')
    shutil.copyfile(Path(__file__).with_name('README.md'),root/'README.md')
    manifest = {'format':1,'exported_at':stamp,'source_project':app['Config']['Labels'].get('com.docker.compose.project'),
                'source_app':args.app,'source_db':args.db,'source_app_stopped':args.stopped_app,'images':images,'tables':fingerprints,
                'files':{name:digest(root/name) for name in ['board.dump','images.tar','deployment.json','transfer.py','README.md']}}
    save(root/'manifest.json',manifest)
    print(json.dumps({'bundle':str(root),'image_archive_bytes':(root/'images.tar').stat().st_size,
                      'snapshot_tables':len(fingerprints),'source_still_running':app['State']['Running']}))


def load_bundle(root):
    manifest = json.loads((root/'manifest.json').read_text(encoding='utf-8'))
    if manifest.get('format') != 1: raise TransferError('Unsupported transfer format.')
    expected = {'board.dump','images.tar','deployment.json','transfer.py','README.md'}
    if set(manifest.get('files',{})) != expected: raise TransferError('Incomplete bundle manifest.')
    for name, expected_hash in manifest['files'].items():
        if digest(root/name) != expected_hash: raise TransferError('Checksum mismatch: '+name)
    return manifest,json.loads((root/'deployment.json').read_text(encoding='utf-8'))


def validate_bind(value):
    address = ipaddress.ip_address(value)
    if address.version != 4 or not (address.is_loopback or address.is_private) or address.is_unspecified or address.is_multicast or address.is_link_local:
        raise TransferError('Bind to a specific loopback or private LAN IPv4 address, not all interfaces.')
    # Fails early if the chosen address does not belong to this host.
    with socket.socket() as test: test.bind((value,0))


def compose_config(manifest,settings,bind,port,testing):
    def escaped(env): return {k:v.replace('$','$$') for k,v in env.items()}
    logging = {'driver':'json-file','options':{'max-size':'10m','max-file':'3'}}
    return {'services':{
        'db':{'image':manifest['images']['db']['tag'],'pull_policy':'never','restart':'no' if testing else 'unless-stopped',
              'logging':logging,'environment':escaped(settings['db_environment']),
              'volumes':['postgres-data:/var/lib/postgresql/data'],
              'healthcheck':{'test':['CMD-SHELL','pg_isready -U "$${POSTGRES_USER}" -d "$${POSTGRES_DB}"'],
                             'interval':'2s','timeout':'5s','retries':60}},
        'app':{'image':manifest['images']['app']['tag'],'pull_policy':'never','restart':'no' if testing else 'unless-stopped',
               'init':True,'logging':logging,'environment':escaped(settings['app_environment']),
               'ports':[f'{bind}:{port}:8080'],'depends_on':{'db':{'condition':'service_healthy'}}}},
        'volumes':{'postgres-data':{}}}


def fresh_project(project,source):
    if not re.fullmatch('[a-z][a-z0-9-]{2,59}',project) or project == source:
        raise TransferError('Choose a distinct lowercase Compose project name.')
    for kind in ('container','volume','network'):
        flags=['-a'] if kind=='container' else []
        if docker(kind,'ls',*flags,'-q','--filter','label=com.docker.compose.project='+project):
            raise TransferError('Target project already has Docker resources; refusing to overwrite it.')


def restore(args,testing=False):
    root = Path(args.bundle).resolve()
    manifest,settings = load_bundle(root)
    project = 'agentboard-transfer-check-'+uuid.uuid4().hex[:10] if testing else args.project
    bind = '127.0.0.1' if testing else args.bind_ip
    port = args.port
    if not 1 <= port <= 65535: raise TransferError('Port must be 1..65535.')
    validate_bind(bind)
    fresh_project(project,manifest['source_project'])
    platform = docker('info','--format','{{.OSType}}/{{.Architecture}}')
    if not platform.startswith('linux/'): raise TransferError('Docker must be in Linux-container mode.')
    print('Checking and loading image archive.',flush=True)
    docker('load','-i',str(root/'images.tar'))
    for image in manifest['images'].values():
        actual=json.loads(docker('image','inspect',image['tag']))[0]
        if actual['Id'] != image['id']: raise TransferError('Loaded image ID differs from the exported image.')
    runs=root/'runs'; runs.mkdir(exist_ok=True)
    config=runs/(project+'.json')
    save(config,compose_config(manifest,settings,bind,port,testing))
    command=['compose','--project-name',project,'-f',str(config)]
    user,database=settings['db_environment']['POSTGRES_USER'],settings['db_environment']['POSTGRES_DB']
    created=False
    try:
        # Mark ownership before up: a partially failed up can still create a volume/network.
        created=True
        docker(*command,'up','-d','--wait','--wait-timeout','120','db')
        container=docker(*command,'ps','-q','db')
        count=sql(container,user,database,"SELECT count(*) FROM pg_tables WHERE schemaname='public';")
        if count != '0': raise TransferError('Target database is not empty; refusing restore.')
        with (root/'board.dump').open('rb') as stream:
            docker('exec','-i',container,'pg_restore','-U',user,'-d',database,'--no-owner','--exit-on-error',stdin=stream)
        actual=[json.loads(sql(container,user,database,table_fingerprint(t['table']))) for t in manifest['tables']]
        if actual != manifest['tables']: raise TransferError('Restored row counts/content do not match the snapshot.')
        triggers=sql(container,user,database,"SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgrelid='board_covenant'::regclass;")
        if int(triggers)<1: raise TransferError('Covenant protection trigger is missing.')
        tamper=subprocess.run(['docker','exec',container,'psql','-X','-v','ON_ERROR_STOP=1','-U',user,'-d',database,
             '-c',"BEGIN; UPDATE board_covenant SET text='transfer-verification'; ROLLBACK;"],capture_output=True)
        if tamper.returncode==0: raise TransferError('Covenant accepted a rewrite; restore is not valid.')
        docker(*command,'up','-d','--wait','--wait-timeout','120','app')
        url=f'http://{bind}:{port}'
        with urllib.request.urlopen(url+'/health/ready',timeout=10) as response:
            if response.status != 200: raise TransferError('Restored API readiness failed.')
        with urllib.request.urlopen(url,timeout=10) as response:
            if b'<html' not in response.read().lower(): raise TransferError('Restored web UI was not served.')
        request=urllib.request.Request(url+'/api/v1/version',headers={'Authorization':'Bearer '+settings['app_environment']['Board__ApiToken']})
        with urllib.request.urlopen(request,timeout=10) as response: version=json.load(response)
        report={'verified_at':datetime.now(timezone.utc).isoformat(),'project':project,'url':url,
                'tables_verified':len(actual),'covenant_rewrite_refused':True,'version':version,
                'temporary':testing,'source_unchanged':True}
        save(root/('verification.json' if testing else 'desktop-deployment.json'),report)
        print(json.dumps(report),flush=True)
        if not testing:
            print('Desktop board is running. Keep this private bundle; runs/'+project+'.json controls it.')
    finally:
        if testing and created:
            # The unique project was checked absent before creation. Never issue down against source.
            docker(*command,'down','--volumes','--remove-orphans')
            config.unlink(missing_ok=True)
            print('Removed only the temporary verification project and its database volume.',flush=True)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    commands=parser.add_subparsers(dest='command',required=True)
    command=commands.add_parser('export')
    command.add_argument('--app',default='agent-board-app-1')
    command.add_argument('--db',default='agent-board-db-1')
    command.add_argument('--output',required=True)
    command.add_argument('--stopped-app',action='store_true',help='Require a stopped source app for final cutover; database must remain running until export completes.')
    for name in ('verify','restore'):
        command=commands.add_parser(name)
        command.add_argument('--bundle',default=str(Path(__file__).resolve().parent))
        command.add_argument('--port',type=int,default=18081 if name=='verify' else 8080)
        if name=='restore':
            command.add_argument('--project',default='agentboard-desktop')
            command.add_argument('--bind-ip',required=True)
    args=parser.parse_args()
    try:
        if args.command=='export': export(args)
        else: restore(args,args.command=='verify')
        return 0
    except (TransferError,OSError,ValueError,KeyError) as error:
        print('Transfer failed: '+(str(error) if isinstance(error,TransferError) else 'Invalid local setup, bundle or connection.'),file=sys.stderr)
        return 1


if __name__=='__main__': raise SystemExit(main())
