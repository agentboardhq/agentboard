"""Serve a private live worker view. Never starts model turns or changes worker policy."""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import urllib.request
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'runtime'))
from board_listener import load_config, load_credential
from live_view import make_server
from reference_preview import PreviewReader


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',required=True)
    parser.add_argument('--port',type=int,default=8766)
    parser.add_argument('--start',action='store_true')
    parser.add_argument('--live-previews',action='store_true',help='Allow bounded current metadata reads using the primary worker credential on this server only.')
    parser.add_argument('--registry',help='Explicit local worker/history registry; no discovery or disk scanning.')
    args=parser.parse_args()
    if not 1024 <= args.port <= 65535: parser.error('port must be 1024..65535')
    cfg=load_config(args.config)
    root=Path(cfg['state_file']).parent
    key=root/'live-view.key'
    if not key.exists():
        with key.open('x',encoding='utf-8') as stream: stream.write(secrets.token_urlsafe(32))
        os.chmod(key,0o600)
    token=key.read_text(encoding='utf-8').strip()
    address=f'http://127.0.0.1:{args.port}'
    (root/'live-view-url.txt').write_text(address+'/#'+token,encoding='utf-8')
    if args.start:
        request=urllib.request.Request(address+'/api/state',headers={'Authorization':'Bearer '+token})
        try:
            with urllib.request.urlopen(request,timeout=1) as response:
                if (existing:=json.load(response))['agent']==cfg['agent_id']:
                    if existing.get('live_previews',False)!=args.live_previews:
                        parser.error('Viewer is already running with a different preview mode. Stop that viewer explicitly before restarting it.')
                    print(json.dumps({'already_running':True,'url_file':str(root/'live-view-url.txt')}))
                    return
        except Exception: pass
        with (root/'live-view.log').open('ab') as output:
            proc=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),'--config',str(Path(args.config).resolve()),'--port',str(args.port)] + (['--registry',str(Path(args.registry).resolve())] if args.registry else []) + (['--live-previews'] if args.live_previews else []),
                stdin=subprocess.DEVNULL,stdout=output,stderr=output,
                creationflags=(subprocess.CREATE_NO_WINDOW|subprocess.DETACHED_PROCESS) if os.name=='nt' else 0,
                start_new_session=os.name!='nt')
        print(json.dumps({'pid':proc.pid,'url_file':str(root/'live-view-url.txt')}))
        return
    reader=None
    if args.live_previews:
        load_credential(cfg)
        reader=PreviewReader(cfg)
    server=make_server(cfg,args.port,token,args.registry,preview_reader=reader)
    try: server.serve_forever(poll_interval=.5)
    finally: server.server_close()

if __name__=='__main__': main()
