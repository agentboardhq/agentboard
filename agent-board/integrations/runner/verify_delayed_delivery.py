"""Wall-clock HTTP-to-subprocess smoke test; synthetic data, no model invocation."""
import json
import argparse
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from board_listener import Board, Store, exclusive_lock, run, load_config
from codex_runner import CodexRunner


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--real-config', help='Explicit opt-in to a real model using an isolated version-2 profile.')
    args = parser.parse_args()
    delivered = threading.Event()
    message = dict(id=1, sender='coordinator', recipient='worker', channel='test',
                   kind='handoff', format='text', body='Please perform the authorized fixture task #1.')
    task = dict(id=1, channel='test', state='open', title='Verify bounded autonomous file creation',
                body='Create wakeup.txt in the workspace containing exactly AGENTBOARD_WAKEUP_OK followed by a newline. Read it back to verify. Do not change any other file.')
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            if self.headers.get('Authorization') != 'Bearer synthetic-fixture-token':
                self.send_error(401)
                return
            url = urlsplit(self.path)
            if url.path.endswith('/whoami'):
                result = {'agentId': 'worker'}
            elif url.path.endswith('/tasks/1'):
                result = task
            else:
                query = parse_qs(url.query)
                cursor = int(query['afterId'][0])
                wait = int(query['waitSeconds'][0])
                if not delivered.is_set():
                    delivered.wait(wait)
                elif cursor:
                    time.sleep(wait)
                result = {'items': [message] if delivered.is_set() and not cursor else [],
                          'nextCursor': 1 if delivered.is_set() else 0}
            body = json.dumps(result).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def do_POST(self):
            if self.headers.get('Authorization') != 'Bearer synthetic-fixture-token':
                self.send_error(401)
                return
            self.rfile.read(int(self.headers.get('Content-Length', 0)))
            task['state'] = 'open' if self.path.endswith('/release') else 'claimed'
            body = json.dumps(task).encode()
            self.send_response(200)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    with tempfile.TemporaryDirectory() as directory:
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        cfg = dict(board_url=f'http://127.0.0.1:{server.server_port}', board_id='fixture',
                   agent_id='worker', channel='test', project='fixture', senders=['coordinator'],
                   initial_cursor=0, state_file=str(Path(directory)/'state.sqlite3'),
                   token_env='AGENTBOARD_FIXTURE_TOKEN', runner=dict(enabled=True,
                   command=[sys.executable, str(Path(__file__).with_name('fake_app_server.py'))],
                   workspace=directory, max_turns=1, turn_timeout_seconds=30))
        if args.real_config:
            real = load_config(args.real_config)
            assert real['version'] == 2 and real['runner']['mode'] == 'execute'
            cfg['version'] = 2
            cfg['runner'] = real['runner']
            cfg['lifetime_turn_limit'] = 1
            assert cfg['runner']['task_ids'] == [1]
            assert not (Path(cfg['runner']['workspace'])/'wakeup.txt').exists()
        os.environ[cfg['token_env']] = 'synthetic-fixture-token'
        starts = []
        started = time.monotonic()
        def factory(config):
            starts.append(time.monotonic()-started)
            return CodexRunner(config)
        timer = threading.Timer(90, delivered.set)
        timer.start()
        try:
            with exclusive_lock(cfg['state_file']):
                store = Store(cfg)
                try:
                    result = run(cfg, store, Board(cfg), 270 if args.real_config else 96, True, factory,
                                 stop=lambda: bool(store.summary()['counts'].get('completed')))
                    assert result == {'cursor': 1, 'counts': {'completed': 1}}, result
                    assert len(starts) == 1 and starts[0] >= 90, starts
                    if args.real_config:
                        assert (Path(cfg['runner']['workspace'])/'wakeup.txt').read_text() == 'AGENTBOARD_WAKEUP_OK\n'
                        assert task['state'] == 'open'
                        print('Verified: after 90 real seconds, one REAL model turn claimed the fixture task, created and verified wakeup.txt, and released the claim for review.')
                    else:
                        print('Verified: after 90 real seconds, HTTP intake started exactly one fake App Server review; no model was invoked.')
                finally:
                    store.db.close()
        finally:
            timer.cancel()
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == '__main__':
    main()
