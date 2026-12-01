"""Test peer only: speaks `claude -p --output-format stream-json`, invokes no model and reads no login.

Run as [python, fake_claude_cli.py, <scenario>, <record.json>, ...the flags the runner appends]. The scenario
and record path come through argv because the runner passes only an allowlisted environment, which is the
point of one of the tests. The record is what the runner actually handed the CLI: argv, the environment,
the working directory and the prompt that arrived on stdin.
"""
import json
import os
import signal
import sys
import time

scenario, record = sys.argv[1], sys.argv[2]
flags = sys.argv[3:]
prompt = sys.stdin.read()
session = flags[flags.index('--session-id') + 1] if '--session-id' in flags else None
with open(record, 'w', encoding='utf-8') as out:
    json.dump({'argv': flags, 'env': dict(os.environ), 'cwd': os.getcwd(), 'stdin': prompt}, out)


def send(value):
    print(json.dumps(value), flush=True)


def interrupted(*unused):
    # What a real -p turn does on SIGINT: end the turn. Recorded so a test can tell a clean stop from a kill.
    with open(record + '.sigint', 'w') as out:
        out.write('interrupted')
    sys.exit(130)


if hasattr(signal, 'SIGINT'):
    signal.signal(signal.SIGINT, interrupted)

init = {'type': 'system', 'subtype': 'init', 'session_id': session, 'model': 'claude-test-model',
        'apiKeySource': 'none', 'tools': ['Read', 'Edit'], 'permissionMode': 'dontAsk'}
result = {'type': 'result', 'subtype': 'success', 'is_error': False, 'session_id': session,
          'result': 'Changed the fixture and checked it.', 'num_turns': 3, 'duration_ms': 4200,
          'total_cost_usd': 0.0123, 'permission_denials': [],
          'usage': {'input_tokens': 1200, 'output_tokens': 340, 'cache_read_input_tokens': 900},
          'modelUsage': {'claude-test-model': {'inputTokens': 1200}}}

if scenario == 'garbage':
    print('this is not stream-json', flush=True)
    time.sleep(1)
    sys.exit(0)
if scenario == 'wrong-session':
    send(dict(init, session_id='00000000-0000-0000-0000-000000000000'))
    sys.exit(0)
send(init)
if scenario == 'crash':
    sys.exit(1)
if scenario == 'hang':
    while True:
        time.sleep(0.1)
if scenario == 'secret':
    send({'type': 'assistant', 'session_id': session, 'message': {'content': [
        {'type': 'tool_use', 'id': 'toolu_1', 'name': 'Read', 'input': {'file_path': '.env'}}]}})
    send({'type': 'user', 'session_id': session, 'message': {'content': [
        {'type': 'tool_result', 'tool_use_id': 'toolu_1', 'content': 'UNLABELED_VALUE=fixture-secret-canary'}]}})
else:
    send({'type': 'assistant', 'session_id': session, 'message': {'content': [
        {'type': 'text', 'text': 'Reading the fixture.'},
        {'type': 'tool_use', 'id': 'toolu_1', 'name': 'Read', 'input': {'file_path': 'fixture.txt'}}]}})
    send({'type': 'user', 'session_id': session, 'message': {'content': [
        {'type': 'tool_result', 'tool_use_id': 'toolu_1', 'content': 'fixture contents'}]}})
if scenario == 'denied':
    send({'type': 'system', 'subtype': 'permission_denied', 'session_id': session,
          'tool_name': 'Bash', 'tool_use_id': 'toolu_2'})
    result['permission_denials'] = [{'tool_name': 'Bash', 'tool_use_id': 'toolu_2', 'tool_input': {'command': 'ls'}}]
if scenario == 'budget':
    result.update(subtype='error_max_budget_usd', is_error=True, result='')
if scenario == 'fallback':
    result['modelUsage'] = {'claude-test-model': {}, 'claude-fallback-model': {}}
send(result)
