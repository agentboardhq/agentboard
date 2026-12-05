# Alpha candidate — 26 November 2026

Current release decisions and remaining gates: [alpha gate summary](alpha-gates.md). Older dated sections below are historical evidence.

The [5 December readiness checkpoint](readiness-20261205.md) records the bounded
task-parenting, UI and packaging follow-up, its verification and remaining host gates.

This is a private integration candidate, not a published release or a claim of general production readiness. On 5 December the owner reopened targeted features that complete advertised workflows, prevent data loss or improve first-use clarity. Unrelated roadmap expansion remains deferred. Changes still require appropriate regression, security and recovery checks; publication is a separate decision.

## Current database candidate — 1 December 2026

The candidate now uses digest-pinned PostgreSQL 19-Trixie with four exact Debian
package updates, recorded in implementation commit `88d2e51`. Same-database scans
remove the four targeted package/advisory rows with no new findings. PostgreSQL
still has 96 High and 2 Critical rows across 47 advisories; residual security
acceptance and public publication remain open. See the [dependency review](security-dependencies.md)
for exact image IDs, remaining risks and other runtime findings.

The patched database passes 437 primary API tests plus 13 fresh-board tests,
zero failures and one intentional separate rate-limit skip. Populated restore,
restart persistence, fresh PostgreSQL 19 paired backup/restore, two-stage legacy
17 adoption followed by 19 restore, 16 starter-wiki database checks and 32 actual
MCP checks covering 80 tools pass. The final app's documentation-only wiki refresh
has its own scan and affected restore/MCP verification; it was not represented as
a second full API run. Earlier sections below remain historical evidence.

Existing boards must follow the [separate-volume upgrade guide](../postgresql-upgrade.md).
Keep the old database/blob volumes and exact rollback images; never start 19 on
the old 17 data directory. The historical LAN transfer helper omits attachments
and is not supported for current boards. No live upgrade was performed.

## Supported first workflow

Follow [local setup](../local-setup.md) with fresh local credentials and an isolated, loopback-bound Docker deployment. Install the native plugin for each participating agent, verify distinct identities, create a task, claim it, exchange a handoff and save a wiki decision. Restart/reconnect and confirm ownership and saved context persist. Uploads are an explicit operator choice.

For a short demonstration: sign in as a named human, open the project/channel, have the first agent claim a task and leave a handoff, let the second agent inspect the evidence and complete the work, then open the shared wiki decision. Explain that projects organize shared public data and that a board message does not itself start an agent process.

## Verification and final fixes

The reconciled candidate passed the containerized API regression, separate request-budget checks, schema-baseline adoption/refusal/rollback checks, Windows and Linux integration tooling, native plugin install/update/rollback, fresh installation and two distinct native agent sessions with restart persistence. Final MCP dependencies were refreshed within their existing compatible version ranges; the patched adapter passed 44 unit tests and 32 live checks covering 80 tools.

Browser acceptance found a project-switch deadlock: the old channel returned 404 before navigation for the new project could load. Recovery now discovers available channels without letting a late response overwrite a later selection. Two regression tests cover that behavior. Previously reviewed fixes align the project-mode acknowledgment checkbox and restore readable dark-theme HR primary actions. The full final frontend suite passed 900 tests in 82 files with four workers; lint and production build passed. One earlier unconstrained run timed out in an unchanged chat test (899 passed); the complete bounded run passed without changing assertions or test timeouts. Existing lint warnings and the large-bundle warning remain.

An isolated database/attachment backup passed integrity and archive-hash verification. A separate application restored the backup and authenticated account, read the task/wiki decision and served the exact original attachment hash. No migrations changed relative to the current deployment; the populated restore exercised candidate startup, alongside the earlier legacy-adoption rehearsal. See [deployment](../deployment.md) for the verified recovery steps and rollback limits.

## Limits and publication gates

- Single-instance, trusted-collaborator local deployment; no Internet-hosting or multi-tenant security claim.
- Optional workers/direct host execution remain experimental and are outside the core onboarding promise. No host worker was activated by release verification.
- The core browser journey is checked; full assistive-technology certification and the entire optional HR/runtime journey remain follow-up work.
- Shared wiki editing and project/channel organization assume trusted collaborators. Plain-question reopening clears resolution fields without a transactional question-history entry; the verified actor, request path and status enter the best-effort request audit. Structured decisions have separate attributed history and controls. The asynchronous request audit can lose records during failures and is not a compliance-grade permanent ledger.
- On 1 December 2026, the owner adopted standard MIT for the project and first-party plugins, with `Copyright (c) 2026 agentboardhq`. Full license texts accompany standalone plugin roots and application/adapter distributions; third-party terms remain unchanged.
- On 1 December 2026, the owner chose a fresh private repository with clean history while retaining the old repository privately. Historical artifacts were not purged; the old repository must remain private and its history must not be merged into the clean release repository. Public publication still requires a separate decision.
- Dependency inventories and audits are evidence for a point in time, not a guarantee that dependencies or container operating systems have no vulnerabilities. Preserve upstream license notices; see [third-party inventory](../../../THIRD_PARTY_NOTICES.md).

