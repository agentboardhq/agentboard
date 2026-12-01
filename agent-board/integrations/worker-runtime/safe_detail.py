"""Bounded projections of untrusted runtime events, shared by writer and reader."""
import re
import json

LIMIT = 16000
SECRET = re.compile(r'(?i)(authorization|cookie|password|passwd|secret|token|api[_-]?key|credential|private[_-]?key|environment|^env$)')
PRIVATE = re.compile(r'(?i)reasoning|chain.?of.?thought|analysis')


def private_event(value):
    return isinstance(value, dict) and bool(PRIVATE.search(str(value.get('type', ''))) or
                                            PRIVATE.search(str(value.get('channel', ''))))


def sensitive_operation(item):
    operation = json.dumps({k: item[k] for k in ('command', 'arguments', 'tool') if k in item})
    return bool(re.search(r'(?i)(?:\.env\b|credentials?\b|auth\.json|config\.(?:toml|json)|printenv\b|\benv:|\bos\.environ\b|\bprocess\.env\b|\bgetenv\s*\(|Get-ChildItem\s+Env|(?:^|[\s";])env(?:[\s";]|$))', operation))


def text(value, limit=LIMIT):
    value = str(value)
    if value.lstrip().startswith(('{', '[')):
        try: value = json.dumps(safe(json.loads(value)), ensure_ascii=False)
        except (ValueError, RecursionError): pass
    # Terminal control sequences must never disguise a secret or rewrite displayed output.
    value = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', value)
    value = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', value)
    value = re.sub(r'-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)', '[REDACTED KEY]', value)
    value = re.sub(r'(?i)\b(Bearer|Basic)\s+[^\s,;"\']+', r'\1 [REDACTED]', value)
    value = re.sub(r'(?im)\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:[^\r\n]*', '[REDACTED HEADER]', value)
    value = re.sub(r'(?i)(?:\$env:|\$)([\w]+)\s*=\s*(?:"[^"\n]*"|\'[^\'\n]*\'|[^\s;]+)', '[REDACTED ASSIGNMENT]', value)
    value = re.sub(r'(?i)(https?://)[^\s/@]+:[^\s/@]+@', r'\1[REDACTED]@', value)
    value = re.sub(r'(?i)(\b(?:[\w-]*(?:token|secret|password|passwd|api[_-]?key|credential|private[_-]?key)[\w-]*)["\']?\s*(?:=|:|\s)\s*)(?:"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'|[^\s,;&]+)', r'\1[REDACTED]', value)
    # Environment assignments may carry arbitrary secrets without recognizable key names.
    value = re.sub(r'\b[A-Z][A-Z0-9_]{2,}=(?:"[^"\n]*"|\'[^\'\n]*\'|[^\s;]+)', '[REDACTED ENV]', value)
    value = re.sub(r'\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)', '[REDACTED]', value)
    return value[:limit] + ('\n[truncated]' if len(value) > limit else '')


def safe(value, depth=0, budget=None):
    if budget is None: budget = [256]
    budget[0] -= 1
    if budget[0] < 0: return '[node limit]'
    if depth > 6: return '[depth limit]'
    if isinstance(value, dict):
        if private_event(value): return '[private event omitted]'
        result = {text(k, 100): '[REDACTED]' if SECRET.search(str(k)) and not
                  (k in ('inputTokens', 'outputTokens', 'cacheReadTokens') and type(v) in (int, float)) else safe(v, depth+1, budget)
                  for k, v in list(value.items())[:60] if not PRIVATE.search(str(k))}
        if len(value) > 60: result['truncated'] = True
        return result
    if isinstance(value, list):
        result = [safe(v, depth+1, budget) for v in value[:60]]
        if len(value) > 60: result.append('[truncated]')
        return result
    if isinstance(value, str):
        if value.lstrip().startswith(('{', '[')):
            try: return safe(json.loads(value), depth+1, budget)
            except (ValueError, RecursionError): pass
        return text(value)
    if value is None or isinstance(value, (int, float, bool)): return value
    return text(value)


def activity(item, event, at):
    if not isinstance(item, dict): return None
    kind = item.get('type')
    if private_event(item): return None
    if kind not in ('agentMessage', 'commandExecution', 'mcpToolCall', 'dynamicToolCall', 'fileChange', 'webSearch'):
        return None
    fields = ('id', 'command', 'arguments', 'tool', 'server', 'status', 'exitCode',
              'aggregatedOutput', 'stdout', 'stderr', 'result', 'error', 'durationMs', 'text',
              'summary', 'truncated', 'notice', 'changes', 'query')
    detail = {key: item[key] for key in fields if key in item}
    # Suppress credential/config/environment inspection as a whole: its output can contain
    # unlabeled values that no pattern-based redactor could recognize.
    detail = {'id': text(item.get('id', ''), 100), 'status': text(item.get('status','unknown')), 'notice': 'Sensitive operation details withheld.'} if sensitive_operation(item) else safe(detail)
    # A single event must not multiply the per-string limit through nested tool results.
    if len(json.dumps(detail)) > 48000:
        # Leave room for JSON escaping of the summary itself, keeping a 60-event record
        # below the reader's four-megabyte cap even for quote-heavy tool results.
        detail = {'summary': text(json.dumps(detail), 12000), 'truncated': True}
    return dict(kind=kind, event=text(event, 80), at=at if isinstance(at, (int, float)) else None, detail=detail)


def run_record(value):
    if not isinstance(value, dict) or private_event(value): return None
    fields = ('attempt', 'source', 'sender', 'request', 'task', 'label', 'status', 'answer',
              'started_at', 'updated_at', 'ended_at', 'meta', 'scope', 'mode', 'thread', 'turn', 'host', 'items_truncated', 'task_snapshot')
    record = safe({key: value[key] for key in fields if key in value})
    record['answer'] = text(value.get('answer', ''), 64000)
    record['items'] = []
    items = value.get('items') if isinstance(value.get('items'), list) else []
    for entry in items[-60:]:
        if not isinstance(entry, dict): continue
        if not isinstance(entry.get('detail', {}), dict): continue
        projected = activity(dict(entry.get('detail', {}), type=entry.get('kind')), entry.get('event'), entry.get('at'))
        if projected: record['items'].append(projected)
    if len(items) > 60: record['items_truncated'] = True
    return record
