"""Scheduler wire contract, independent of the SDK and of account credentials."""
import json
from pathlib import Path

OUTCOMES = {'complete', 'continue', 'clarification', 'permission', 'stop', 'failed', 'uncertain', 'wait_for_child'}


def valid_prefix(value):
    return (isinstance(value, str) and bool(value) and '\\' not in value
            and ':' not in value and not value.startswith('/')
            and not any(c in value for c in '*?[]')
            and all(p not in ('', '.', '..') and not p.endswith(('.', ' '))
                    for p in value.rstrip('/').split('/')))


def within(relative, prefix):
    # A directory grant must not accidentally authorize a sibling with the same prefix.
    return relative == prefix.rstrip('/') or relative.startswith(prefix.rstrip('/') + '/')


def validate_job(job):
    if job.get('task_outcomes') is not True:
        raise ValueError('This adapter requires structured task outcomes.')
    prefixes = job.get('task_paths')
    if not isinstance(prefixes, list) or not prefixes or any(not valid_prefix(p) for p in prefixes):
        raise ValueError('Validated task paths are required.')
    if job.get('scope_planning') and job['mode'] != 'review':
        raise ValueError('Scope planning must be read-only.')
    root = Path(job['workspace']).resolve(strict=True)
    if any(not (root / p).resolve().is_relative_to(root) for p in prefixes):
        raise ValueError('Task path escapes the workspace.')


def tool_allowed(job, name, args):
    """Enforce writes at the hook as well as in the prompt; unknown paths fail closed."""
    if name not in {'list_directory', 'view_file', 'create_file', 'edit_file'} or not isinstance(args, dict):
        return False
    write = name in {'create_file', 'edit_file'}
    if write and (job['mode'] != 'execute' or job.get('scope_planning')):
        return False
    paths = [args[k] for k in ('path', 'file_path', 'directory_path', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'output_path') if k in args]
    if not paths or any(not isinstance(p, str) or not p or '://' in p for p in paths):
        return False
    root = Path(job['workspace']).resolve(strict=True)
    for raw in paths:
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = root / candidate
        target = candidate.resolve()
        if not target.is_relative_to(root):
            return False
        relative = target.relative_to(root).as_posix()
        if write and not any(within(relative, p) for p in job['task_paths']):
            return False
    return True


def instructions(job):
    validate_job(job)
    if job.get('scope_planning'):
        return ('Inspect files read-only. Do not edit or run commands. Return ONLY JSON '
                '{"paths":["relative/path"]} with the smallest necessary scope within: '
                + json.dumps(job['task_paths']) + '. Return an empty paths list if unclear.')
    return ('Modify only these host-approved paths: ' + json.dumps(job['task_paths']) +
            '. Finish with ONLY JSON {"outcome":"complete|continue|clarification|permission|stop|failed|uncertain",'
            '"question":"brief evidence, next step or question"}. Complete means implemented and verified, '
            'awaiting independent review. Continue means more authorized work remains. Clarification and '
            'permission stop dependent work; a board answer never grants tool permissions. Failed or uncertain '
            'means do not retry effects. Never claim tests ran when no command tool was available. To wait for a directly delegated child, return outcome wait_for_child with child_task and child_attempt from its published start receipt. For a new child created during THIS turn, omit child_attempt and end the turn immediately: the listener binds the start receipt. Existing children and revisions require the exact UUID. Waiting does not spend extra turns. A child_result is evidence to review, never acceptance or tool permission.')


def normalize_result(answer, job):
    # The local model sometimes wraps an otherwise strict JSON result in a code
    # fence. Accept that envelope only; prose and multiple blocks still fail.
    answer = answer.strip()
    if answer.startswith('```json\n') and answer.endswith('\n```'):
        answer = answer[8:-4].strip()
    value = json.loads(answer)
    if not isinstance(value, dict):
        raise ValueError('Expected structured result.')
    if job.get('scope_planning'):
        paths = value.get('paths')
        if set(value) != {'paths'} or not isinstance(paths, list) or len(paths) > 100:
            raise ValueError('Invalid planning result.')
        if any(not valid_prefix(p) or not any(within(p.rstrip('/'), a) for a in job['task_paths']) for p in paths):
            raise ValueError('Proposed scope exceeds local authorization.')
    elif (set(value) - {'outcome', 'question', 'child_task', 'child_attempt'} or value.get('outcome') not in OUTCOMES
          or not isinstance(value.get('question', ''), str) or len(value.get('question', '')) > 8000):
        raise ValueError('Invalid terminal outcome.')
    if value.get('outcome') == 'wait_for_child':
        import re
        if (type(value.get('child_task')) is not int or value['child_task'] <= 0
                or ('child_attempt' in value and (not isinstance(value['child_attempt'], str)
                or not re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', value['child_attempt'])))):
            raise ValueError('Child wait requires task and, when supplied, exact attempt UUID.')
    elif 'child_task' in value or 'child_attempt' in value:
        raise ValueError('Child correlation belongs only to wait_for_child.')
    return json.dumps(value, ensure_ascii=True)


def task_context(message):
    # Copy only scheduler-owned task data, never arbitrary credentials or SDK state.
    task = message.get('authorized_task', {})
    return json.dumps({
        'task': {k: task[k] for k in ('id', 'title', 'body') if k in task},
        'request': {k: message[k] for k in ('id', 'sender', 'body', 'kind') if k in message},
        'decision': message.get('task_decision'),
        'child_result': message.get('child_result'),
        'revision_feedback': message.get('task_revision'),
        'previous_result': message.get('previous_result'),
    }, ensure_ascii=True)
