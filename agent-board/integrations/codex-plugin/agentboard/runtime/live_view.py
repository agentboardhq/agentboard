"""Read-only, loopback-only projection of private worker state. Default mode loads no board credentials; fresh reads require explicit opt-in."""
from activity_events import ActivityEvents
import contextlib
import hashlib
import json
from pathlib import Path
import secrets
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from board_listener import exclusive_lock, ListenerError
from safe_detail import text, safe, run_record
from urllib.parse import urlsplit, parse_qs
import re
from reference_preview import valid, SIGILS, PreviewError


def read_json(path):
    try:
        if path.stat().st_size > 4000000: return None
        return json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None


def registry(cfg, path=None):
    entries = {'current': dict(cfg, label=cfg['agent_id'])}
    if path is None: return entries
    data = read_json(Path(path))
    if not isinstance(data, dict) or data.get('version') != 1 or not isinstance(data.get('workers'), list):
        raise ListenerError('Invalid viewer registry.')
    if len(data['workers']) > 32: raise ListenerError('Registry is limited to 32 entries.')
    workspace = Path(cfg['runner']['workspace']).resolve()
    if Path(path).resolve().is_relative_to(workspace):
        raise ListenerError('Registry must be outside the worker workspace.')
    for item in data['workers']:
        required = {'id', 'agent_id', 'state_file', 'codex_home', 'stop_file', 'board_url'}
        if not isinstance(item, dict) or not required <= item.keys(): raise ListenerError('Invalid registry entry.')
        if any(not isinstance(item[field], str) for field in required):
            raise ListenerError('Registry paths and identity must be strings.')
        if 'historical' in item and not isinstance(item['historical'], bool):
            raise ListenerError('Registry historical flag must be boolean.')
        key = item['id']
        if not isinstance(key, str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,60}', key) or key in entries:
            raise ListenerError('Registry IDs must be unique.')
        for field in ('state_file', 'codex_home', 'stop_file'):
            target = Path(item[field])
            if not target.is_absolute() or target.resolve().is_relative_to(workspace):
                raise ListenerError('Registered state must be absolute and outside the workspace.')
        origin = urlsplit(item['board_url'])
        if origin.scheme not in ('https', 'http') or not origin.hostname or origin.username or origin.password or origin.query or origin.fragment or origin.path not in ('', '/'):
            raise ListenerError('Board URL must be an origin without credentials.')
        entries[key] = dict(agent_id=text(item['agent_id'],80), label=text(item.get('label',item['agent_id']),120),
            state_file=item['state_file'], stop_file=item['stop_file'], board_url=item['board_url'].rstrip('/'),
            historical=item.get('historical', True), lifetime_turn_limit=item.get('lifetime_turn_limit'),
            runner=dict(codex_home=item['codex_home'], mode=item.get('mode','unknown')))
    return entries


ACTIVE = ('starting', 'dispatched')


def seconds(start, end):
    """A wall-clock span, or None when either end was never recorded -- never an estimate."""
    if not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (start, end)) or end < start:
        return None
    return round(end - start, 1)


def covered(spans):
    """Wall-clock time covered by spans that may overlap, each instant counted once. A request retried
    while an earlier attempt was still winding down would otherwise report more time than passed."""
    total, current = 0.0, None
    for start, end in sorted(spans):
        if current and start <= current[1]:
            current[1] = max(current[1], end)
            continue
        if current: total += current[1] - current[0]
        current = [start, end]
    if current: total += current[1] - current[0]
    return round(total, 1)


def run_timing(run, now, running):
    """How long a run took, or has taken so far (#102). It counts only while the listener holds its lock
    and the run says it is still going; a run that stopped without recording its end reports the time it
    was LAST SEEN running as a lower bound, never a clock that keeps ticking for work nobody is doing."""
    started, ended = run.get('started_at'), run.get('ended_at')
    if ended is not None:
        return dict(wall_seconds=seconds(started, ended), counting=False)
    if running and run.get('status') in ('starting', 'running') and not run.get('stale'):
        return dict(wall_seconds=seconds(started, now), counting=True)
    return dict(wall_seconds=None, at_least_seconds=seconds(started, run.get('updated_at')), counting=False)


