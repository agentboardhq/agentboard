# Starter documentation review

## Candidate reconciliation — 3 December 2026

Starter bundle version **16** contains 32 explicitly selected, sanitized pages.
The manifest pins their exact content hashes. Version 16 corrects the security
summary's obsolete claim that the project license was only a draft; AgentBoard
and its first-party plugins adopted MIT on 1 December 2026 with copyright holder
agentboardhq. No page was added or removed.

The original private-preview approval ledger covers 32 pages. Against bundle 15,
27 public Markdown bodies still matched those historical approved bodies, while
five contained later repository changes: onboarding, coordination, plugin
connection, local setup and setup/hosting. This reconciliation reviewed those
changes: native-plugin setup consent, issue/milestone tools, central MCP onboarding,
and the PostgreSQL 19/security-layer setup and upgrade guidance. Version 16 adds
the MIT correction above as the sixth changed body relative to that ledger.

Read-only checks of all 32 corresponding live source pages found eight source
versions newer than their historical approvals. The five pages above account for
five; the other three are the feature overview, Codex wake-up proposal and security
readiness page. Their live revisions contain additional private planning or audit
history. The release intentionally retains the sanitized repository summaries;
it does not import private task references, operational records or the full live
audit chronology. Historical approvals are preserved, not silently renewed.

This is an agent-assisted review of a **pinned repository snapshot** for private
candidate packaging, performed at the owner's request. It is not a successful
live-source approval-ledger check, an independent human audit, approval to merge
under the community review policy, or public-release authorization. Package this
candidate as a committed source snapshot. A future live-wiki export must re-review
changed source/content pairs with the private ledger workflow; do not pass an old
ledger as though it approves the current bundle. Release publication remains gated
by the [current release assessment](releases/alpha-gates.md) and explicit owner
go/no-go.

## Content and import boundaries

The original documentation review was recorded on 14 October 2026. The bundle
retains product guidance and third-party attribution, excluding private tasks,
messages, credentials, accounts, deployment logs and internal audit chronology.
Private source observations and approval records stay outside distributable assets.

The manual and feature overview link to the included acknowledgements. The optional
[reading index](additional-information.md) links to the exported files for reading
before installation. The [local setup guide](local-setup.md) is the starting point;
reading all pages is not required.

Startup imports the reviewed Markdown locally. Unchanged imported pages update
with history; local edits are preserved with incoming review copies. Removed bundle
pages are not deleted from existing boards. No connection to the publisher's board
is required.

The repository uses a fresh publication history and a documented
[migration variant](publication-migrations.md). Documentation checks do not establish
complete security certification or complete dependency-license compliance, nor do
they authorize public deployment.
