"""Bounded, read-only Codex account quota probe. No conversation or model turn is created."""
from datetime import datetime, timezone
import json
import hashlib
import hmac
import math
import os
from pathlib import Path
import queue
import re
import subprocess
import threading
import time

from process_lifetime import ProcessLifetime

ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}')
ENV = {'SYSTEMROOT','WINDIR','COMSPEC','PATH','PATHEXT','TEMP','TMP',
       'USERPROFILE','HOME','LOCALAPPDATA','APPDATA','PROGRAMFILES','PROGRAMDATA'}


def snapshot(status='unavailable', windows=None):
    return dict(schemaVersion=1,status=status,observedAt=datetime.now(timezone.utc).isoformat().replace('+00:00','Z'),windows=windows or [])


def mask_email(value):
    """Keep a recognizable prefix and domain while hiding part of the local name."""
    if not isinstance(value, str) or len(value) > 254 or value.count('@') != 1:
        return None
    local, domain = value.split('@')
    labels = domain.split('.')
    if not local or len(labels) < 2 or len(labels) > 10 or any(
            not re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', x) for x in labels):
        return None
    letters = ''.join(c for c in local if c.isascii() and c.isalnum())
    prefix = letters[:min(2, max(0, len(letters)-1))]
    return prefix + '***@' + domain.lower()


def sanitize(value):
    """Only quota windows are extracted here; raw identity, plan, credit and error text never cross."""
    if type(value) is not dict:return snapshot()
    buckets=value.get('rateLimitsByLimitId')
    if type(buckets) is dict:
        entries=list(buckets.items())[:32]
    else:
        single=value.get('rateLimits')
        entries=[(single.get('limitId') or 'codex',single)] if type(single) is dict else []
    windows=[];seen=set()
    for key,bucket in entries:
        if type(key) is not str or not ID.fullmatch(key) or type(bucket) is not dict:continue
        for slot in ('primary','secondary'):
            row=bucket.get(slot)
            if type(row) is not dict:continue
            duration=row.get('windowDurationMins');used=row.get('usedPercent')
            if (type(duration) is not int or not 1<=duration<=525600 or
                    type(used) not in (int,float) or not 0<=used<=100 or not math.isfinite(used) or
                    (key,duration) in seen):continue
            reset=None;raw=row.get('resetsAt')
            if type(raw) is int and raw>=0:
                try:reset=datetime.fromtimestamp(raw,timezone.utc).isoformat().replace('+00:00','Z')
                except (ValueError,OverflowError,OSError):pass
            windows.append(dict(limitId=key,windowDurationMins=duration,usedPercent=used,resetsAt=reset))
            seen.add((key,duration))
            if len(windows)==8:return snapshot('available',windows)
    return snapshot('available' if windows else 'unavailable',windows)


class ProbeError(Exception):
    def __init__(self,status='unavailable'):self.status=status


def collect(cfg, *, timeout=12, lifetime_factory=ProcessLifetime, comparison_key=None):
    """Use only the explicit dedicated home. Stderr/raw protocol never reaches a result or log."""
    life=None;reader=None;stop=threading.Event();incoming=queue.Queue(maxsize=16)
    try:
        if not 0<timeout<=30:raise ProbeError()
        runner=cfg['runner'];home=Path(runner['codex_home']).resolve(strict=True)
        workspace=Path(runner['workspace']).resolve(strict=True)
        if (not home.is_dir() or home==Path.home()/'.codex' or home.is_relative_to(workspace) or
                workspace.is_relative_to(home)):raise ProbeError()
        command=runner['command']
        # Rebuild a known read-only stdio invocation; never reuse arbitrary runner arguments or transports.
        if (type(command) is not list or len(command)<2 or command[1]!='app-server' or
                not Path(command[0]).is_file()):return snapshot('unsupported')
        environment={k:v for k,v in os.environ.items() if k.upper() in ENV}
        environment['CODEX_HOME']=str(home)
        deadline=time.monotonic()+timeout
        life=lifetime_factory([command[0],'app-server','--stdio','-c','features.apps=false','-c','features.plugins=false','-c','cli_auth_credentials_store="file"'],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,
            encoding='utf-8',cwd=str(home),env=environment,bufsize=1)
        process=life.process
        def read():
            try:
                total=0
                while not stop.is_set():
                    line=process.stdout.readline(262145)
                    total+=len(line)
                    if not line or len(line)>262144 or total>1048576:break
                    value=json.loads(line)
                    if type(value) is not dict:break
                    incoming.put_nowait(value)
            except (ValueError,OSError,queue.Full):pass
            finally:
                try:incoming.put_nowait(None)
                except queue.Full:pass
        reader=threading.Thread(target=read,daemon=True);reader.start()
        def send(value):
            process.stdin.write(json.dumps(value)+'\n');process.stdin.flush()
        latest=None;sequence=0
        def request(method,params):
            nonlocal latest,sequence
            sequence+=1;send(dict(id=sequence,method=method,params=params))
            while True:
                remaining=deadline-time.monotonic()
                if remaining<=0:raise ProbeError()
                try:message=incoming.get(timeout=remaining)
                except queue.Empty:raise ProbeError() from None
                if message is None:raise ProbeError()
                if 'method' in message and 'id' in message:
                    # No login refresh, approval or other server-initiated action is authorized.
                    send(dict(id=message['id'],error=dict(code=-32000,message='Read-only quota probe.')))
                    raise ProbeError()
                if message.get('method')=='account/rateLimits/updated':latest=sanitize(message.get('params'))
                if message.get('id')==sequence and 'method' not in message:
                    if 'error' in message:
                        error=message['error']
                        raise ProbeError('unsupported' if type(error) is dict and error.get('code')==-32601 else 'unavailable')
                    return message.get('result')
        request('initialize',{'clientInfo':{'name':'agentboard-worker-usage','version':'1.0.0'}})
        send({'method':'initialized'})
        account=request('account/read',{'refreshToken':False})
        if type(account) is not dict or 'account' not in account:raise ProbeError()
        if account['account'] is None:return snapshot('signed-out')
        result=sanitize(request('account/rateLimits/read',{}))
        result = result if result['status']=='available' else latest or result
        after = request('account/read', {'refreshToken': False})
        identity = account.get('account')
        same_account = type(after) is dict and after.get('account') == identity
        if type(identity) is dict and identity.get('type') == 'chatgpt' and same_account:
            masked = mask_email(identity.get('email'))
            if masked: result['maskedEmail'] = masked
        if comparison_key:
            # A per-task salt permits equality checks without retaining or publishing account identity.
            # Recheck after the quota read so a login switch inside the probe is not attributed.
            if (type(identity) is dict and identity.get('type') == 'chatgpt'
                    and isinstance(identity.get('id', identity.get('accountId')), str)
                    and identity.get('id', identity.get('accountId'))
                    and type(after) is dict and after.get('account') == identity):
                result['_account'] = hmac.new(comparison_key.encode(),
                    json.dumps(identity, sort_keys=True).encode(), hashlib.sha256).hexdigest()
        return result
    except ProbeError as error:return snapshot(error.status)
    except (OSError,ValueError,KeyError,TypeError,RuntimeError):return snapshot()
    finally:
        stop.set()
        if life is not None:
            # Let the read-only server flush and close its private databases before forced
            # process-tree cleanup; killing the bootstrap alone can race Windows file closure.
            try:
                life.process.stdin.close()
                life.process.wait(timeout=1)
            except (OSError,subprocess.TimeoutExpired):pass
            life.close()
            if reader is not None:reader.join(timeout=1)
            for stream in (life.process.stdin,life.process.stdout):
                if stream:
                    try:stream.close()
                    except OSError:pass


def publish(cfg, value):
    """Explicit publication only; existing board client verifies identity and refuses redirects."""
    from board_listener import Board, BoardUnavailable, ListenerError, load_credential
    key=cfg['token_env'];before=os.environ.get(key)
    try:
        load_credential(cfg)
        board=Board(cfg);board.verify()
        receipt=board.request('/agents/me/worker-usage',value)
        if type(receipt) is not dict or receipt.get('accepted') is not True or receipt.get('schemaVersion') != 1:
            raise ListenerError('Usage publication receipt invalid.')
    except (BoardUnavailable,ListenerError,OSError,ValueError):
        raise ListenerError('Usage publication was not confirmed; refresh board state before retrying.') from None
    finally:
        if before is None:os.environ.pop(key,None)
        else:os.environ[key]=before
