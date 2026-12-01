import json
from pathlib import Path
import socket
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from activity_events import ActivityEvents, notify
from board_listener import refresh_terminal_usage


class ActivityTests(unittest.TestCase):
    def test_notifications_wake_waiters_and_reconnect_recovers_missed_events(self):
        with tempfile.TemporaryDirectory() as home:
            events = ActivityEvents([home])
            try:
                cursor = events.wait('')
                result = []
                waiter = threading.Thread(target=lambda: result.append(events.wait(cursor, 2)))
                waiter.start()
                notify(home)
                waiter.join(3)
                self.assertFalse(waiter.is_alive())
                self.assertNotEqual(result, [cursor])
                self.assertEqual(events.wait(cursor, 0), result[0])
                self.assertEqual(events.wait(result[0], .01), result[0])
                old = result[0]
            finally:
                events.close()
            self.assertFalse(events.thread.is_alive())
            self.assertFalse((Path(home) / 'agentboard-view-events.json').exists())
            replacement = ActivityEvents([home])
            try:
                self.assertNotEqual(replacement.wait(old, 0), old)
            finally:
                replacement.close()
        print('Verified: actual notifications wake readers; missed events and server restarts reconcile, with endpoint/thread cleanup.')

    def test_invalid_notifications_are_ignored_and_connections_are_bounded(self):
        with tempfile.TemporaryDirectory() as home:
            events = ActivityEvents([home])
            try:
                cursor = events.cursor()
                endpoint = json.loads((Path(home) / 'agentboard-view-events.json').read_text())
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
                    sock.sendto(b'wrong', ('127.0.0.1', endpoint['port']))
                self.assertEqual(events.wait(cursor, .05), cursor)
                for _ in range(8):
                    self.assertTrue(events.slots.acquire(False))
                self.assertFalse(events.slots.acquire(False))
                for _ in range(8):
                    events.slots.release()
            finally:
                events.close()
        print('Verified: invalid local notifications cannot change the cursor and only eight event waits are admitted.')

    def test_quota_uses_bounded_existing_connection_and_failures_do_not_escape(self):
        cfg = {'runner': {'harness': 'codex'}}
        board = Mock()
        with patch('worker_usage.collect', return_value={'status': 'unavailable'}) as collect:
            refresh_terminal_usage(cfg, board)
            collect.assert_called_once_with(cfg, timeout=12)
            board.request.assert_called_once_with('/agents/me/worker-usage', {'status': 'unavailable'}, timeout=5)
            board.request.side_effect = RuntimeError('private error')
            refresh_terminal_usage(cfg, board)
            collect.side_effect = RuntimeError('private error')
            refresh_terminal_usage(cfg, board)
        print('Verified: terminal quota uses bounded collection/publication and neither failure escapes into completion handling.')
