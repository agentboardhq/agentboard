"""Test peer only: no Codex or model invocation."""
import json
import sys
import time

def send(value):
    print(json.dumps(value), flush=True)

for line in sys.stdin:
    request = json.loads(line)
    method = request.get('method')
    if 'id' not in request:
        continue
    result = {}
    if method == 'account/read':
        result = {'account': {'type': 'chatgpt', 'email': 'fixture@example.invalid', 'planType': 'plus'}}
    elif method == 'account/rateLimits/read':
        result = {'ordinaryUsageAllowed': True, 'rateLimits': {
            'credits': {'hasCredits': False, 'unlimited': False},
            'primary': {'usedPercent': 0, 'windowDurationMins': 300, 'resetsAt': int(time.time()) + 300}}}
    elif method in ('thread/start', 'thread/resume'):
        assert request['params']['sandbox'] == 'read-only'
        assert request['params']['approvalPolicy'] == 'on-request'
        result = {'thread': {'id': 'test-thread'}}
    elif method == 'turn/start':
        assert request['params']['sandboxPolicy'] == {'type': 'readOnly'}
        send({'method': 'turn/completed', 'params': {'threadId': 'test-thread',
             'turn': {'id': 'test-turn', 'status': 'completed'}}})
        result = {'turn': {'id': 'test-turn'}}
    send({'id': request['id'], 'result': result})
