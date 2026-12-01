import json
import unittest
from safe_detail import activity, run_record, safe, text


class SafeDetailTests(unittest.TestCase):
    def test_credentials_are_redacted_in_nested_arguments_commands_and_outputs(self):
        examples = [
            {'environment': {'CUSTOM_VALUE': 'fixture-secret'}},
            {'arguments': '{"apiKey":"fixture-secret","path":"README.md"}'},
            {'result': {'Authorization': 'fixture-secret', 'cookie': 'fixture-secret'}},
            'curl --password "fixture-secret" https://example.test',
            'Authorization: Bearer fixture-secret\r\nordinary output',
            'Cookie: session=fixture-secret; theme=light',
            '$env:CUSTOM_VALUE="fixture-secret"; Write-Output done',
            '$custom="fixture-secret"; Write-Output done',
            'CUSTOM_VALUE=fixture-secret python tool.py',
            'https://user:fixture-secret@example.test/path?access_token=fixture-secret',
            '-----BEGIN PRIVATE KEY-----\nfixture-secret\n-----END PRIVATE KEY-----',
            '{"private_key":"fixture-secret","environment":{"CUSTOM":"fixture-secret"}}',
            'password="escaped \\" fixture-secret"',
            'token=\x1b[31mfixture-secret\x1b[0m',
        ]
        for example in examples:
            with self.subTest(example=repr(example)):
                self.assertNotIn('fixture-secret', json.dumps(safe(example)))
                if isinstance(example, str): self.assertNotIn('fixture-secret', text(example))
        self.assertEqual(safe({'inputTokens': 12, 'outputTokens': 3, 'accessToken': 'fixture-secret'}),
                         {'inputTokens': 12, 'outputTokens': 3, 'accessToken': '[REDACTED]'})
        print('Verified: nested credentials, headers, environment values, URL auth, escaped quotes and terminal escapes are redacted; known numeric usage remains readable.')

    def test_private_reasoning_never_becomes_visible_activity_or_nested_results(self):
        for item in ({'type': 'reasoning', 'text': 'private-thought'},
                     {'type': 'agentMessage', 'channel': 'analysis', 'text': 'private-thought'},
                     {'type': 'agentMessage', 'channel': 'reasoning', 'text': 'private-thought'}):
            self.assertIsNone(activity(item, 'completed', 1))
        nested = safe({'result': [{'type': 'reasoning', 'text': 'private-thought'}],
                       'chain_of_thought': 'private-thought', 'analysis': 'private-thought', 'reasoningTokens': 55})
        self.assertNotIn('private-thought', json.dumps(nested))
        self.assertNotIn('reasoningTokens', nested)
        print('Verified: private reasoning events, analysis channels and nested reasoning fields are omitted.')

    def test_sensitive_operations_withhold_unlabeled_results_and_bounds_are_explicit(self):
        for command in ('cat .env', 'Get-Content auth.json', 'cat config.toml', 'printenv', 'Get-ChildItem Env:'):
            event = activity({'type': 'commandExecution', 'command': command, 'aggregatedOutput': 'opaque-secret'}, 'completed', 1)
            self.assertNotIn('opaque-secret', json.dumps(event))
            self.assertIn('withheld', event['detail']['notice'])
        event = activity({'type': 'mcpToolCall', 'result': ['x'*20000]*60}, 'completed', 1)
        self.assertLess(len(json.dumps(event)), 51000)
        self.assertTrue(event['detail']['truncated'])
        record = run_record({'answer': 'x'*70000, 'items': [event]*65, 'unrecognized': 'must-not-persist'})
        self.assertEqual(len(record['items']), 60)
        self.assertTrue(record['items_truncated'])
        self.assertTrue(record['answer'].endswith('[truncated]'))
        self.assertNotIn('unrecognized', record)
        self.assertIn('[depth limit]', json.dumps(safe([[[[[[[['deep']]]]]]]])))
        print('Verified: sensitive operation results are withheld; field, event, nesting and run limits expose truncation.')

    def test_empty_output_is_distinct_from_missing_output(self):
        empty = activity({'type': 'commandExecution', 'stdout': '', 'exitCode': 0}, 'completed', 1)
        absent = activity({'type': 'commandExecution'}, 'started', 1)
        self.assertEqual(empty['detail']['stdout'], '')
        self.assertNotIn('stdout', absent['detail'])
        self.assertEqual(empty['detail']['exitCode'], 0)
        print('Verified: empty output, absent output and a successful zero exit code remain distinct.')

    def test_environment_provider_and_language_reads_withhold_opaque_values(self):
        for command in ('Get-Content Env:CUSTOM_VALUE', 'ls Env:',
                        'python -c "print(os.environ)"',
                        'node -e "console.log(process.env)"',
                        'python -c "print(os.getenv(\'CUSTOM_VALUE\'))"'):
            with self.subTest(command=command):
                for item in (
                    {'type': 'commandExecution', 'command': command, 'stdout': 'opaque-fixture-value'},
                    {'type': 'mcpToolCall', 'arguments': {'command': command}, 'result': 'opaque-fixture-value'},
                ):
                    event = activity(item, 'completed', 1)
                    self.assertNotIn('opaque-fixture-value', json.dumps(event))
                    self.assertIn('withheld', event['detail']['notice'])
        print('Verified: recognizable shell-provider and language environment reads suppress opaque output in commands and tool arguments.')


if __name__ == '__main__': unittest.main()