def request_timing(row, runs, now, running):
    """When a request arrived, started and finished, and the spans between, from the listener's recorded
    transitions. Rows from before #102 have none of these and say so with nulls."""
    keys = row.keys()
    received, started, finished = (row[k] if k in keys else None for k in ('received_at', 'started_at', 'finished_at'))
    counting = running and row['status'] in ACTIVE and started is not None
    spans, incomplete = [], False
    for attempt in runs:
        timing = run_timing(attempt, now, running)
        if timing['wall_seconds'] is None: incomplete = True; continue
        spans.append((attempt['started_at'], attempt['started_at'] + timing['wall_seconds']))
    return dict(received_at=received, started_at=started, finished_at=finished,
        queued_seconds=seconds(received, started),
        wall_seconds=seconds(started, finished if finished is not None else now) if finished is not None or counting else None,
        counting=counting, attempts=len(runs),
        attempts_wall_seconds=covered(spans) if spans else None, attempts_incomplete=incomplete)


def references(message):
    result = []
    for ref in message.get('references', []) or []:
        if not isinstance(ref, dict): continue
        kind, target = ref.get('kind'), str(ref.get('target', ''))
        if not valid(kind,target): continue
        if any(r['kind']==kind and r['target']==target for r in result): continue
        result.append(dict(kind=kind, target=target, token=SIGILS[kind]+target,
            exists=ref.get('exists') is True, label=text(ref.get('label') or '',300)))
    return result[:40]


