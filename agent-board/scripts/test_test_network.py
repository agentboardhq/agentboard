"""Offline guarantees for disposable network preflight; no Docker mutation."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('net', Path(__file__).with_name('test-network.py'))
net = importlib.util.module_from_spec(spec)
spec.loader.exec_module(net)


class NetworkTests(unittest.TestCase):
    def setUp(self):
        self.space = patch.object(net.shutil, 'disk_usage', return_value=SimpleNamespace(free=20 * 1024 ** 3))
        self.space.start()
        self.addCleanup(self.space.stop)

    def test_low_host_space_refuses_batches_before_docker_or_network_mutation(self):
        for action in [['--run'], ['--command', 'python', 'probe.py']]:
            with patch('sys.argv', ['test-network.py', '--subnet', '10.253.62.0/24', *action]), patch.object(net.shutil, 'disk_usage', return_value=SimpleNamespace(free=10 * 1024 ** 3 - 1)), patch.object(net, 'inventory') as inventory, patch.object(net, 'run') as run, patch.object(net.subprocess, 'call') as call:
                with self.assertRaisesRegex(ValueError, '10 GiB'): net.main()
                inventory.assert_not_called()
                run.assert_not_called()
                call.assert_not_called()
        print('Verified: low host headroom rejects normal and custom test batches before creating any Docker fixture.')

    def test_rejects_lan_vpn_and_docker_overlap(self):
        for routes, docker in [(['192.168.0.0/20'], []), (['10.0.0.0/8'], []), (['128.0.0.0/1'], []), ([], ['192.168.0.0/24'])]:
            candidate = '10.253.62.0/24' if routes == ['10.0.0.0/8'] else '192.168.0.0/24'
            with self.assertRaises(ValueError):
                net.validate(candidate, routes, docker)
        print('Verified: physical LAN, broad VPN and existing Docker allocations are refused.')

    def test_accepts_only_private_aligned_ipv4_slash24(self):
        for value in ['8.8.8.0/24', '10.1.1.1/24', '10.1.0.0/16', '::/24']:
            with self.assertRaises(ValueError):
                net.validate(value, [], [])
        self.assertEqual(net.validate('10.253.62.0/24', ['0.0.0.0/0', '192.168.1.0/24'], ['172.17.0.0/16']), '10.253.62.0/24')
        print('Verified: explicit private subnet accepted; default route alone does not imply overlap.')

    def test_failed_route_discovery_cannot_launch_suite(self):
        with patch('sys.argv', ['test-network.py', '--subnet', '10.253.62.0/24', '--run']), patch.object(net, 'inventory', side_effect=ValueError('unavailable')), patch.object(net.subprocess, 'call') as call:
            with self.assertRaises(ValueError): net.main()
            call.assert_not_called()
        print('Verified: unavailable route evidence fails closed before any suite starts.')

    def test_probe_cleans_only_new_network_id(self):
        with patch('sys.argv', ['test-network.py', '--subnet', '10.253.62.0/24', '--probe']), patch.object(net, 'inventory', return_value=([], [])), patch.object(net, 'run', return_value='new-network-id') as run, patch.object(net.subprocess, 'run') as cleanup:
            net.main()
            self.assertIn('--internal', run.call_args.args)
            cleanup.assert_called_once_with(['docker', 'network', 'rm', 'new-network-id'], check=True)
        print('Verified: probe removes only its newly created network, never a pre-existing stack.')

    def test_failed_suite_preserves_exit_code_and_cleans_owned_fixtures(self):
        with patch('sys.argv', ['test-network.py', '--subnet', '10.253.62.0/24', '--run']), patch.object(net, 'inventory', return_value=([], [])), patch.object(net, 'run', return_value='owned-id'), patch.object(net.subprocess, 'call', side_effect=[0,17]) as suite, patch.object(net.subprocess, 'run') as cleanup:
            self.assertEqual(net.main(), 17)
            self.assertEqual(cleanup.call_count, 2)
            start = suite.call_args_list[0].args[0]
            self.assertIn('--wait', start)
            self.assertEqual(suite.call_args_list[1].args[0][-5:], ['run', '--build', '--rm', '--no-deps', 'tests'])
            stop = cleanup.call_args_list[0].args[0]
            self.assertEqual(start[:6], stop[:6])
            self.assertEqual(stop[-4:], ['down', '-v', '--rmi', 'local'])
            self.assertEqual(cleanup.call_args_list[1].args[0], ['docker', 'network', 'rm', 'owned-id'])
        print('Verified: a failed suite keeps its failure code and removes its generated images and fixtures, without global pruning.')

    def test_failed_migration_startup_cannot_run_suite_and_still_cleans(self):
        with patch('sys.argv', ['test-network.py', '--subnet', '10.253.62.0/24', '--run']), patch.object(net, 'inventory', return_value=([], [])), patch.object(net, 'run', return_value='owned-id'), patch.object(net.subprocess, 'call', return_value=19) as start, patch.object(net.subprocess, 'run') as commands:
            self.assertEqual(net.main(), 19)
            start.assert_called_once()
            self.assertIn('--wait', start.call_args.args[0])
            self.assertIn('logs', commands.call_args_list[0].args[0])
            self.assertEqual(commands.call_args_list[1].args[0][-4:], ['down', '-v', '--rmi', 'local'])
            self.assertEqual(commands.call_args_list[2].args[0], ['docker', 'network', 'rm', 'owned-id'])
        print('Verified: failed provisioning or migration startup cannot produce a test pass and still cleans owned fixtures.')

    def test_custom_client_receives_generated_network_and_failure_still_cleans(self):
        with patch('sys.argv', ['test-network.py', '--subnet', '10.253.62.0/24', '--command', 'python', 'probe.py']), patch.object(net, 'inventory', return_value=([], [])), patch.object(net, 'run', return_value='owned-id'), patch.object(net.subprocess, 'call', return_value=9) as child, patch.object(net.subprocess, 'run') as cleanup:
            self.assertEqual(net.main(), 9)
            self.assertEqual(child.call_args.args[0], ['python', 'probe.py'])
            env = child.call_args.kwargs['env']
            self.assertEqual(env['AGENTBOARD_TEST_NETWORK'], env['COMPOSE_PROJECT_NAME'] + '-network')
            self.assertEqual(cleanup.call_count, 2)
            self.assertEqual(cleanup.call_args_list[0].args[0][-4:], ['down', '-v', '--rmi', 'local'])
        print('Verified: custom smoke clients share the generated project/network and failure cleanup.')


if __name__ == '__main__': unittest.main()
