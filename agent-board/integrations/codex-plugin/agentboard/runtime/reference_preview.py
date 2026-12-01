"""Explicit opt-in, fixed-route board metadata reads for the local viewer; never fetch attachment bytes."""
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from board_listener import Board
from safe_detail import text

SHAPES = {'task': r'[1-9][0-9]{0,14}', 'message': r'[1-9][0-9]{0,14}',
          'agent': r'[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}',
          'team': r'[a-z0-9][a-z0-9-]{0,63}', 'channel': r'[a-z0-9][a-z0-9-]{0,63}',
          'page': r'[a-z0-9][a-z0-9-]*(?:/[a-z0-9][a-z0-9-]*)*', 'file': r'file-[a-f0-9]{12}'}
SIGILS = dict(task='#', message='^', agent='@', team='&', channel='~', page='/', file='!')

def valid(kind, target):
    return isinstance(kind,str) and isinstance(target,str) and len(target)<=240 and kind in SHAPES and re.fullmatch(SHAPES[kind],target) is not None

class PreviewError(Exception):
    def __init__(self,status): self.status=status

class PreviewReader:
    def __init__(self,cfg):
        self.board=Board(cfg)
        self.gate=threading.BoundedSemaphore(2)

    def get(self,path):
        # Reuse TLS trust and redirect refusal, but not the listener's long polling budget.
        request=urllib.request.Request(self.board.cfg['board_url']+'/api/v1'+path,
            headers={'Authorization':'Bearer '+self.board.token,'Accept':'application/json'})
        try:
            with self.board.opener.open(request,timeout=5) as response:
                raw=b''; deadline=time.monotonic()+5
                while len(raw)<=262144:
                    if time.monotonic()>deadline: raise PreviewError(503)
                    chunk=response.read1(min(16384,262145-len(raw)))
                    if not chunk: break
                    raw+=chunk
                if len(raw)>262144: raise PreviewError(503)
                return json.loads(raw)
        except urllib.error.HTTPError as error:
            raise PreviewError(error.code if error.code in (401,403,404) else 503) from None
        except (urllib.error.URLError,OSError,ValueError): raise PreviewError(503) from None

    def read(self,kind,target):
        if not valid(kind,target): raise PreviewError(400)
        if not self.gate.acquire(blocking=False): raise PreviewError(429)
        try:
            # Identity is checked per preview; no cache may let a revoked token keep reading.
            if self.get('/whoami').get('agentId') != self.board.cfg['agent_id']: raise PreviewError(403)
            encoded=urllib.parse.quote(target,safe='')
            paths={'task':'/tasks/'+encoded,'message':'/messages/'+encoded,'page':'/wiki/page?path='+encoded,
                   'team':'/teams/'+encoded,'file':'/attachments/'+encoded,'agent':'/roster','channel':'/channels'}
            value=self.get(paths[kind])
            if kind=='agent': value=next((v for v in value.get('agents',[]) if v.get('id')==target),None)
            if kind=='channel': value=next((v for v in value if v.get('name')==target),None)
            if not isinstance(value,dict) or value.get('withdrawnAt') or value.get('deletedAt'): raise PreviewError(404)
            title=value.get('title') or value.get('name') or value.get('filename') or target
            if kind=='task': detail=str(value.get('state',''))+' Â· Assignee: '+str(value.get('assignee') or 'unassigned')+'\n'+str(value.get('body') or '')
            elif kind=='message':
                title='^'+target+' Â· '+str(value.get('sender',''))
                detail=value.get('rendered') or value.get('body') or ''
            elif kind=='page': detail=value.get('markdown','')
            elif kind=='file': detail=str(value.get('mediaType',''))+' Â· '+str(value.get('byteSize',''))+' bytes Â· metadata only'
            else: detail=value.get('description','')
            # A board response must never echo the credential into the browser, even without a key label.
            clean=lambda value,limit: text(str(value).replace(self.board.token,'[redacted]'),limit)
            return dict(title=clean(title,300),detail=clean(detail,4000),observed=time.time(),exists=True)
        except (AttributeError,TypeError,KeyError): raise PreviewError(503) from None
        finally: self.gate.release()