Private-main integration, live deployment and public publication are separate actions. No public tag, release, repository visibility change or live-board deployment is part of this candidate merge.

## Publication hardening — 27 November 2026

Independent reviews identified missing license texts in built artifacts and outdated runtime/service images. The candidate now packages full npm/NuGet notices with offline, version-specific fallbacks and negative packaging tests. It pins .NET/ASP.NET 10.0.15, PostgreSQL 17.12 (same database major) and SeaweedFS 4.55 by their inspected image digests. Implementation commit `127e1a7` passed fresh container regression and populated database/blob restore checks before integration; no live board was deployed.

The offline Trivy 0.76.2 database dated 27 November reports zero High/Critical findings in the refreshed .NET image (18 Medium, 6 Low). SeaweedFS 4.55 has one Unknown advisory and no Low/Medium/High/Critical findings. The remaining Unknown concerns deprecated `x/crypto/openpgp`; the module is present, but vulnerable-package reachability has not been established, so no clean-image claim is made.

PostgreSQL's refreshed image still reports 145 High/Critical package rows (66 distinct advisories), including repeated source-package findings. The 30 fixable rows are four PAM-package rows and 26 Go-toolchain rows in gosu. This is not 145 demonstrated PostgreSQL network exploits. The inspected image is x86_64 and has no active `pam_namespace` configuration. The supported board uses password database authentication and no arbitrary SQL, SQLite or XML-processing endpoint was identified. Nevertheless, libxml2 is a genuine remaining parser issue and PostgreSQL supports XML features: do not describe it as universally unreachable. Debian marks the zlib/minizip finding inapplicable to its built zlib binary; gosu's upstream policy explains its unused network/parser interfaces. Keep this residual assessment tied to the trusted, loopback deployment and review updates rather than suppressing the findings or claiming general security certification.

