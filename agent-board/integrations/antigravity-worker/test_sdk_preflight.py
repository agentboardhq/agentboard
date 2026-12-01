"""Validate the installed SDK configuration without constructing a real Agent/model."""
import asyncio
import contextlib
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from antigravity_worker import child


class SdkPreflight(unittest.TestCase):
    def test_real_sdk_config_supports_scoped_execute_and_readonly_planning(self):
        from google import antigravity
        from google.antigravity import types
        captured = []

        class NoModelAgent:
            def __init__(self, cfg):
                captured.append(cfg)
                self.conversation = None

            async def __aenter__(self): return self
            async def __aexit__(self, *args): pass
            async def chat(self, prompt):
                self.prompt = prompt
                return SimpleNamespace(stop_reason=types.StopReason.UNSPECIFIED)

        async def final(response, conversation):
            return '{"outcome":"clarification","question":"Which label?"}'

        async def planned(response, conversation):
            return '{"paths":["src/a.txt"]}'

        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'workspace').mkdir()
            job = dict(task_outcomes=True, task_paths=['src/'], scope_planning=False,
                workspace=str(root / 'workspace'), state=str(root / 'private'),
                model_path=str(root / 'fixture.litertlm'), authorization='fixture only',
                mode='execute', execution_profile='development', message=dict(authorized_task={'id': 7}))
            wire = io.StringIO()
            with patch.object(antigravity, 'Agent', NoModelAgent), patch.object(child, 'WIRE', wire):
                with patch.object(child, 'final_answer', final): asyncio.run(child.run(job))
                job.update(mode='review', scope_planning=True)
                with patch.object(child, 'final_answer', planned): asyncio.run(child.run(job))
        self.assertEqual(len(captured), 2)
        self.assertEqual(set(captured[0].capabilities.enabled_tools),
                         {types.BuiltinTools.LIST_DIR, types.BuiltinTools.VIEW_FILE,
                          types.BuiltinTools.CREATE_FILE, types.BuiltinTools.EDIT_FILE})
        self.assertEqual(set(captured[1].capabilities.enabled_tools),
                         {types.BuiltinTools.LIST_DIR, types.BuiltinTools.VIEW_FILE})
        self.assertEqual(captured[0].backend.value, 'gpu')
        self.assertEqual(captured[0].cache_dir, ':nocache')
        events = [json.loads(line) for line in wire.getvalue().splitlines()]
        self.assertEqual(sum(event['event'] == 'completed' for event in events), 2)
        self.assertEqual(json.loads(next(event['text'] for event in events if event['event'] == 'answer'))['outcome'], 'clarification')
        print('Verified: installed SDK accepts GPU configuration, scoped tools and task outcomes without model execution.')

    def test_report_recovery_denies_tools_preserves_budget_and_never_retries_twice(self):
        from google import antigravity
        from google.antigravity import types, hooks
        for repaired in ('{"outcome":"uncertain","question":"Needs review"}', 'still malformed'):
            captured, calls, decisions = [], [], []
            class FakeAgent:
                def __init__(self, cfg):
                    captured.append(cfg)
                    self.cfg, self.conversation = cfg, None
                async def __aenter__(self): return self
                async def __aexit__(self, *args): pass
                async def chat(self, prompt):
                    calls.append(prompt)
                    gate = next(h for h in self.cfg.hooks if isinstance(h, hooks.PreToolCallDecideHook))
                    for name in ('create_file', 'view_file'):
                        decision = await gate.run(None, SimpleNamespace(id='fixture', name=name,
                            args={'path': str(root / 'src/a.txt')}))
                        decisions.append(decision.allow)
                    return SimpleNamespace(stop_reason=types.StopReason.UNSPECIFIED)
            async def final(response, conversation):
                return 'Edited the document.' if len(calls) == 1 else repaired
            with tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                job = dict(task_outcomes=True, task_paths=['src/'], workspace=str(root),
                    state=str(root / 'private'), model_path=str(root / 'fixture.litertlm'),
                    authorization='fixture only', mode='execute', execution_profile='development',
                    message=dict(authorized_task={'id': 7}))
                wire = io.StringIO()
                with patch.object(antigravity, 'Agent', FakeAgent), patch.object(child, 'WIRE', wire), patch.object(child, 'final_answer', final):
                    if repaired == 'still malformed':
                        with self.assertRaises(ValueError): asyncio.run(child.run(job))
                    else: asyncio.run(child.run(job))
            self.assertEqual(len(captured), 1)
            self.assertEqual(len(calls), 2)
            self.assertEqual(decisions, [True, True, False, False])
            self.assertEqual(captured[0].budget_config.scope, types.BudgetScope.LIFETIME)
            self.assertEqual(captured[0].budget_config.max_model_calls, 64)
            events = [json.loads(line) for line in wire.getvalue().splitlines()]
            answers = [e for e in events if e['event'] == 'answer']
            self.assertEqual(len(answers), int(repaired != 'still malformed'))
        print('Verified: one report recovery uses the same lifetime budget, denies reads/writes and fails closed on a second malformed reply.')


if __name__ == '__main__': unittest.main()
