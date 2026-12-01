"""Payload-free loopback notifications; durable sanitized run files remain the source of truth."""
import contextlib
import json
from pathlib import Path
import secrets
import socket
import threading


def notify(home):
    # A lost datagram is harmless: every connection and timeout reconciles durable state.
    with contextlib.suppress(OSError, ValueError, KeyError, TypeError, UnicodeError):
        path = Path(home) / 'agentboard-view-events.json'
        if path.stat().st_size > 512:
            return
        endpoint = json.loads(path.read_text(encoding='utf-8'))
        port, key = endpoint['port'], endpoint['key']
        if type(port) is not int or not 1 <= port <= 65535 or not isinstance(key, str) or len(key) != 64:
            return
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.sendto(key.encode('ascii'), ('127.0.0.1', port))


class ActivityEvents:
    def __init__(self, homes):
        self.condition = threading.Condition()
        self.epoch = secrets.token_hex(16)
        self.version = 0
        self.closed = False
        self.slots = threading.BoundedSemaphore(8)
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.socket.bind(('127.0.0.1', 0))
        self.socket.settimeout(.5)
        self.key = secrets.token_hex(32)
        self.paths = []
        for home in homes:
            path = Path(home) / 'agentboard-view-events.json'
            with contextlib.suppress(OSError):
                path.write_text(json.dumps(dict(port=self.socket.getsockname()[1], key=self.key)), encoding='utf-8')
                self.paths.append(path)
        self.thread = threading.Thread(target=self.receive, daemon=True)
        self.thread.start()

    def receive(self):
        while not self.closed:
            try:
                value, address = self.socket.recvfrom(128)
            except socket.timeout:
                continue
            except OSError:
                break
            if address[0] == '127.0.0.1' and secrets.compare_digest(value, self.key.encode()):
                with self.condition:
                    self.version += 1
                    self.condition.notify_all()

    def cursor(self):
        return self.epoch + ':' + str(self.version)

    def wait(self, cursor, timeout=20):
        with self.condition:
            self.condition.wait_for(lambda: self.closed or cursor != self.cursor(), timeout)
            return self.cursor()

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()
        self.socket.close()
        self.thread.join(timeout=1)
        for path in self.paths:
            with contextlib.suppress(OSError, ValueError):
                if json.loads(path.read_text(encoding='utf-8')).get('key') == self.key:
                    path.unlink()
