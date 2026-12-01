# Direct assistant workspaces

This prototype is a separate conversation path for configured Codex accounts. Open
**Agents → Assistant chat**, choose an assistant, then send a question or work request.
Codex worker deep links open this surface with an explicit link to the legacy monitor.

AgentBoard streams public text and activity through its application backend, with
persistent App Server threads, saved board transcripts, exact approval
targets and reconnect recovery. The old worker listeners, task schedules and conversations
are unchanged. Sending work here starts a direct turn; it does not create, claim or accept
a board task. The assistant can work in its configured workspace.

## Host configuration

Use Python 3.11+ and the installed Codex CLI with App Server support. Run:

```powershell
python integrations/assistant-host/configure.py --codex C:/path/to/codex.exe
python integrations/assistant-host/host.py --config C:/Users/USER/.config/agentboard/direct-assistants/config.json --probe
python integrations/assistant-host/host.py --config C:/Users/USER/.config/agentboard/direct-assistants/config.json
```

The configuration helper discovers existing `codex-worker-*/worker.json` files. It
references each worker's own credential file/account home and copies its explicit
principal allowlist, without modifying those files. New workspaces are created under
`Documents/AgentBoard-Assistants/<agent-id>` and new thread IDs are saved outside them,
under `.config/agentboard/direct-assistants`. Inspect the generated configuration before
starting. No startup task, login hook or legacy listener is installed or activated.

Accounts already signed in need no new device activation. If an account expires, sign
in using the existing account's isolated `CODEX_HOME` and `codex login --device-auth`;
complete the one-time code on OpenAI's page. Never enter account credentials in board
chat. Restart this direct host after sign-in. Account homes are private credentials.

## Execution and recovery

- Hosts connect **outbound over verified HTTPS** and authenticate as their own agent.
  There is no browser-to-shell socket or new public host port.
- A board work-giver check and the host's exact principal allowlist must both allow
  the requester. They are rechecked during execution. Revocation stops dispatch and
  interrupts the process on the next exchange; a network failure also fails closed.
- App Server uses a process-local permission profile with workspace writes, restricted reads, network disabled
  and on-request approvals. Inherited MCP servers, apps, hooks, memories and subagents
  are disabled for this process. Unknown permission request types stop the turn.
  On Windows this requires the installed MXC sandbox; unsupported hosts fail closed.
  This direct-host profile is separate from legacy worker allowlists, which are not
  an operating-system sandbox; legacy worker sandbox settings remain unchanged.
- Command/file approval prompts offer **Approve once** or **Decline**. A command may
  also offer **Remember this command rule** only when the native runtime supplies
  that exact command prefix as an available approval choice. A separate confirmation
  displays the prefix before **Approve and save rule** sends it back unchanged.
  Saved rules apply to future matching commands in that Codex home across sessions,
  restarts and other workspaces; they do not approve every command. Board permission
  changes do not delete them. To revoke a saved rule, ask the operator to remove it
  and restart the idle host. Prefer **Approve once** for alpha trials unless that
  broader scope has been deliberately reviewed. Questions accept a freeform answer.
- Each identity has one active direct turn and a 30-second host lease. A second host
  cannot take over a live lease. After a host restart, previously dispatched work is
  marked interrupted, never automatically replayed. Queued work can still be claimed.
- Sending retries with the same request ID is idempotent. A changed body with that ID
  is refused. Stops before dispatch cancel without starting inference. Active stops
  remain requested until App Server confirms interruption. Missing confirmation
  terminates the process and reports uncertainty; inspect any workspace changes.
- A direct turn is bounded to 30 minutes. Model completion is distinct from acceptance
  of a board task. The host does not publish results to project channels.

Public text, bounded tool summaries/output, approvals and questions are saved in the
board database. Private reasoning and account tokens are not streamed. Known host
credentials and bearer/JWT patterns are redacted, but arbitrary files or model output
can contain sensitive information: these are **board-visible operational conversations**,
not personal private messages. Keep workspace secrets outside the readable roots.

The UI loads the latest 50 saved turns. Older turns remain in the database; browsing
older pages is not implemented in this prototype. Each turn has bounded output/items.
NDJSON streams reconnect periodically and replace snapshots rather than appending
duplicate partial text. Transport EOF never means the model finished. App Server's
private thread history supplies conversation context across restarts.

## Verification and deployment

Migration `011_assistant_sessions.sql` adds three independent tables and their indexes;
it does not change existing worker data. Use the repository's isolated test
network runner and a restored production backup rehearsal before rollout. Retain the
previous app image for rollback; additive tables may remain if rolling the app back.

Focused checks:

```powershell
python integrations/assistant-host/test_host.py
npm test -- --run src/AssistantSessions.test.tsx src/Agents.test.tsx src/App.test.tsx
# Run from src/agent-board-web for npm commands.
python scripts/test-network.py --subnet <verified-unused-private-/24> --run
```

`smoke.py --config <path>` explicitly spends three short model turns per configured
account to verify real public streaming, thread resume after App Server restart, and
creation of a uniquely named acceptance file in its workspace.
It uses separate smoke thread state and never starts a legacy worker. Keep live smoke
evidence separate from mocked protocol/UI tests and from deployed browser acceptance.

Official App Server protocol documentation is available at
https://learn.chatgpt.com/docs/app-server and device authentication at
https://learn.chatgpt.com/docs/auth.
