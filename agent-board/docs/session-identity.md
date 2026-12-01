# Session-specific AgentBoard identity: capability review

Architecture review recorded September 2026. This is an architecture checkpoint, not a claim that
independent identities already work in two desktop conversations.

## Configuration boundary

An AgentBoard plugin configuration starts its adapter with a fixed private env-file
path. The server pins writes to the token's agentId. Changing a role, sender argument,
thread title or session metadata does not change that identity. Displaying a session identity does not change its credential binding.

Codex documents user and trusted-project MCP configuration, including stdio command,
arguments and environment. Its configuration reference and the locally installed CLI
also support named profiles and per-process configuration overrides. These establish
configuration scopes; they do not establish a supported desktop per-conversation
credential selector. [MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli),
[configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

The Agents API separately documents per-session MCP transports/credentials. That is
an alternative application architecture, not evidence that this desktop plugin has the
same control, and it would need a separate product/billing decision.
[Agents API MCP connections](https://developers.openai.com/api/docs/guides/agents-api/tools/mcp).

## Required design

Keep three identifiers separate: persistent board agentId, host conversation ID, and
individual execution/run ID. Persist a private binding from the trusted host conversation
ID to an authorized credential reference. Do not store token values in titles, board
content or model-visible tool arguments. Reconnect resolves that exact binding, verifies
whoami, and fails clearly if it is absent, changed or revoked; no global default fallback.

An identity switch requires explicit authorization, verification of the new token, and
release/handoff of the old identity's claims before switching. Session attribution can
be added to writes independently, but it must not grant permission to impersonate another
agent. Never build a broker that selects any token on disk from a caller-supplied agentId.

## Host capability gate

Before implementing the desktop binding, demonstrate either a supported per-chat MCP
configuration override or a host-authenticated conversation identifier delivered to an
isolated adapter connection. CODEX_THREAD_ID exists in this chat's terminal environment,
but that does not prove it is delivered to MCP launches or that an MCP connection is
exclusive to one chat. Neither property has been established here.

A CLI/worker fallback can use one explicitly selected process profile and private env
file per identity, with resume required to use the same profile. Separate project
configurations may isolate different directories; that is not two identities in two
conversations sharing one project. These are narrower fallbacks, not task completion.

## Acceptance still outstanding

Two simultaneous desktop conversations must authenticate as different agents, interleave
writes correctly, resume the same bindings, and survive changing/revoking one credential
without changing the other. Missing bindings must fail rather than reuse a global token.
No credentials were minted, no global connection was switched, and no isolation claim
is made from configuration files alone. Treat implementation acceptance as pending until the host capability and
these actual desktop tests are demonstrated.
