"""Exercise the production strategy override without loading a native GPU model."""
import ast
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import patch


class NativeDiagnosticsTests(unittest.TestCase):
    def test_sdk_silence_is_overridden_with_error_only_for_both_profiles(self):
        # Extract the real nested override so this boundary test needs neither
        # the SDK nor a model and still catches changes in initialization order.
        source = Path(__file__).resolve().parents[1] / 'antigravity-worker/antigravity_worker/child.py'
        tree = ast.parse(source.read_text(encoding='utf-8'))
        node = next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == 'BoundedConfig')
        module = ast.fix_missing_locations(ast.Module(body=[node], type_ignores=[]))
        for development in (False, True):
            with self.subTest(development=development):
                calls = []
                native = SimpleNamespace(LogSeverity=SimpleNamespace(ERROR='ERROR'),
                                         set_min_log_severity=calls.append)

                class SDKConfig:
                    def create_strategy(self, **kwargs):
                        calls.append('SILENT')
                        return SimpleNamespace()

                namespace = dict(LiteRTAgentConfig=SDKConfig, development=development,
                                 budget={'per_call_output': 8192 if development else 1024})
                with patch.dict(sys.modules, {'litert_lm': native}):
                    exec(compile(module, str(source), 'exec'), namespace)
                    strategy = namespace['BoundedConfig']().create_strategy()
                self.assertEqual(calls, ['SILENT', 'ERROR'])
                self.assertEqual(strategy._max_kv_cache_tokens, 32768 if development else 16384)
                self.assertEqual(strategy._max_output_tokens, 8192 if development else 1024)
        print('Verified: native ERROR/FATAL diagnostics survive SDK initialization without verbose logging or changed budgets')


if __name__ == '__main__':
    unittest.main()
