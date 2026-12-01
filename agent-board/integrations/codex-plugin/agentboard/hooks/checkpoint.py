"""Persist only lifecycle metadata; never inject board prose into developer context."""
import hashlib
import json
import os
from pathlib import Path
import sys
import time


def main():
    payload = json.loads(sys.stdin.read(65536))
    root = os.environ.get('PLUGIN_DATA')
    session = payload.get('session_id')
    event = payload.get('hook_event_name')
    if not root or not isinstance(session, str) or event not in ('SessionStart', 'Stop', 'SessionEnd'):
        print('{}')
        return
    directory = Path(root)/'checkpoints'
    directory.mkdir(parents=True, exist_ok=True)
    name = hashlib.sha256(session.encode()).hexdigest()
    target = directory/(name+'.json')
    pending = directory/(name+f'.{os.getpid()}.tmp')
    pending.write_text(json.dumps({'session_id': session, 'event': event, 'observed_at': time.time()}), encoding='utf-8')
    pending.replace(target)
    # Stop never blocks or requests another turn; lifecycle hooks are not a wake-up scheduler.
    print('{}')


if __name__ == '__main__':
    main()