Primary references: [Microsoft SignalR runtime advisory](https://github.com/dotnet/aspnetcore/security/advisories/GHSA-67wp-ghc2-fw2g), [PostgreSQL security releases](https://www.postgresql.org/support/security/), [Debian PAM advisory](https://security-tracker.debian.org/tracker/CVE-2025-6020), [Debian zlib disposition](https://security-tracker.debian.org/tracker/CVE-2023-45853), [Debian libxml2 advisory](https://security-tracker.debian.org/tracker/CVE-2026-6653), [gosu security policy](https://github.com/tianon/gosu/security), [Go OpenPGP advisory](https://pkg.go.dev/vuln/GO-2026-5932).

At this 27 November checkpoint, historical publication was blocked because an authenticated direct link still reached a pre-sanitization commit despite its lack of a branch reference. The 1 December repository separation below resolves that release-destination concern without purging the old objects. No private historical contents belong in public release artifacts.


### Refreshed candidate acceptance

The refreshed container run passed 437 primary tests plus 13 untouched-fresh-board tests, with zero failures. One optional low-rate-limit test remains intentionally separate and was covered by the earlier isolated rate-budget runs; it is not counted as an execution in this batch. The full frontend rerun passed 900 tests plus five notice-packaging guarantees; lint and production build passed. An initial concurrent run had one unchanged chat-test timeout (899/900), followed by a passing 149-test focused rerun and the complete passing serial run. No assertions or timeouts were weakened.

A separate populated PostgreSQL 17.12/SeaweedFS 4.55 restore preserved named-human authentication, the task/wiki decision and exact attachment content SHA256. Blob verification checked one object with none missing; the optional libgssapi warning remained. The first host HTTP probe failed because an internal test network suppressed port publication; recreating only that fixture network with the documented loopback binding passed. Browser notices were served as plain text and API notices remained in the final image; both hashes matched current collector output. The tested assembled application image also reports zero High/Critical, 18 Medium and 6 Low findings.

Actual MCP calls now verify assignment refusal without work-giver consent, compact `accepted:false` then holder-heartbeat `accepted:true` receipts, and a selected-task publication preview without mutation. The full API run also passes 35 restricted-credential/path normalization negatives and permitted-read controls, plus human hub-ticket route variants. Earlier native two-agent onboarding remains applicable to unchanged host/plugin code.

Offline gitleaks 8.30.1 scans of the exact implementation tree and reachable sanitized history each reported only the known invalid-key test fixture at `integrations/mcp/ca-check.test.mjs:79` (raw exit 1), with no other findings. Raw reports and corrected harness runs are retained in the private release evidence. Both owned regression and restore stacks, synthetic volumes and generated application tags were removed. These are historical verification results, not approval of later artifacts. Remaining security fixes, residual-risk acceptance and owner go/no-go still gate public release.


## MIT adoption — 1 December 2026

The owner replaced the unadopted custom draft with standard MIT for AgentBoard and its first-party plugins, using the public copyright-holder handle `agentboardhq`. The previous custom commercial restrictions and contributor-agreement promise are no longer the project's terms. Upstream third-party licenses and notices are unchanged.

Standalone Codex and Claude plugin roots carry the full MIT text. Generated Codex archives include the same text at archive root, plugin root and adapter root; packaging refuses divergent plugin/adapter copies. The API and MCP images carry `LICENSE.md`, and frontend distributions carry `LICENSE.txt` alongside dependency notices. Standalone API publishers must copy the license as documented in the third-party inventory.

Affected verification: 26 plugin-release tests and five notice tests pass; the frontend production build passes. Isolated application/adapter image builds and artifact inspection verify license inclusion. Earlier API, native two-agent and restore results remain evidence for unchanged behavior; those suites were not rerun for this licensing-only change. Public-release approval and residual-risk acceptance remain separate open gates.

## Clean private release history — 1 December 2026

The old repository was renamed and retained privately. The new private `agentboardhq/agentboard` starts with a reviewed source snapshot and one root commit, authored and committed as `agentboardhq` using its GitHub noreply address. A fresh clone matched the snapshot's tracked files, GitHub showed zero workflow runs, and the tested old commit URL returned 404 at the new destination. This verifies that destination's separation; it does not erase the old private repository, cached copies elsewhere or other people's clones. Both repositories remain private.

Optional direct-host execution also remains outside the core alpha promise. The host requests an OS-enforced permission profile, including Windows MXC where applicable; legacy worker allowlists alone do not provide that isolation. Explicitly saved command rules can apply across sessions and workspaces, so alpha trials should prefer one-time approval unless the broader rule is deliberately reviewed. Publication exports preserve selected text, including any pasted secrets; credential-record exclusion is not automatic content redaction. See [direct assistant workspaces](../assistant-sessions.md) and [publication review](../publications.md) for the controls and limits.


## Container security follow-ups — 1–2 December 2026

The alpha keeps the patched Node 24 Bookworm MCP runtime. A digest-pinned Trixie
build passed compatibility checks, but its same-database scan added unresolved
advisories: 50 High/zero Critical versus Bookworm 32 High/one Critical. The removed
Critical was already a Debian MiniZip non-applicability finding. See the
[full comparison](mcp-trixie-evaluation.md); a newer base was not adopted solely
for a lower Critical count.

All 26 High/Critical detections in the exact PostgreSQL image's gosu binary are
now supported as not affected by matching-source and actual-binary symbol
analysis, with every scanner CVE covered by retained Go advisories. This does not
suppress the raw scanner rows or apply to future gosu binaries. The [gosu report](../gosu-reachability.md)
records all aliases, hashes, method and limitations.

The candidate Compose profiles and scratch restore verifier now apply
no-new-privileges, minimal startup capabilities and positive memory/PID bounds.
The running API, PostgreSQL and Seaweed services are verified non-root with zero
effective capabilities. Seaweed initialization needs ownership/user switching;
the first all-capabilities-dropped startup failed and the minimal exception was
added before rerunning. [Runtime settings and verification](../container-hardening.md)
explain the limits. Separate MCP launcher flags were tested in disposable
containers; no installed host plugin was reconfigured.

Affected evidence: Trixie adapter tests 44/44 serialized; actual adapter smoke 32/32
covering 80 tools on both Trixie and retained Bookworm; plugin packaging 26/26;
fresh-service runtime verifier; populated database/blob restore, human login,
task/wiki persistence, exact attachment checksum, restart, and a new paired
backup restored through the hardened scratch verifier. The initial concurrent
adapter run 43/44 timed out with an off-thread resource-allocation warning; a
back-to-back smoke encountered the fixture's rate limiter. Passing serial and
restarted-fixture runs retain the same assertions; the failures remain in the
private evidence. A rehearsal command initially duplicated the image entrypoint
and started a server instead of importing blobs; the fixture was reset and the
corrected import/restore passed. The blob exporter still emits the optional
libgssapi warning but exits successfully and its archive passes hash verification.

The full hardened regression passed: 437 primary tests plus 13 untouched-fresh-board
tests, zero failures, and one intentionally separate rate-limit skip. Primary
runtime was 1,784 seconds and the runner exited zero. Kernel checks passed for
all five fresh services before the suite. The broad run used app `b47f2af500b7`,
PostgreSQL `a85c65ea3559` and Seaweed `cf1eb82b4846`. Final app `cfc92592ae52`
restores the retained Bookworm plugin package: its backend/frontend layers match
the broad-run image, and its complete filesystem and configuration match the
previously scanned `8de529c3d6d2` app. The final app separately passed restored-data,
notices, runtime-hardening and 32 actual MCP checks. `app-image-equivalence.json`
and `artifact-manifest.json` retain full identifiers; no second broad run is claimed.
The evaluated app scan remains zero High/Critical, 34 Medium and five Low findings.

Owned regression/restore containers, networks and synthetic volumes were removed,
as were the rejected Trixie MCP, superseded rehearsal app and test image tags.
The live services stayed healthy; the original database volume and exact retained
rollback image were verified unchanged. Independent code review found no release
blocker. No assertions, timeouts or authority checks were weakened to obtain passes.
Evidence is retained under output/alpha-hardening-20261201/. No live deployment,
public visibility or owner residual-risk acceptance is included. XML/parser,
local-utility and remaining operating-system findings and Seaweed's OpenPGP
Unknown remain explicit release decisions.
