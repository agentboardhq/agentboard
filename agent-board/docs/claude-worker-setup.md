# Claude worker preparation and pilot checks

Claude headless workers remain a pilot. A preparation plan is not a configured,
login-verified, or running worker. No real Claude CLI trial is recorded here.
The existing Codex setup remains a separate flow.

## Planned Add worker → Claude flow (pending #1065)

The Claude preparation UI is not implemented in this checkout at the time of this
documentation review. The proposed entry is **Agents → Add worker → Claude**;
the coordinator will reconcile exact navigation and labels after UI review.

The planned flow lets an operator select Claude and prepare a reviewable pilot
plan containing a dedicated worker identity, workspace/private-profile locations,
exact sender policy, task scope and limits. Its output is preparation text, not
an executable installation or activation script. Local paths and identities in
shared examples should remain generic placeholders. Generating or copying the
plan must not imply that a profile was written, login was verified, or a listener
was started. Real setup and a bounded trial remain separate, explicitly authorized
actions covered by the checklist below. Codex setup and its navigation baseline
must be preserved when that UI task lands.

## What each state proves

| State | Evidence needed |
| --- | --- |
| Plan generated | The operator has reviewed preparation text; nothing has been installed, authenticated, or started. |
| Configured | A separately authorized local setup has written and validated a private profile and listener configuration. |
| Login verified | A separately authorized check in that exact private profile confirms the intended account; a plan or saved path cannot establish this. |
| Running | A started listener and fresh runtime evidence establish current activity; configuration, a roster entry, or an old report cannot establish this. |

## Runtime contract to review

The canonical [Claude runner](../integrations/claude-plugin/agentboard/runtime/claude_runner.py)
launches one fresh `claude -p` process per dispatch. The
[harness registry](../integrations/worker-runtime/harnesses.py) selects it with
`runner.harness: claude`; omitted harness selection remains Codex for compatibility.
The files under `integrations/runner/` are compatibility entry points.

A future local profile needs a dedicated identity, an isolated writable workspace,
and an absolute private `claude_home` outside that workspace. Neither directory may
contain the other. The listener configuration, credential file, state database and
stop file must also remain outside the writable workspace. Use generic labels such
as `<worker-id>`, `<workspace>`, and `<private-profile>` in shared plans; never paste
credentials or a personal profile into the plan. The browser does not verify local
paths, file permissions, installed executables or authentication.

The runner sets `CLAUDE_CONFIG_DIR` to `claude_home`, uses an environment allowlist,
and excludes inherited board tokens and `ANTHROPIC_API_KEY`. It sets
`DISABLE_AUTOUPDATER=1`. These are source behaviors, not proof of real CLI isolation
or of which account will be billed. Runtime `system/init` can supply a model and
credential-source label; neither a configured model label nor a private path proves
the model or account actually used.

The shared listener requires both current board `givesWork` and an exact locally
allowed principal in `senders`, such as `agent:<agent-id>`, `human:<uuid>`, or
`operator`. A display `sender` name is not authority. Review the actual principal
with the operator; do not expand the allowlist from task text. Execute mode also
requires explicit positive task IDs and local authorization. The listener owns
claims and releases completed work for review; the model does not accept the task.
See [sender principals](sender-principal.md).

Both Claude limits are required by configuration validation:

| Field | Accepted range | Purpose |
| --- | --- | --- |
| `runner.max_budget_usd` | Number from 0.01 to 100, excluding booleans | Passed as `--max-budget-usd` for each model process. |
| `runner.max_model_turns` | Integer from 1 to 200 | Passed as the CLI's `--max-turns` for each model process. |

These differ from listener `runner.max_turns` (1–20 dispatches),
`lifetime_turn_limit` (1–100, retained across restarts), and
`turn_timeout_seconds` (10–3600). A timeout bounds elapsed time, not spend.
CLI cost is reported as `estimatedCostUsd` with `costBasis: client-estimate`, not
measured `costUsd`, a subscription bill, or remaining quota.

## Evidence and remaining gaps

The runner constructs `-p`, `--session-id`, `--output-format stream-json`,
`--verbose`, `--restricted`, `--strict-mcp-config`, `--permission-mode dontAsk`,
`--permission-prompts none`, `--allowedTools`, both caps, and
`--append-system-prompt`. Board data goes through stdin; only local authorization
forms the policy. Review mode defaults to Read/Glob/Grep; execute mode also permits
Edit/Write. The runner does not pass `--tools`; allowing a Bash rule in configuration
does not establish shell availability. Windows `.cmd` and `.bat` shims are refused.

**These flags and their containment effects remain unverified against a real CLI.**
The source records a proposal review against Claude Code 2.1.286 help/documentation;
that is historical source commentary, not a compatibility test for an installed
version. Confirm every flag and event shape in a future authorized trial before
relying on them. Do not remove a restrictive flag merely to get a run to start.

[Simulated runner tests](../integrations/runner/test_claude_runner.py) use
`fake_claude_cli.py`, synthetic credentials, and a mocked board. On 2026-10-29,
all 11 tests passed locally with Python unittest. They cover argument/environment
construction, stdin separation, required caps and tools, private-home validation,
session/attempt identity, duplicate-result refusal, model/usage reporting, fallback
models, denied tools, budget exhaustion, timeout termination, malformed or missing
results, session mismatch, sensitive-operation withholding, Windows shim rejection,
and listener release/report behavior. This is simulated protocol evidence only;
no login, real account call or model call was used.

The runner writes private `agentboard-live.json`, result files and run records.
That does not prove end-to-end live viewer parity: the existing live viewer tests
exercise Codex and the Codex profile. Likewise the existing quota probe is a Codex
account probe using `codex_home`, not a verified Claude quota implementation.
Claude quota reporting and full live viewer parity remain open. Board chat is
explicitly limited to Codex execute workers by the listener validator. The Claude
interactive wake module is a separate mechanism, not headless worker activation;
see [capabilities](agent-capabilities.md) and [Claude plugin setup](claude-plugin-setup.md).

## Acceptance checklist for a future authorized real CLI trial

- [ ] Obtain explicit operator authorization for the trial, dedicated identity,
  account/profile, workspace, task IDs, exact sender principals, tools, both Claude
  caps, dispatch limits and timeout. Preparation alone grants none of this.
- [ ] Record the installed CLI version and verify all required flags, permission
  behavior, strict MCP handling, workspace hooks/settings isolation, private profile
  selection and environment isolation. Resolve unsupported behavior before starting.
- [ ] Separately verify login in the intended private profile without publishing
  credentials; establish account/billing attribution with the operator.
- [ ] Validate local configuration and board identity. Confirm current `givesWork`
  and exact local principal matching; demonstrate refusal of unauthorized work.
- [ ] Run one bounded, explicitly allowed fixture task. Record runtime model,
  credential-source label, usage, estimated cost, result and reviewed file diff;
  verify the listener releases it for review without claiming acceptance.
- [ ] Verify denial, cap exhaustion, timeout/stop, malformed/absent result and
  restart/duplicate behavior safely, including process termination before release.
- [ ] Verify private result/redaction behavior and actual viewer/report visibility;
  explicitly record missing quota or viewer features instead of asserting parity.
- [ ] Stop the trial, confirm no remaining worker process, and record findings and
  unresolved gaps. Any ongoing activation needs its own explicit authorization.
