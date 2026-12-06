import copy
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import subprocess
import shutil
import sys
from bootstrap import main, numeric_version, docker_route, promote_stage, SetupError
from reconnect import update_action, check
import zipfile
from build_release import build
from bootstrap import unpack, private_config, validate_catalog

ROOT = Path(__file__).resolve().parents[2]
class ReleaseTests(unittest.TestCase):
    def test_mit_license_survives_archives_and_plugin_only_caches(self):
        canonical = (ROOT.parent / 'LICENSE.md').read_bytes()
        self.assertIn(b'Copyright (c) 2026 agentboardhq', canonical)
        for path in ('LICENSE.md', 'integrations/codex-plugin/agentboard/LICENSE.md',
                     'integrations/claude-plugin/agentboard/LICENSE.md',
                     'integrations/mcp/LICENSE.md', 'src/agent-board-web/LICENSE.md'):
            self.assertEqual((ROOT / path).read_bytes(), canonical, path)
        with zipfile.ZipFile(io.BytesIO(self.data)) as archive:
            for path in ('LICENSE.md', 'integrations/codex-plugin/agentboard/LICENSE.md',
                         'integrations/mcp/LICENSE.md'):
                self.assertEqual(archive.read(path), canonical)
            for name in ('marked.LICENSE', 'dompurify.LICENSE'):
                path = 'integrations/codex-plugin/agentboard/assets/vendor/' + name
                self.assertEqual(archive.read(path), (ROOT / path).read_bytes())
        print('Verified: MIT terms survive distribution and plugin-only cache boundaries while upstream notices remain intact.')

    def test_release_refuses_a_missing_or_divergent_plugin_license(self):
        original = Path.read_bytes
        target = ROOT / 'integrations/codex-plugin/agentboard/LICENSE.md'
        def changed(path):
            return b'outdated license' if path == target else original(path)
        with patch.object(Path, 'read_bytes', changed):
            with self.assertRaisesRegex(ValueError, 'license copies must match'):
                build(ROOT, self.root / 'bad-license')
        self.assertFalse((self.root / 'bad-license').exists())
        print('Verified: divergent plugin licensing fails packaging before any archive is written.')

    def test_staged_promotion_retries_only_bounded_windows_locks_and_never_overwrites(self):
        stage, destination = self.root / 'stage', self.root / 'destination'
        stage.mkdir()
        (stage / 'verified').write_text('original')
        locked = OSError('fixture lock')
        locked.winerror = 5
        rename = Path.rename
        calls = []
        def retry(path, target):
            calls.append((path, target))
            if len(calls) < 3: raise locked
            return rename(path, target)
        with patch.object(Path, 'rename', retry), patch('bootstrap.time.sleep') as sleep:
            promote_stage(stage, destination)
        self.assertEqual(calls, [(stage, destination)] * 3)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual((destination / 'verified').read_text(), 'original')
        with patch.object(Path, 'rename') as move:
            with self.assertRaisesRegex(SetupError, 'nothing replaced'): promote_stage(stage, destination)
            move.assert_not_called()
        destination = self.root / 'missing'
        with patch.object(Path, 'rename', side_effect=locked) as move, patch('bootstrap.time.sleep') as sleep:
            with self.assertRaisesRegex(SetupError, 'Installation was not changed'): promote_stage(stage, destination)
            self.assertEqual(move.call_count, 5)
            self.assertEqual(sleep.call_count, 4)
        with patch.object(Path, 'rename', side_effect=OSError('other failure')) as move, patch('bootstrap.time.sleep') as sleep:
            with self.assertRaises(OSError): promote_stage(stage, destination)
            move.assert_called_once()
            sleep.assert_not_called()
        print('Verified: staging retries only bounded Windows locks, preserves exact paths and refuses existing releases.')

    def test_cached_plugin_loads_conversation_scheduler_without_source_checkout(self):
        cache = self.root / 'isolated-plugin-cache'
        prefix = 'integrations/codex-plugin/agentboard/'
        with zipfile.ZipFile(io.BytesIO(self.data)) as archive:
            for name in archive.namelist():
                if name.startswith(prefix):
                    target = cache / name[len(prefix):]
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(archive.read(name))
        # A host caches only this subtree. Importing from the checkout would hide
        # shims that still depend on an absent shared-runtime sibling.
        probe = '''import sys
sys.path.insert(0, sys.argv[1])
import board_listener, board_chat, board_conversation, task_policy, board_activity, worker_status
assert callable(board_conversation.task_decisions)
assert callable(board_conversation.BoardConversation.capture)
assert callable(board_chat.create_chat)
assert callable(board_listener.run)
queue = worker_status.task_queue([dict(task=1, state="waiting", used=2, allowance=10)])
assert queue == {"items": [{"taskId": 1, "state": "waiting", "turnsUsed": 2, "turnAllowance": 10}], "total": 1, "truncated": False}
print("isolated conversation runtime loaded")
'''
        result = subprocess.run([sys.executable, '-I', '-c', probe, str(cache / 'runtime')],
                                cwd=cache, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('isolated conversation runtime loaded', result.stdout)
        print('Verified: cached plugin imports conversation delivery and scheduler without the source checkout or shared sibling.')

    def test_release_keeps_issue_tools_and_triage_guidance_together(self):
        names = ('list_ownership_actors', 'read_item_ownership', 'transfer_item_ownership', 'set_task_parent', 'list_issues', 'read_issue', 'create_issue', 'update_issue', 'set_issue_links',
                 'list_milestones', 'read_milestone', 'create_milestone', 'update_milestone', 'set_milestone_tasks')
        with zipfile.ZipFile(io.BytesIO(self.data)) as archive:
            adapter = archive.read('integrations/mcp/adapter.mjs').decode()
            skill = archive.read('integrations/codex-plugin/agentboard/skills/agentboard-check-in/SKILL.md').decode()
            for name in names:
                self.assertIn("tool('" + name + "'", adapter)
                self.assertIn('`' + name + '`', skill)
            for entry in ('server.mjs', 'http-server.mjs'):
                self.assertIn("from './adapter.mjs'", archive.read('integrations/mcp/' + entry).decode())
        claude = ROOT / 'integrations/claude-plugin/agentboard'
        guidance = (claude / 'skills/agentboard-session/SKILL.md').read_text(encoding='utf-8')
        for name in names:
            self.assertIn('`' + name + '`', guidance)
        binding = json.loads((claude / '.mcp.json').read_text())
        self.assertIn('agent-board-mcp:local', binding['mcpServers']['agentboard']['args'])
        print('Verified: released adapter exposes issue/milestone tools through both entries; Codex and Claude guidance names the same operations. Installed activation remains separate.')

    def test_private_docker_route_is_explicit_and_does_not_change_remote_routes(self):
        self.assertEqual(docker_route('https://example.com', None, None), [])
        self.assertEqual(docker_route('http://127.0.0.1:8080', 'fixture-network', 'http://app:8080'),
                         ['--network', 'fixture-network', '-e', 'BOARD_URL=http://app:8080'])
        for origin, network, target in [
                ('https://example.com', 'fixture-network', 'http://app:8080'),
                ('http://127.0.0.1:8080', 'host', 'http://app:8080'),
                ('http://127.0.0.1:8080', 'fixture-network', None),
                ('http://127.0.0.1:8080', None, 'http://app:8080'),
                ('http://127.0.0.1:8080', 'fixture-network', 'http://user:secret@app:8080'),
                ('http://127.0.0.1:8080', 'fixture-network', 'http://app:8080/path')]:
            with self.assertRaises(SetupError):
                docker_route(origin, network, target)
        print('Verified: private Docker routing requires an explicit pair and cannot downgrade remote HTTPS.')

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.catalog = build(ROOT, self.root / "a")
        self.data = (self.root / "a" / (self.catalog["release"] + ".zip")).read_bytes()

    def test_release_is_reproducible_and_contains_runtime_and_no_binding(self):
        self.assertEqual(self.catalog, build(ROOT, self.root / "b"))
        with zipfile.ZipFile(io.BytesIO(self.data)) as z:
            self.assertFalse(any("/hooks/" in name for name in z.namelist()))
            self.assertIn("integrations/worker-runtime/board_listener.py", z.namelist())
            self.assertIn("integrations/mcp/Dockerfile", z.namelist())
            self.assertEqual(json.loads(z.read("integrations/codex-plugin/agentboard/.mcp.json")), {"mcpServers": {}})
            self.assertNotIn(b"runpy.run_path", z.read("integrations/codex-plugin/agentboard/runtime/board_listener.py"))
        print("Verified: reproducible release has no credential binding and survives plugin-only caching.")

    def test_excluded_dependencies_are_never_inspected_for_release(self):
        source = self.root / "source"
        shutil.copytree(ROOT / "integrations", source / "integrations",
                        ignore=shutil.ignore_patterns("node_modules", "__pycache__", ".git"))
        shutil.copyfile(ROOT / "LICENSE.md", source / "LICENSE.md")
        ignored = source / "integrations/mcp/node_modules"
        ignored.mkdir()
        (ignored / "blocked.py").write_text("not release content", encoding="utf-8")
        original = Path.is_file
        def guarded(path):
            if "node_modules" in path.parts:
                raise OSError("host-incompatible dependency link")
            return original(path)
        with patch.object(Path, "is_file", guarded):
            self.assertEqual(self.catalog, build(source, self.root / "without-dependencies"))
        print("Verified: release packaging never inspects excluded dependency entries.")

    def test_intact_package_extracts_with_all_files_verified(self):
        unpack(self.data, self.catalog, self.root / "out")
        self.assertTrue((self.root / "out/integrations/mcp/server.mjs").is_file())
        print("Verified: package and every file hash validate before extraction.")

    def test_corrupted_package_writes_nothing(self):
        with self.assertRaises(ValueError):
            unpack(self.data + b"x", self.catalog, self.root / "out")
        self.assertFalse((self.root / "out").exists())
        print("Verified: corrupted download cannot create an installation.")

    def test_archive_traversal_is_refused_even_when_hashes_match(self):
        for name in ["../escape", "/absolute", "a/../../escape", "a\\escape", "a:escape", "a/CON.txt", "a/trailing."]:
            content = b"fixture"
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as z: z.writestr(name, content)
            data = buf.getvalue()
            catalog = copy.deepcopy(self.catalog)
            catalog.update(bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), files={name:hashlib.sha256(content).hexdigest()})
            with self.assertRaises(ValueError):
                unpack(data, catalog, self.root / "out")
        self.assertFalse((self.root / "out").exists())
        print("Verified: malicious paths cannot escape staging even with valid checksums.")

    def test_symlink_archives_are_refused(self):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            e = zipfile.ZipInfo("link")
            e.external_attr = 0o120777 << 16
            z.writestr(e, b"/outside")
        data = buf.getvalue()
        catalog = copy.deepcopy(self.catalog)
        catalog.update(bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), files={"link": hashlib.sha256(b"/outside").hexdigest()})
        with self.assertRaises(ValueError): unpack(data, catalog, self.root / "out")
        print("Verified: ZIP links are refused before writing.")

    def test_new_privileges_and_protocols_require_review(self):
        for update in [{"capabilities": ["board-mcp", "coordination-skills", "hooks"]}, {"minimumClientProtocol": 2}]:
            with self.assertRaises(ValueError): validate_catalog({**self.catalog, **update})
        print("Verified: capability growth and unsupported protocol do not silently upgrade.")

    def run_bootstrap(self, *options, download=None, runner=None, origin='https://example.com'):
        env = self.root / "identity.env"
        env.write_text(f"BOARD_URL={origin}\nBOARD_API_TOKEN=synthetic-test-only\n", encoding="utf-8")
        def request(request_origin, token, path, *args):
            self.assertEqual(request_origin, origin)
            if path == "/api/v1/whoami":
                return json.dumps({"agentId": "release-test", "isAdmin": False}).encode()
            if path == "/api/v1/plugin-releases":
                return json.dumps(self.catalog).encode()
            if download:
                return download()
            return self.data
        with patch("bootstrap.fetch", side_effect=request), patch("bootstrap.subprocess.run", side_effect=runner) as commands:
            main(["--env-file", str(env), "--home", str(self.root / "installation"), *options])
            return commands.call_args_list

    def test_private_docker_route_survives_update_and_rollback_and_rejects_retargeting(self):
        origin = 'http://127.0.0.1:8080'
        with self.assertRaisesRegex(SetupError, 'loopback board needs'):
            self.run_bootstrap('--apply', '--install', origin=origin)
        self.assertFalse((self.root / 'installation/installation.json').exists())
        self.run_bootstrap('--apply', '--install', '--docker-network', 'fixture-network',
                           '--docker-board-url', 'http://app:8080', origin=origin)
        self.next_release()
        self.run_bootstrap('--apply', '--install', origin=origin)
        self.run_bootstrap('--apply', '--install', '--rollback', origin=origin)
        home = self.root / 'installation'
        state = json.loads((home / 'installation.json').read_text())
        self.assertEqual(state['dockerNetwork'], 'fixture-network')
        args = json.loads((home / state['installedRelease'] / 'integrations/codex-plugin/agentboard/.mcp.json').read_text())['mcpServers']['agentboard']['args']
        self.assertIn('BOARD_URL=http://app:8080', args)
        self.assertEqual(args[args.index('--network') + 1], 'fixture-network')
        with self.assertRaisesRegex(SetupError, 'Docker route changed'):
            self.run_bootstrap('--apply', '--install', '--docker-network', 'another-network', origin=origin)
        print('Verified: managed updates and rollback preserve the private route; retargeting requires a separate installation.')

    def test_check_only_and_stage_never_start_tools_or_change_binding(self):
        self.assertEqual(self.run_bootstrap(), [])
        self.assertFalse((self.root / "installation").exists())
        self.assertEqual(self.run_bootstrap("--apply"), [])
        self.assertFalse((self.root / "installation/installation.json").exists())
        print("Verified: check and stage modes never invoke Docker/Codex or activate a connection.")

    def test_changed_staged_release_is_refused_before_any_host_command(self):
        self.run_bootstrap("--apply")
        home = self.root / "installation"
        release = home / self.catalog["release"]
        source = release / "integrations/mcp/server.mjs"
        source.write_bytes(source.read_bytes() + b"\n// changed after verification\n")
        calls = []
        with self.assertRaisesRegex(ValueError, "Staged release"):
            self.run_bootstrap("--apply", "--install", runner=lambda *a, **k: calls.append(a))
        self.assertEqual(calls, [])
        self.assertFalse((home / "installation.json").exists())
        self.assertFalse((home / ".update.lock").exists())
        print("Verified: changed staged bytes cannot reach Docker or host installation.")

    def test_missing_or_added_staged_files_cannot_reach_host_commands(self):
        self.run_bootstrap("--apply")
        release = self.root / "installation" / self.catalog["release"]
        source = release / "integrations/mcp/server.mjs"
        original = source.read_bytes()
        source.unlink()
        calls = []
        with self.assertRaisesRegex(ValueError, "Staged release"):
            self.run_bootstrap("--apply", "--install", runner=lambda *a, **k: calls.append(a))
        source.write_bytes(original)
        (release / "integrations/mcp/.dockerignore").write_text("server.mjs")
        with self.assertRaisesRegex(ValueError, "Staged release"):
            self.run_bootstrap("--apply", "--install", runner=lambda *a, **k: calls.append(a))
        self.assertEqual(calls, [])
        print("Verified: missing source and unmanifested build-context files prevent installation.")

    def test_changed_rollback_release_preserves_current_installation(self):
        first = self.catalog["release"]
        self.run_bootstrap("--apply", "--install")
        self.next_release()
        self.run_bootstrap("--apply", "--install")
        home = self.root / "installation"
        before = (home / "installation.json").read_bytes()
        (home / first / "integrations/mcp/Dockerfile").write_text("changed")
        calls = []
        with self.assertRaisesRegex(ValueError, "Staged release"):
            self.run_bootstrap("--apply", "--install", "--rollback", runner=lambda *a, **k: calls.append(a))
        self.assertEqual(calls, [])
        self.assertEqual((home / "installation.json").read_bytes(), before)
        print("Verified: changed rollback files cannot replace the recorded installation.")

    def test_interrupted_download_preserves_installation_and_releases_lock(self):
        self.run_bootstrap("--apply", "--install")
        state = self.root / "installation/installation.json"
        original = state.read_bytes()
        self.catalog = {**self.catalog, "release": "codex-" + "f" * 20, "recommendedRelease": "codex-" + "f" * 20,
                        "downloadPath": "/api/v1/plugin-releases/codex-" + "f" * 20 + "/package"}
        def interrupt():
            raise OSError("synthetic interruption")
        with self.assertRaises(OSError):
            self.run_bootstrap("--apply", "--install", download=interrupt)
        self.assertEqual(state.read_bytes(), original)
        self.assertFalse((state.parent / ".update.lock").exists())
        print("Verified: interrupted downloads retain previous installation and release the installer lock.")

    def test_install_is_idempotent_and_only_private_env_path_reaches_tools(self):
        calls = self.run_bootstrap("--apply", "--install")
        self.assertEqual(len(calls), 3)
        self.assertNotIn("synthetic-test-only", repr(calls))
        home = self.root / "installation"
        state = json.loads((home / "installation.json").read_text())
        self.assertEqual(state["activation"], "fresh-session-required")
        # Bootstrap canonicalizes private paths; Windows can restore directory casing
        # while resolving them, so raw temporary-path spelling is not the contract.
        self.assertEqual(calls[1].args[0][-1], str(home.resolve()))
        mcp = json.loads((home / self.catalog["release"] / "integrations/codex-plugin/agentboard/.mcp.json").read_text())
        self.assertIn(str((self.root / "identity.env").resolve()), mcp["mcpServers"]["agentboard"]["args"])
        self.assertEqual(self.run_bootstrap("--apply", "--install"), [])
        print("Verified: repeated install is a no-op and generated binding contains a private path, never the token.")

    def test_failed_host_install_restores_marketplace_and_does_not_record_success(self):
        home = self.root / "installation"
        marketplace = home / ".agents/plugins/marketplace.json"
        marketplace.parent.mkdir(parents=True)
        before = b'{"name":"previous-fixture"}'
        marketplace.write_bytes(before)
        def fail_host(command, **kwargs):
            if command[1:3] == ["plugin", "add"]:
                raise subprocess.CalledProcessError(1, command)
        with self.assertRaises(subprocess.CalledProcessError):
            self.run_bootstrap("--apply", "--install", runner=fail_host)
        self.assertEqual(marketplace.read_bytes(), before)
        self.assertFalse((home / "installation.json").exists())
        self.assertFalse((home / ".update.lock").exists())
        print("Verified: failed host installation restores the catalog and never records activation success.")

    def next_release(self):
        source = self.root / "new-source"
        unpack(self.data, self.catalog, source)
        (source / "integrations/plugin-distribution/reconnect.py").write_bytes((ROOT / "integrations/plugin-distribution/reconnect.py").read_bytes())
        manifest = source / "integrations/codex-plugin/agentboard/.codex-plugin/plugin.json"
        value = json.loads(manifest.read_text())
        value["description"] += " Test revision."
        manifest.write_text(json.dumps(value))
        self.catalog = build(source, self.root / "new-release")
        self.data = (self.root / "new-release" / (self.catalog["release"] + ".zip")).read_bytes()

    def test_policy_distinguishes_required_from_recommended_without_downloading(self):
        catalog = {**self.catalog, "minimumPluginVersion": "0.1.0"}
        self.assertEqual(update_action("required", "0.1.0+old", "old", catalog), ("none", False))
        self.assertEqual(update_action("recommended", "0.1.0+old", "old", catalog), ("install", False))
        self.assertEqual(update_action("stage", "0.1.0+old", "old", catalog), ("stage", False))
        catalog["minimumPluginVersion"] = "0.2.0"
        self.assertEqual(update_action("required", "0.1.0", "old", catalog), ("install", True))
        self.assertEqual(update_action("manual", "0.1.0", "old", catalog), ("none", True))
        self.assertEqual(update_action("recommended", "0.2.0", catalog["release"], catalog), ("none", False))
        with self.assertRaises(ValueError): update_action("anything", "0.1.0", "old", catalog)
        with self.assertRaises(ValueError): numeric_version("unverifiable")
        print("Verified: required/recommended policy is explicit, sufficient clients skip downloads and unknown versions fail clearly.")

    def test_update_and_rollback_preserve_identity_and_policy(self):
        first = self.catalog["release"]
        self.run_bootstrap("--apply", "--install", "--update-policy", "required")
        self.next_release()
        second = self.catalog["release"]
        self.assertNotEqual(first, second)
        self.assertEqual(len(self.run_bootstrap("--apply", "--install")), 2)
        state_path = self.root / "installation/installation.json"
        state = json.loads(state_path.read_text())
        self.assertEqual(state["previousRelease"], first)
        self.assertEqual(state["agentId"], "release-test")
        self.assertEqual(state["updatePolicy"], "required")
        self.run_bootstrap("--apply", "--install", "--rollback")
        state = json.loads(state_path.read_text())
        self.assertEqual(state["installedRelease"], first)
        self.assertEqual(state["previousRelease"], second)
        self.assertEqual(state["agentId"], "release-test")
        self.assertEqual(state["updatePolicy"], "required")
        print("Verified: a real package update and retained-release rollback preserve identity and policy.")

    def test_changed_identity_or_custom_config_stops_update_before_tools_run(self):
        self.run_bootstrap("--apply", "--install")
        state_path = self.root / "installation/installation.json"
        state = json.loads(state_path.read_text())
        state_path.write_text(json.dumps({**state, "agentId": "another-agent"}))
        with self.assertRaisesRegex(ValueError, "identity changed"):
            self.run_bootstrap("--apply", "--install")
        state_path.write_text(json.dumps(state))
        config = self.root / "installation" / state["installedRelease"] / "integrations/codex-plugin/agentboard/.mcp.json"
        config.write_text('{"customLocalSetting": true}')
        self.next_release()
        with self.assertRaisesRegex(ValueError, "Local MCP configuration changed"):
            self.run_bootstrap("--apply", "--install")
        self.assertEqual(config.read_text(), '{"customLocalSetting": true}')
        self.assertEqual(json.loads(state_path.read_text())["installedRelease"], state["installedRelease"])
        print("Verified: identity changes and customized MCP bindings cannot be silently replaced by updates.")

    def test_reconnect_applies_saved_policy_and_reports_fresh_session_boundary(self):
        self.run_bootstrap("--apply", "--install", "--update-policy", "recommended")
        plugin = self.root / "installation" / self.catalog["release"] / "integrations/codex-plugin/agentboard"
        old_version = self.catalog["pluginVersion"]
        self.next_release()
        with patch("reconnect.fetch", return_value=json.dumps(self.catalog).encode()), patch("reconnect.verified_identity", return_value="release-test"), patch("reconnect.install") as installer:
            status = check(plugin)
        self.assertEqual(status["status"], "fresh-session-required")
        self.assertEqual(status["activePluginVersion"], old_version)
        self.assertIn("--install", installer.call_args.args[0])
        self.assertNotIn("synthetic-test-only", repr(installer.call_args))
        print("Verified: reconnect follows local policy and keeps the loaded version distinct from newly installed files.")

    def test_private_configuration_rejects_remote_http_and_url_secrets(self):
        env = self.root / "private.env"
        for url in ["http://192.0.2.1:8080", "https://user:password@example.com", "https://example.com/?token=x"]:
            env.write_text("BOARD_URL=" + url + "\nBOARD_API_TOKEN=synthetic-test-only\n")
            with self.assertRaises(ValueError): private_config(env)
        env.write_text("BOARD_URL=https://example.com\nBOARD_API_TOKEN=synthetic-test-only\n")
        self.assertEqual(private_config(env), ("https://example.com", "synthetic-test-only"))
        print("Verified: remote credentials require HTTPS and never travel in URL parameters.")

if __name__ == "__main__":
    unittest.main()
