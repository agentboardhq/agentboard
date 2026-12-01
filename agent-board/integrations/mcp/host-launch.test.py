import importlib.util
import json
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("launcher", ROOT / "host-launch.py")
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class HostLaunch(unittest.TestCase):
    def test_private_env_cannot_inject_node_options(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / "identity.env"
            env.write_text("BOARD_URL=http://127.0.0.1:9\nBOARD_API_TOKEN=synthetic\nNODE_OPTIONS=--require evil\n")
            with self.assertRaises(ValueError):
                launcher.environment(env)
        print("Verified: private binding cannot inject Node runtime flags.")

    def test_offline_discovery_and_same_process_recovery_without_docker(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"agents":[]}')
            def log_message(self, *args):
                pass
        board = HTTPServer(("127.0.0.1", 0), Handler)
        port = board.server_port
        board.server_close()
        with tempfile.TemporaryDirectory() as tmp:
            env = Path(tmp) / "identity.env"
            env.write_text(f"BOARD_URL=http://127.0.0.1:{port}\nBOARD_API_TOKEN=synthetic-secret\nBOARD_AGENT_ID=fixture\n")
            child_env = dict(os.environ, DOCKER_HOST="unix:///nonexistent/agentboard-docker-offline")
            child = subprocess.Popen([sys.executable, str(ROOT / "host-launch.py"), "--env-file", str(env)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     text=True, env=child_env)
            lines = queue.Queue()
            def collect():
                for line in child.stdout:
                    lines.put(json.loads(line))
            threading.Thread(target=collect, daemon=True).start()
            def rpc(i, method, params):
                child.stdin.write(json.dumps(dict(jsonrpc="2.0", id=i, method=method, params=params)) + "\n")
                child.stdin.flush()
                while True:
                    result = lines.get(timeout=15)
                    if result.get("id") == i:
                        return result["result"]
            live = None
            try:
                self.assertIn("serverInfo", rpc(1, "initialize", dict(protocolVersion="2024-11-05", capabilities={}, clientInfo=dict(name="fixture", version="1"))))
                catalog = rpc(2, "tools/list", {})["tools"]
                self.assertGreater(len(catalog), 50)
                failed = rpc(3, "tools/call", dict(name="list_agents", arguments={}))
                self.assertTrue(failed["isError"])
                self.assertIn("board-unreachable", json.dumps(failed))
                self.assertNotIn("synthetic-secret", json.dumps(failed))
                live = HTTPServer(("127.0.0.1", port), Handler)
                threading.Thread(target=live.serve_forever, daemon=True).start()
                recovered = rpc(4, "tools/call", dict(name="list_agents", arguments={}))
                self.assertFalse(recovered.get("isError", False))
                self.assertEqual(catalog, rpc(5, "tools/list", {})["tools"])
                self.assertIsNone(child.poll())
            finally:
                child.stdin.close()
                child.wait(timeout=10)
                child.stdout.close()
                child.stderr.close()
                if live:
                    live.shutdown()
                    live.server_close()
        print("Verified: Docker-independent discovery while offline; tool error then recovery on the next call in the same process; catalog and identity binding retained.")


if __name__ == "__main__":
    unittest.main()