def snapshot(cfg, view='all', before=None, limit=20, detail=True, run_key=None):
    now = time.time()
    running = False
    idle_since = None
    state = Path(cfg['state_file'])
    if state.exists() and not cfg.get('historical'):
        try:
            with exclusive_lock(cfg['state_file']): pass
        except ListenerError:
            running = True
    rows, reports, attempts, active, attention = [], 0, 0, 0, 0
    current_request = None
    run_root = Path(cfg['runner']['codex_home'])/'agentboard-runs'
    index = read_json(run_root/'index.json') if detail else []
    index = index[:500] if isinstance(index, list) else []
    more = False
    if state.exists():
        with contextlib.closing(sqlite3.connect(state.as_uri()+'?mode=ro', uri=True, timeout=1)) as db:
            db.row_factory = sqlite3.Row
            attempts = db.execute('SELECT count(*) FROM inbox WHERE attempt IS NOT NULL').fetchone()[0]
            active = db.execute("SELECT count(*) FROM inbox WHERE status IN ('starting','dispatched')").fetchone()[0]
            attention = db.execute("SELECT count(*) FROM inbox WHERE status='needs-attention'").fetchone()[0]
            current = db.execute("SELECT id,payload FROM inbox WHERE status IN ('starting','dispatched') ORDER BY id DESC LIMIT 1").fetchone()
            if current:
                try: payload = json.loads(current['payload'])
                except ValueError: payload = {}
                current_request = dict(id=current['id'], references=references(payload) if isinstance(payload,dict) else [])
            clauses, args = [], []
            filters = {'active': "status IN ('pending','starting','dispatched')",
                       'handled': "status NOT IN ('pending','starting','dispatched')",
                       'completed': "status='completed'", 'attention': "status='needs-attention'",
                       'cancelled': "status='cancelled'", 'pending': "status='pending'"}
            if view in filters: clauses.append(filters[view])
            if before is not None: clauses.append('id < ?'); args.append(before)
            setting = db.execute("SELECT value FROM settings WHERE key='idle_since'").fetchone() \
                if db.execute("SELECT 1 FROM sqlite_master WHERE name='settings'").fetchone() else None
            try: idle_since = float(setting[0]) if setting else None
            except ValueError: idle_since = None
            # SELECT * so a state file from before the timing columns (#102) still reads.
            query = 'SELECT * FROM inbox'
            if clauses: query += ' WHERE ' + ' AND '.join(clauses)
            page = db.execute(query+' ORDER BY id DESC LIMIT ?', [*args, limit+1]).fetchall() if detail else []
            more = len(page)>limit
            for row in page[:limit]:
                try: message = json.loads(row['payload'])
                except ValueError: message = {}
                if not isinstance(message, dict): message = {}
                entry = dict(id=row['id'],sender=text(message.get('sender',''),80),
                    body=text(message.get('body',''),8000),status=row['status'],answer='',
                    created_at=text(message.get('createdAt',''),80), references=references(message), run=None,
                    runs=[safe({k:r[k] for k in ('key','source','label','status','started_at','ended_at') if k in r})
                          for r in index if isinstance(r,dict) and r.get('source') == row['id']
                          and isinstance(r.get('key'),str) and re.fullmatch(r'[a-f0-9]{64}',r['key'])])
                for attempt in entry['runs']: attempt['timing'] = run_timing(attempt, now, running)
                if row['attempt']:
                    name = hashlib.sha256(row['attempt'].encode()).hexdigest()+'.json'
                    if run_key and any(r['key'] == run_key for r in entry['runs']): name = run_key+'.json'
                    root = Path(cfg['runner']['codex_home'])
                    result = run_record(read_json(root/'agentboard-runs'/name))
                    if not result: result = run_record(read_json(root/'agentboard-results'/name))
                    if result:
                        entry['run_key'] = name[:-5]
                        if result.get('status') in ('running','starting') and (not running or row['status']=='needs-attention'):
                            result['status'] = 'interrupted'
                            result['stale'] = True
                        entry['answer'] = result.get('answer','')
                        result['timing'] = run_timing(result, now, running)
                        entry['run'] = result
                entry['preview'] = dict(title='Request ^'+str(row['id']), detail=entry['sender']+' · '+entry['body'],
                                        observed=entry['created_at'])
                entry['timing'] = request_timing(row, entry['runs'], now, running)
                rows.append(entry)
            if db.execute("SELECT 1 FROM sqlite_master WHERE name='reports'").fetchone():
                reports = db.execute('SELECT count(*) FROM reports WHERE sent=0').fetchone()[0]
    live = run_record(read_json(Path(cfg['runner']['codex_home'])/'agentboard-live.json'))
    if live and not running and live.get('status') in ('starting','running'):
        live.update(status='interrupted', stale=True)
    if live: live['timing'] = run_timing(live, now, running)
    stopped = Path(cfg['stop_file']).exists()
    budget = cfg.get('lifetime_turn_limit')
    status = ('Historical' if cfg.get('historical') else 'Stopped') if not running else (
        'Stop requested' if stopped else 'Working' if active else 'Needs attention' if attention else
        'Budget exhausted' if isinstance(budget,int) and attempts>=budget else 'Listening')
    # Timers count only while the listener is confirmed running (it holds its lock). Stopped, historical
    # and unreadable state shows last-known times instead, so nothing on screen keeps ticking for a worker
    # that is not there. All of it is wall-clock time; the runtime does not measure active compute.
    working = live.get('timing') if live and status == 'Working' and live['timing']['counting'] else None
    timers = dict(clock='wall', observed_at=now,
        idle_since=idle_since if running and status == 'Listening' else None,
        idle_seconds=seconds(idle_since, now) if running and status == 'Listening' else None,
        working_since=live.get('started_at') if working else None,
        working_seconds=working['wall_seconds'] if working else None)
    return dict(agent=cfg['agent_id'], label=cfg.get('label',cfg['agent_id']), mode=cfg['runner']['mode'], running=running,
        status=status, stop_requested=stopped, attempts=attempts, board_url=cfg['board_url'],
        current_request=current_request, last_activity_at=live.get('updated_at') if live else None,
        limit=budget, reports_pending=reports, requests=rows, has_more=more,
        next_before=rows[-1]['id'] if rows and more else None, live=live if detail else None, observed_at=now, timers=timers)


