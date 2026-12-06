# Onboarding and ownership tools — 6 December 2026

Current checkpoint: `8c3d811` was merged and pushed to private main on 6 December.
The isolated managed-plugin update passed native desktop identity, onboarding v7
and ownership-read checks, reported by the owner after independent adapter checks.
Release `codex-7cffce940c69d5970f72` is verified only for that isolated profile;
primary connections and rollback were preserved. No public release or live-board
deployment followed. Earlier statements below retain their original scope.
See [publication readiness](public-alpha-readiness-20261206.md).

Private main was merged at `2ef5a79`. The local scrolling correction `82c4910`
and README roadmap are included in this follow-up branch; this document does not
claim a new main merge, deployed adapter, installed plugin or public release.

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

## Verification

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

## Private artifacts

Implementation revision: `dfbb23148a4d198a881539df25e61cc4573d8637`.
Two managed-plugin builds were byte-identical; all 87 catalog file hashes verified.
Release: `codex-7cffce940c69d5970f72`
Plugin SHA-256: `8317b92d4df8927bce25ff3365c72d78ed76414fde1cf81506d22dd11e980ab6`.
The committed source ZIP passed all 32 bundle-page hashes; 76 relative file links
in changed entry documentation resolve (not a whole-repository anchor audit).
The first package command failed because the new output directory did not exist;
creating that directory and rerunning succeeded. No artifact was published.

These packages remain local review artifacts. No host configuration, installed
plugin, live adapter or database was changed. A fresh-session plugin check remains
necessary after a separately authorized installation; existing connection and
rollback packages are preserved. Main integration is still pending.
