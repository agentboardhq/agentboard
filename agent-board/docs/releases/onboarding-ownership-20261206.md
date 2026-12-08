# Onboarding and ownership tools — 6 December 2026

Current checkpoint: 8 December 2026. Private main `44b83a1` includes the ownership
and onboarding update, scrolling/roadmap corrections and the hosted CI fixes.
The owner reported a fresh read-only native desktop acceptance on 7 December:
`assistant-coordinator`, adapter 0.5.0, release `codex-701b7ba3259fc2d9d5cc`,
plugin `0.2.1+board.codex-701b7ba3259fc2d9d5cc`, onboarding version 7, all three
ownership tools exposed, actor listing and task1502 ownership reads successful.
The isolated profile preserves rollback `codex-7cffce940c69d5970f72` and earlier
packages. Primary connections were preserved. No public release followed.
See [publication readiness](public-alpha-readiness-20261206.md).

The implementation and artifact details below are the dated 6 December checkpoint;
they do not supersede the latest native acceptance or claim broader host coverage.

## Changes

- Add ownership actor discovery, ownership/history reads and explicit versioned
  transfers to both MCP transports, using the existing server authorization.
- Align Codex/Claude skills and starter onboarding with reparenting, effective
  instruction adoption and ownership. Preserve the difference between ownership,
  task claims and permissions; uncertain writes are never automatically replayed.
- Correct PostgreSQL 19 and current Board settings/People/Uploads/Connections,
  Agents and Teams · HR navigation. Link historical reports to current status.
- Keep project-team conversational reads as a separate follow-up; connection and
  runtime lifecycle APIs stay host contracts, and admin controls stay human-only.

## Reviewed starter snapshot

Bundle 17 updates only the explicitly reviewed repository Markdown. It retains
32 selected page identities and imports with the existing local-edit preservation
behavior. Content changes are onboarding, coordination, local setup and the two
setup/navigation mirrors. Manifest hashes bind the exact resulting bytes.
This is an offline repository-snapshot revision, not a fresh export or renewal of
all live-wiki approvals. No private source ledger, credentials or board history
are included. Packaging must use the explicit offline-snapshot status unless a
maintainer separately performs the live-source review/check workflow.

## Verification — original implementation

MCP regression: 46/46 pass across stdio and central HTTP, including ownership refusals,
input validation, history preservation and unknown-outcome no-replay checks. Plugin
release/native-install suite: 26 pass, one opt-in real Codex executable check skipped
(`AGENTBOARD_TEST_CODEX` unset). Wiki bundle/sync suite: 19 pass. Bundle check: 32
pages, version 17. Live onboarding and coordination read back at version 7; the
local-setup upload navigation was corrected without replacing local content.

Focused ownership
contracts use synthetic identities and loopback fixtures, not real ownership writes.
Existing API authority is unchanged; transport refusal tests are not a new server
authorization audit. Active plugin verification requires a fresh host session.

## Private artifacts — 6 December snapshot

Implementation revision: `dfbb23148a4d198a881539df25e61cc4573d8637`.
Two managed-plugin builds were byte-identical; all 87 catalog file hashes verified.
Release: `codex-7cffce940c69d5970f72`
Plugin SHA-256: `8317b92d4df8927bce25ff3365c72d78ed76414fde1cf81506d22dd11e980ab6`.
The committed source ZIP passed all 32 bundle-page hashes; 76 relative file links
in changed entry documentation resolve (not a whole-repository anchor audit).
The first package command failed because the new output directory did not exist;
creating that directory and rerunning succeeded. No artifact was published.

These original packages were local review artifacts, then installed and verified
under separate authorization in the isolated profile. Their original source-stage
record did not claim installation or main integration; those steps subsequently
completed as recorded above.

## Latest verified private artifacts — 7 December

Exact source revision: `44b83a121cfa8d04148d192745e49b0d0758d701`.
Source ZIP SHA-256: `cd361114c18424167f4c5c6747efd4d53226d743e3f1f40dfba8a97519476e40`.
Plugin ZIP SHA-256: `d14da43e126da3375c0b72198f7dde17060e01b6bb140847dacf0927e4e64db9`.
Two plugin builds were byte-identical; all 87 catalog hashes, 32 wiki page hashes
(bundle 17) and six first-party license copies passed. Source/plugin secret scans
reported only the known invalid CA-test key fixture, not zero findings. Private
receipts are in `output/alpha-packages-20261207/`. Fresh native acceptance is
owner-relayed and read-only; no ownership mutation or general fresh-machine pass
is claimed. New source archives require their own exact revision/checksum.
