"""Opt-in native Codex cache acceptance; no board, Docker or model execution."""
import json
import os
from pathlib import Path
import subprocess
import unittest
import test_release


class NativeInstallTests(unittest.TestCase):
    @unittest.skipUnless(os.environ.get('AGENTBOARD_TEST_CODEX'), 'Set AGENTBOARD_TEST_CODEX to a native Codex executable')
    def test_native_cache_preserves_binding_across_install_update_and_rollback(self):
        fixture = test_release.ReleaseTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        executable = str(Path(os.environ['AGENTBOARD_TEST_CODEX']).resolve(strict=True))
        profile = fixture.root / 'codex-profile'
        profile.mkdir()
        # Isolate host configuration; never install a test binding into the calling desktop's profile.
        child_env = dict(os.environ, CODEX_HOME=str(profile))
        real_run = subprocess.run
        calls = []

        def runner(command, **kwargs):
            calls.append(command)
            if command[0] == 'docker':
                self.assertEqual(command[1], 'build')
                return subprocess.CompletedProcess(command, 0)
            self.assertEqual(command[0], executable)
            self.assertEqual(command[1], 'plugin')
            return real_run(command, env=child_env, cwd=fixture.root, capture_output=True,
                            text=True, timeout=60, **kwargs)

        def verify_cache():
            state = json.loads((fixture.root / 'installation/installation.json').read_text())
            candidates = list((profile / 'plugins/cache' / state['marketplace'] / 'agentboard').glob('*/.codex-plugin/plugin.json'))
            matches = [p for p in candidates if json.loads(p.read_text())['version'] == state['pluginVersion']]
            self.assertTrue(matches, 'the requested release must exist in the native cache')
            plugin = matches[0].parent.parent
            binding = json.loads((plugin / '.agentboard-installation.json').read_text())
            self.assertEqual(binding['agentId'], 'release-test')
            self.assertEqual(binding['envFile'], str(fixture.root / 'identity.env'))
            self.assertFalse((plugin / 'hooks').exists())
            config = json.loads((plugin / '.mcp.json').read_text())['mcpServers']['agentboard']
            self.assertEqual(config['command'], 'docker')
            self.assertIn('agentboard-mcp:' + state['installedRelease'], config['args'])
            self.assertNotIn('synthetic-test-only', json.dumps(config))
            listing = real_run([executable, 'plugin', 'list', '--marketplace', state['marketplace'], '--json'], env=child_env, cwd=fixture.root, capture_output=True, text=True, timeout=60, check=True)
            installed = json.loads(listing.stdout)['installed']
            selected = [item for item in installed if item['pluginId'] == 'agentboard@' + state['marketplace']]
            self.assertEqual(len(selected), 1)
            self.assertTrue(selected[0]['enabled'])
            self.assertEqual(selected[0]['version'], state['pluginVersion'])
            return state

        fixture.run_bootstrap('--apply', '--install', '--codex', executable, runner=runner)
        first = verify_cache()
        fixture.next_release()
        fixture.run_bootstrap('--apply', '--install', '--codex', executable, runner=runner)
        second = verify_cache()
        self.assertNotEqual(first['installedRelease'], second['installedRelease'])
        fixture.run_bootstrap('--apply', '--install', '--rollback', '--codex', executable, runner=runner)
        self.assertEqual(verify_cache()['installedRelease'], first['installedRelease'])
        self.assertEqual(sum(c[1:4] == ['plugin', 'marketplace', 'add'] for c in calls), 1)
        print('Verified: native Codex installs, updates and rolls back a cached plugin in an isolated profile, preserving identity binding without hooks or credential contents.')


if __name__ == '__main__':
    unittest.main()
