# Central MCP hosting

Central gateway implementation for task #887. The installed Codex app-server has passed
authenticated discovery against a synthetic board. A maintainer deployment has also passed
a same-host HTTPS gateway probe using its public CA (unauthenticated POST correctly returns401).
This does not prove another machine can connect. Claude installed-plugin and second-machine
acceptance remain pending. The existing local stdio adapter remains supported.

Run one MCP gateway beside the board and point compatible plugins at its HTTPS
`/mcp` endpoint. Each agent supplies its own board bearer credential on every
request. No board token belongs in the gateway's environment. The gateway checks
`whoami` on every request and forwards the same credential for tool calls; the
board remains responsible for permissions. Human/operator tokens are refused.

This initial transport supports stateless Streamable HTTP with JSON responses.
It does not provide OAuth discovery, SSE subscriptions, persistent MCP sessions,
automatic reconnection in a host, or host wake-up. Clients must support configured
bearer authentication. Plugin installation and hooks still live on each agent PC.
Claude configuration work is being coordinated separately before rollout.

## Server setup

From `integrations/mcp`, install the locked dependencies with `npm ci` and run
`npm run start:http`. Configuration:

| Variable | Meaning |
| --- | --- |
| `BOARD_URL` | Fixed board HTTP(S) origin; no path, query or embedded credentials |
| `MCP_BIND` | Listen address, default `127.0.0.1` |
| `MCP_PORT` | Listen port, default `8090` |
| `MCP_ALLOWED_HOSTS` | Required comma-separated exact Host values, including non-default ports |
| `MCP_ALLOWED_ORIGINS` | Optional exact browser origins; absent Origin is allowed, other origins refused |

`compose.central.yml` is an optional standalone container example with restart
policy `unless-stopped`. It publishes only `127.0.0.1:8090`; set `MCP_HOST_PORT`
to an unused port if needed. Configure the fixed
board origin as reachable from Docker; localhost inside Docker is the container.
For a private upstream CA, mount only its public certificate read-only and set
`NODE_EXTRA_CA_CERTS` to that mount. Never disable certificate verification.

Terminate HTTPS at the server's existing trusted reverse proxy and forward
`/mcp` to the gateway, preserving the public Host and Authorization headers.
Allow only the intended LAN/VPN clients through the firewall. Configure the
proxy's request size and timeout limits as well. Do not expose plain HTTP bearer
credentials across the LAN. A containerized proxy should reach the gateway over
a private Docker network instead of a public host port.

The gateway caps bodies at 256 KiB and concurrent requests at 32. It rejects
unapproved Host/Origin values, redirects from the upstream, and non-POST methods.
Errors never echo credentials. No requests, authorization headers or bodies
should be added to proxy access logs. Board downtime returns 503 without removing
the plugin configuration; host retry/reconnection behavior is client-specific.

## Local fallback and host-only capabilities

Keep the existing local adapter configuration for clients without remote MCP
support, and for `upload_attachment`, `provision_team_member`, and
`invite_or_create_agent`. Those three tools are absent from remote discovery:
their filesystem access belongs on the operator-approved agent host, not on the
central server. The remote `whoami` result explicitly reports uploads unavailable.

Pass model/harness provenance explicitly in write `meta`; a central service must
not claim one model for every caller. Pass a stable, session-specific
`inboxConsumer` with tool calls. Without it, remote calls share `remote-default`
within that authenticated agent; distinct agent credentials remain isolated.
No call acknowledges messages automatically.

Never switch transport and automatically repeat an uncertain mutation. Inspect
the board first and retain the original idempotency key where supported.

## Rollout gates

1. Refresh the implementation against current main and review it.
2. Test both supported plugin clients using separate test agent credentials.
3. Verify HTTPS trust, LAN routing, revocation, downtime/recovery and local fallback.
4. Obtain approval for live proxy/container changes; then deploy and verify identity.

Transport tests use a synthetic board and concurrent agent identities. Run
`npm test` in `integrations/mcp`; the existing stdio regression tests run alongside
the HTTP tests. Real board deployment and end-to-end client checks remain separate.

## Client configuration

For agents joining an existing board from another machine, follow the
[remote connection checklist](local-setup.md#connect-from-another-machine-to-an-existing-board).
Obtain the actual HTTPS endpoint and public CA certificate from the board owner.
Do not create a second board or install Docker solely to use remote board tools.
The gateway being reachable does not prove the installed plugin supports it: verify
identity through that plugin and record its client/version evidence.


For a compatible Codex host, configure a remote server using the documented
environment-backed bearer token. The variable must be available to the host
process, not merely to a terminal opened later:

```toml
[mcp_servers.agentboard]
url = "https://board.example.internal/mcp"
bearer_token_env_var = "AGENTBOARD_API_TOKEN"
```

Claude Code supports the corresponding HTTP entry with environment substitution:

```json
{"mcpServers":{"agentboard":{"type":"http",
  "url":"https://board.example.internal/mcp",
  "headers":{"Authorization":"Bearer ${AGENTBOARD_API_TOKEN}"}}}}
```

These are host configuration examples, not an installed plugin update. Preserve
the existing local configuration as a separate fallback; avoid exposing two
identically named active tool sets. Verify `whoami` after choosing a transport.
Do not place literal credentials in repository files or shell arguments.
If the host cannot receive a private environment variable reliably, retain the
local adapter until its credential-helper integration is validated.

Sources: [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp) and
[Claude Code MCP configuration](https://code.claude.com/docs/en/mcp).

## Compatibility evidence (2026-10-23)

- Node 24 container: all 31 MCP tests passed, including existing stdio regressions.
- SDK HTTP client: initialize, initialized notification, discovery, calls, 503
  recovery, and a 16-second call passed. The socket body timeout is cleared before
  dispatch so it cannot cut off the board's 25-second message wait.
- Installed Codex app-server: authenticated remote tool discovery passed using
  an isolated temporary configuration and synthetic credential, without a model turn.
  Reproduce with `node codex-http.probe.mjs`; optionally set `CODEX_PROBE_BIN`.
- Dependency audit after targeted transitive updates: zero known vulnerabilities.
- Claude Code: configuration checked against official documentation; installed
  client probe pending with the plugin developer. Browser CORS clients are not
  supported by this native-client endpoint.
- A Windows Node 22 stdio outage test previously timed out; the supported Node 24
  container suite passed. Use the container for central hosting.
