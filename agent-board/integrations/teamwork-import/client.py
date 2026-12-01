"""Read-only Teamwork acquisition foundation; does not yet publish or poll on a schedule."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request
import uuid

class ImportError(ValueError):
    pass

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ImportError("Redirect refused; credentials stay at the configured origin")

def origin_url(value):
    parsed = urllib.parse.urlsplit(value)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('', '/'):
        raise ImportError('Teamwork origin must be an HTTPS origin without path or credentials')
    return value.rstrip('/')

def positive_id(value):
    if isinstance(value, bool) or not str(value).isdigit() or int(value) <= 0:
        raise ImportError('Expected a positive source ID')
    return int(value)

def client_task_id(origin, task_id):
    # Tenant identity prevents task 42 from colliding with another Teamwork site's task 42.
    return str(uuid.uuid5(uuid.NAMESPACE_URL, origin_url(origin) + '/tasks/' + str(positive_id(task_id))))

class Client:
    def __init__(self, origin, api_key, project_ids):
        self.origin = origin_url(origin)
        self.projects = frozenset(positive_id(p) for p in project_ids)
        if not self.projects or not api_key or '\n' in api_key or '\r' in api_key:
            raise ImportError('A private credential and explicit non-empty project allowlist are required')
        self.authorization = 'Basic ' + base64.b64encode((api_key + ':x').encode()).decode()
        self.opener = urllib.request.build_opener(NoRedirect())

    def page(self, number):
        query = urllib.parse.urlencode({'projectIds': ','.join(map(str, sorted(self.projects))),
            'page': number, 'pageSize': 100, 'include': 'tasklists,milestones,users', 'taskFilter': 'all'})
        request = urllib.request.Request(self.origin + '/projects/api/v3/tasks.json?' + query,
            headers={'Authorization': self.authorization, 'Accept': 'application/json'}, method='GET')
        try:
            with self.opener.open(request, timeout=30) as response:
                raw = response.read(10 * 1024 * 1024 + 1)
        except urllib.error.HTTPError as error:
            # Do not log response bodies: they may echo credentials or private upstream content.
            if error.code == 429:
                raise ImportError('Teamwork rate limited this poll; retry later without advancing a checkpoint') from None
            raise ImportError('Teamwork request failed with HTTP ' + str(error.code)) from None
        except urllib.error.URLError:
            raise ImportError('Teamwork connection failed; verify network and TLS configuration') from None
        if len(raw) > 10 * 1024 * 1024:
            raise ImportError('Teamwork page exceeds the response limit')
        try:
            return json.loads(raw)
        except (ValueError, UnicodeError):
            raise ImportError('Teamwork returned invalid JSON') from None

    def snapshot(self, max_pages=1000):
        rows = {}; seen = set(); private_count = 0
        for number in range(1, max_pages + 1):
            page = self.page(number)
            if not isinstance(page, dict) or not isinstance(page.get('meta'), dict):
                raise ImportError('Invalid Teamwork page envelope; no complete snapshot available')
            paging = page['meta'].get('page', {})
            if not isinstance(paging, dict):
                raise ImportError('Invalid Teamwork pagination')
            tasks = page.get('tasks')
            if not isinstance(tasks, list) or type(paging.get('hasMore')) is not bool or type(paging.get('pageOffset')) is not int or paging['pageOffset'] != number - 1:
                raise ImportError('Incomplete or repeated Teamwork page; no complete snapshot available')
            included = page.get('included', {})
            if not isinstance(included, dict) or any(not isinstance(included.get(k, {}), dict) for k in ('tasklists', 'milestones', 'users')):
                raise ImportError('Invalid Teamwork included records')
            lists = included.get('tasklists', {})
            for task in tasks:
                if not isinstance(task, dict):
                    raise ImportError('Invalid Teamwork task record')
                task_id = positive_id(task.get('id'))
                # Pagination is not an upstream transaction. A later private copy must invalidate an
                # earlier public copy instead of leaving that earlier payload available for publication.
                if task_id in seen:
                    raise ImportError('A task repeated across pages; retry a complete snapshot')
                seen.add(task_id)
                tasklist = lists.get(str(task.get('tasklistId')), {})
                if not isinstance(tasklist, dict):
                    raise ImportError('Invalid Teamwork tasklist record')
                project = positive_id(task.get('projectId', tasklist.get('projectId')))
                if project not in self.projects:
                    raise ImportError('Upstream returned a task outside the approved project allowlist')
                if task.get('isPrivate') is not False:
                    # Missing privacy is unknown, not public. Keep restricted facts off a shared board.
                    private_count += 1
                    continue
                rows[task_id] = {'clientTaskId': client_task_id(self.origin, task_id),
                    'task': task, 'tasklist': tasklist,
                    'milestone': included.get('milestones', {}).get(str(tasklist.get('milestoneId'))),
                    'users': included.get('users', {})}
            if not paging['hasMore']:
                return {'tasks': list(rows.values()), 'privateOrUnknownSkipped': private_count}
            if not tasks:
                raise ImportError('An empty page claims more results; retry instead of truncating')
        raise ImportError('Page budget reached; no complete snapshot available')

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True, help='Private JSON: origin, apiKey, projectIds')
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text(encoding='utf-8-sig'))
        snapshot = Client(config['origin'], config['apiKey'], config['projectIds']).snapshot()
        digest = hashlib.sha256(json.dumps(snapshot, sort_keys=True).encode()).hexdigest()
        print(json.dumps({'mode': 'read-only-preflight', 'publicTasks': len(snapshot['tasks']),
            'privateOrUnknownSkipped': snapshot['privateOrUnknownSkipped'], 'sha256': digest}))
    except (ImportError, KeyError, OSError, ValueError):
        raise SystemExit('Preflight failed; verify private configuration, allowlist, credentials and upstream pagination. No board writes made.')
