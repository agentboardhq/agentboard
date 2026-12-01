"""Explicit local runtime binding; no listener, CLI, dynamic plugin loading or auto-start."""
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import urllib.error
import urllib.parse
import urllib.request
import uuid

from runtime import Principal, Permit, Refused, Runtime, Secret


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Refused('board-redirect-refused')


class FileSecrets:
    """Operator-supplied alias-to-file map. Paths never come from board/request content.

    Protect these files with owner-only ACLs on Windows; POSIX mode is checked here too.
    Re-reading supports rotation without retaining stale secrets in the runtime database.
    """
    def __init__(self, files):
        self.files = {}
        for alias, path in files.items():
            if not re.fullmatch(r'[a-z][a-z0-9-]{0,79}', alias) or not Path(path).is_absolute():
                raise Refused('invalid-secret-mapping')
            self.files[alias] = Path(path)

    def __call__(self, alias):
        try:
            path = self.files[alias]
            if path.is_symlink() or not path.is_file(): raise ValueError()
            with path.open('rb') as stream:
                info = os.fstat(stream.fileno())
                if os.name != 'nt' and (info.st_uid != os.getuid() or info.st_mode & 0o077):
                    raise ValueError()
                raw = stream.read(8193)
            if len(raw) > 8192: raise ValueError()
            value = raw.decode('utf-8').rstrip('\r\n')
            if not value or any(ord(c) < 32 for c in value): raise ValueError()
            return Secret(value)
        except Exception:
            raise Refused('credential-unavailable') from None


class BoardClient:
    def __init__(self, origin, token_loader, *, ca_file=None, test_http=False):
        parsed = urllib.parse.urlsplit(origin)
        if (parsed.scheme != 'https' and not (test_http and parsed.scheme == 'http')) or not parsed.hostname \
                or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('', '/'):
            raise Refused('invalid-board-origin')
        self.origin, self.token_loader = origin.rstrip('/'), token_loader
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
            urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=ca_file)))

    def request(self, path, method='GET', body=None):
        # Only trusted host code calls this method. A leading slash cannot replace the pinned origin.
        if not path.startswith('/api/v1/') or '?' in path or '#' in path:
            raise Refused('invalid-board-path')
        try:
            token = self.token_loader()
            if not isinstance(token, Secret) or not token.value or any(ord(c) < 32 for c in token.value):
                raise ValueError()
            request = urllib.request.Request(self.origin + path,
                data=None if body is None else json.dumps(body, allow_nan=False).encode(), method=method,
                headers={'Authorization': 'Bearer ' + token.value, 'Content-Type': 'application/json', 'Accept': 'application/json'})
            with self.opener.open(request, timeout=15) as response:
                raw = response.read(1048577)
                if len(raw) > 1048576: raise ValueError()
                return None if not raw else json.loads(raw)
        except Exception:
            # HTTP bodies and urllib errors can echo tokens, URLs and private source content.
            raise Refused('board-request-failed') from None

    def identity(self, expected_agent):
        identity = self.request('/api/v1/whoami')
        if not isinstance(identity, dict) or identity.get('agentId') != expected_agent \
                or identity.get('isAdmin') is not False or identity.get('pending', False) \
                or identity.get('delegation') is not None:
            raise Refused('board-identity-mismatch')
        return Principal(expected_agent)


@dataclass(frozen=True)
class Binding:
    connection: str
    provider: str
    tenant: str
    project: str
    bridge: str
    credential_ref: str
    adapter: str
    agent: str

    def digest(self):
        if str(uuid.UUID(self.connection)) != self.connection:
            raise Refused('invalid-connection-id')
        fields = (self.provider, self.tenant, self.project, self.bridge, self.credential_ref)
        if any(not v or any(ord(c) < 32 for c in v) for v in fields):
            raise Refused('invalid-binding')
        return hashlib.sha256('\n'.join(('agentboard-connection-v1', self.connection, *fields)).encode()).hexdigest()


class BoardAuthority:
    def __init__(self, client, binding, adapters, operator=None):
        self.client, self.binding, self.operator = client, binding, operator
        self.digest = binding.digest()
        self.adapters = dict(adapters)
        adapter = self.adapters.get(binding.adapter)
        if adapter is None or getattr(adapter, 'provider', None) != binding.provider:
            raise Refused('adapter-binding-mismatch')
        client.identity(binding.agent)

    def check(self, actor, connection, action, resource):
        b = self.binding
        if actor.agent != b.agent or connection != b.connection:
            raise Refused('identity-or-connection-mismatch')
        self.client.identity(b.agent)
        result = self.client.request('/api/v1/connection-access/' + b.connection + '/runtime-policy', 'POST',
                                     {'action': action, 'resource': resource, 'bindingHash': self.digest})
        if not isinstance(result, dict) or result.get('protocolVersion') != 1 \
                or result.get('agentId') != actor.agent or result.get('configurationAllows') is not True \
                or result.get('bindingHash') != self.digest \
                or result.get('executionAuthority') != 'local-adapter-required':
            raise Refused('board-policy-denied')
        adapter = self.adapters.get(b.adapter)
        if adapter is None or getattr(adapter, 'provider', None) != b.provider or action not in adapter.actions:
            raise Refused('unsupported-operation')
        # This first host binding always requires explicit operator approval for writes.
        # Neither an agent role nor a configured read/create grant may turn it off.
        return Permit(b.adapter, b.credential_ref, True)

    def can_approve(self, reviewer, operation):
        if self.operator is None or reviewer.agent != '@workspace' or operation.agent != self.binding.agent \
                or operation.connection != self.binding.connection:
            return False
        try:
            identity = self.operator.request('/api/v1/whoami')
            return identity.get('isAdmin') is True and identity.get('agentId') is None
        except Exception:
            return False


class BoardHost:
    """A local, single-agent connection host. All methods are trusted local calls.

    No method accepts an arbitrary initiating agent. A future multi-user HTTP/MCP facade
    needs its own admission boundary and must not expose the operator's approve method.
    """
    def __init__(self, state_path, client, binding, adapters, secrets, *, operator=None):
        self.binding = binding
        self.authority = BoardAuthority(client, binding, adapters, operator)
        self.runtime = Runtime(state_path, self.authority, adapters, secrets)

    def actor(self):
        return self.authority.client.identity(self.binding.agent)

    def enqueue(self, request_id, action, resource, payload):
        return self.runtime.enqueue(self.actor(), request_id, self.binding.connection, action, resource, payload)

    def preview(self, operation_id):
        return self.runtime.preview(self.actor(), operation_id)

    def approve(self, operation_id, expected_fingerprint):
        self.runtime.approve(Principal('@workspace'), operation_id, expected_fingerprint)

    def status(self, operation_id):
        return self.runtime.status(self.actor(), operation_id)

    def dispatch_one(self):
        return self.runtime.dispatch_one()

    def close(self):
        self.runtime.close()