def make_server(cfg, port, token, registry_path=None, preview_reader=None):
    workers = registry(cfg, registry_path)
    assets = Path(__file__).resolve().parents[1]/'assets'
    page = (assets/'live-view.html').read_bytes()
    scripts = {'/assets/marked.js': assets/'vendor/marked.js',
               '/assets/dompurify.js': assets/'vendor/dompurify.js',
               '/assets/render-markdown.js': assets/'render-markdown.js'}
    scripts['/assets/live-view.js'] = assets/'live-view.js'
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            host = f'127.0.0.1:{self.server.server_port}'
            if self.headers.get('Host') != host or self.headers.get('Origin') not in (None,'http://'+host):
                return self.reply(403,b'Forbidden','text/plain')
            if urlsplit(self.path).path == '/': return self.reply(200,page,'text/html; charset=utf-8')
            if self.path in scripts: return self.reply(200,scripts[self.path].read_bytes(),'text/javascript; charset=utf-8')
            route = urlsplit(self.path)
            if route.path not in ('/api/state', '/api/workers', '/api/preview', '/api/events'): return self.reply(404,b'Not found','text/plain')
            if not secrets.compare_digest(self.headers.get('Authorization',''), 'Bearer '+token):
                return self.reply(401,b'Unauthorized','text/plain')
            if route.path == '/api/events':
                events = self.server.events
                if not events.slots.acquire(blocking=False):
                    return self.reply(429,b'Too many viewers','text/plain')
                try:
                    self.connection.settimeout(25)
                    cursor = parse_qs(route.query).get('cursor', [''])[0][:100]
                    value = events.wait(cursor)
                    return self.reply(200,json.dumps({'cursor':value}).encode(),'application/json')
                except (OSError, TimeoutError):
                    return
                finally:
                    events.slots.release()
            try:
                if route.path == '/api/preview':
                    query=parse_qs(route.query)
                    if set(query)-{'worker','kind','target'} or any(len(v)!=1 for v in query.values()):
                        return self.reply(400,b'Invalid preview request','text/plain')
                    # Registry history has no credential binding. Never borrow the primary worker's identity for it.
                    if query.get('worker',['current'])[0]!='current' or preview_reader is None:
                        return self.reply(409,b'Current previews are not enabled for this worker','text/plain')
                    try: value=preview_reader.read(query.get('kind',[''])[0],query.get('target',[''])[0])
                    except PreviewError as error: return self.reply(error.status,b'Current preview unavailable','text/plain')
                elif route.path == '/api/workers':
                    items = []
                    for key, worker in workers.items():
                        try: item = snapshot(worker, detail=False)
                        except (OSError, ValueError, sqlite3.Error):
                            item = dict(agent=worker['agent_id'], status='Unavailable', label=worker.get('label',worker['agent_id']))
                        items.append(dict(item, id=key, live_previews=key=='current' and preview_reader is not None))
                    value = {'workers': items}
                else:
                    query = parse_qs(route.query)
                    key = query.get('worker',['current'])[0]
                    if key not in workers: return self.reply(404,b'Unknown worker','text/plain')
                    before = int(query['before'][0]) if 'before' in query else None
                    value = snapshot(workers[key], query.get('view',['all'])[0], before,
                                     run_key=query.get('run',[None])[0])
                if route.path == '/api/state': value['live_previews']=key=='current' and preview_reader is not None
                data = json.dumps(value).encode()
            except (OSError, ValueError, sqlite3.Error):
                return self.reply(503,b'State temporarily unavailable','text/plain')
            self.reply(200,data,'application/json')
        def reply(self, code, body, content_type):
            self.send_response(code)
            self.send_header('Content-Type',content_type)
            self.send_header('Cache-Control','no-store')
            self.send_header('X-Content-Type-Options','nosniff')
            self.send_header('Referrer-Policy','no-referrer')
            # Scripts are external assets; permitting inline code would weaken the fallback
            # boundary if untrusted Markdown ever escaped the renderer.
            self.send_header('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
            self.send_header('Content-Length',str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    class Server(ThreadingHTTPServer):
        daemon_threads = True

        def server_close(self):
            self.events.close()
            super().server_close()

    server = Server(('127.0.0.1',port),Handler)
    server.events = ActivityEvents([worker['runner']['codex_home'] for worker in workers.values()
                                   if not worker.get('historical')])
    return server
