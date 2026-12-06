# Public-alpha approval packet — 6 December 2026

**Review packet prepared; publication is not approved.** This record concerns
source visibility, not deployment of a publicly reachable AgentBoard service.
The reviewed runtime/tool baseline is main `8c3d811`; the owner's README paragraph
removal is the separate normal commit `791f4cd`, pending merge approval. No history
rewrite was performed. Final preparation changes must receive their own exact
revision/artifact verification before publication.

## Intended scope and support

AgentBoard is an early alpha for a single self-hosted API instance and trusted
participants. Start with fresh credentials, disposable data and loopback access.
Public source availability is not approval for public Internet hosting, untrusted
multi-tenant use, arbitrary extensions or production workloads. Projects and
ownership records organize accountability; they do not isolate project data.
Private messages use participant authorization but are not end-to-end encrypted.

Use the [setup runbook](../local-setup.md), preserve paired database/attachment
backups and test restoration before relying on them. Optional workers, hooks,
provider integrations and host execution require separate configuration and
permissions. No availability, response-time, stable-maintenance or bounty promise
is made. Vulnerabilities should be reported through [SECURITY.md](../../../SECURITY.md).

Native zoom and screen-reader acceptance remains deferred, as does broader
fresh-machine/other-host acceptance. Native Codex activation, controlled update,
rollback and the latest ownership-tool update have been checked on one PC in an
isolated profile; those results do not establish every host or network topology.

## Current evidence and its limits

| Area | Evidence | Limit |
| --- | --- | --- |
| Main and ownership update | Remote main readback `8c3d811`; 46 MCP tests, 26 packaging tests, 19 wiki tests | One optional native executable test skipped; separate owner-reported desktop checks passed |
| Latest desktop acceptance | `assistant-coordinator`, adapter 0.5.0, release `codex-7cffce940c69d5970f72`, onboarding 7, three ownership tools exposed and read calls pass | Read-only; no live ownership transfer or general host acceptance claimed |
| Source history | Seven remote branches, no tags, 145 commits, single clean root `9516bb0`; author/committer identities use agentboardhq noreply addresses | Snapshot of named outgoing refs; not all GitHub metadata |
| Secret scanning | Gitleaks 8.30.1 scans of complete outgoing history and main tree | Each raw exit 1 contains only known invalid-key fixture `ca-check.test.mjs:79`; not a zero-finding claim |
| Starter documentation | Bundle 17, 32 selected pages with verified exact archive hashes | Reviewed offline snapshot; not fresh live approval of every page |
| Functional/security regression | Prior 1079 web tests and PostgreSQL refresh 447 primary + 13 fresh-board API tests, populated restore and privilege checks | Historical runs retain exact scopes; not relabelled as fresh tests of later documentation |

Private audit evidence is retained in `output/public-alpha-1503/`; no credentials,
private board exports or raw operational logs are added to release packages.

## Residual security conditions

The PostgreSQL OpenSSL refresh removed six High and 39 total scan rows in its
same-database comparison. Other findings remain; severity totals are not a security
certificate. See [the refresh evidence](postgres-refresh-20261206.md),
[security review](security-dependencies.md) and
[SQLite applicability](sqlite-triage-20261206.md).

The SQLite library defect is real. The inspected shipped consumers do not register
the affected authorizer boundary; that is an exact-configuration applicability
finding, not a package fix. Reassess upon consumer, extension, image or configuration
changes. A supported package update remains tracked. Host Docker/libseccomp risk is
separate from image-library applicability; no verified host fix is claimed here.

Existing owner exceptions cover only their documented installation and conditions,
expiring on 31 December 2026 or an applicable supported fix sooner. They are not
transferred to future operators. Current advisory/package availability and final
artifact inventory still require release-time reconciliation. Nothing in this
packet accepts new findings or widens the supported exposure.

## Current security refresh checkpoint

Preparation runtime commit `e30b2bf06c98448ddd1845c8fbea59c8a573c488`
updates only the app Dockerfile: OpenSSL/libssl3t64 to
`3.0.13-0ubuntu3.18` and seven util-linux-family packages to
`2.39.3-9ubuntu6.7` (bsdutils retains its `1:` epoch). Complete package manifests
show exactly these nine version changes, with no added or removed packages.

Using the same Trivy database updated 6 December at 18:54:25 UTC, app findings
change from 0 Critical / 0 High / 66 Medium / 5 Low to
0 Critical / 0 High / 51 Medium / 5 Low: 15 package/advisory identities removed,
none added. Four surviving OpenSSL rows change installed version only; they are
not new advisory identities. The [residual review](residual-security-20261206.md) records exact component
exclusions, maintenance constraints and unresolved native-library uncertainty.
New conditional findings have not been accepted by the owner. The scan does not assert vulnerability-free
software or extend the owner's installation-specific exceptions.

The scanned app image is
`sha256:fe1dee45d73b36166fec941aa1cecd0f526e8093835256a68a0897849f582ce5`.
Both primary and fresh-board API test images have identical filesystem layers
and runtime configuration excluding Compose labels. The populated synthetic
restore passed all 83 public table checks, migrations, runtime privileges,
attachment import/integrity, a new dump/all-table-count round-trip, and restart
persistence. Its isolated containers and volumes were removed successfully.
The updated image also passed .NET HTTPS with a matching trusted certificate and
rejected both hostname mismatch and untrusted issuer in a network-isolated fixture.
The full API regression completed with 447 primary and 13 fresh-board passes,
zero failures, zero cancellations and exit 0. One primary rate-limit test was
intentionally skipped because it requires the separate low-limit fixture. This
run does not claim that separate fixture was rerun. The runner removed its owned
containers, volumes, images and network; a subsequent project-scoped readback
found no remaining containers, volumes or network.

New SQLite advisory CVE-2026-145576 concerns the optional zipfile extension.
The exact shipped library has no zipfile module, aggregate or exported initializer;
in-memory probes reject all three SQL entry points. The complete image inventory
and reviewed consumer sources contain no extension implementation or registration.
Task #1504 records non-applicability for this exact image, not a fixed SQLite
package. Reopen for added SQLite consumers, extensions, untrusted SQL or archive
processing. The earlier real authorizer defect remains separately assessed.

Private evidence is under `output/public-alpha-1503/security/`, including
`app1505-image-equivalence.json`, the package/scan comparisons,
`restore1505/restore-summary.json` and the zipfile disposition/probes.

A network-disabled Trivy filesystem scan using the same current database and
including development dependencies recognizes 92 MCP and 260 frontend npm
packages, with zero reported advisories. Archive lockfile hashes match the current
source. The image scans recognize 98 Node packages and the API/.NET manifests
with zero language-package findings. This supplies a safe local dependency check
without sending the private inventory to npm. It is not an npm-registry audit or
proof that no vulnerability exists. The rejected external query was not retried.
Final packaging follows the final documentation revision and completed runtime checks.

## GitHub exposure inventory

Authenticated browser inspection found the repository Private at main `8c3d811`:
zero issues across all states; zero Actions workflow runs; one merged community
policy PR; no published releases or packages; Wikis and Discussions disabled.
The PR body and visible timeline contained policy/review evidence, no observed
credential or attached operational export. Its pre-merge wording is historical.
The classic branch-protection page lists no saved rules. The ruleset settings page
explicitly says no rulesets have been created and warns that enforcement on this
private repository requires a GitHub Team organization account. Administrator
access is available; no rule enforcement or successful required checks are claimed.
The settled project inventory has no linked projects (zero open and closed). The
separate historical repository remains Private.

The tracked binary inventory contains three README screenshots and one decorative
hero PNG. Visual inspection found demo content and no visible credentials or
private operational data. The screenshots depict an earlier UI revision; the
README now labels that limitation rather than presenting them as current UI.

All 145 outgoing commits were inspected through authenticated commit-detail pages:
each showed zero commit comments. Five history pages covered 35/35/35/35/5
commits; the complete SHA set matched local outgoing history. Historical binary
inspection covered all 1,308 blobs (20,259,784 bytes): the only four NUL-containing
objects were the same four reviewed PNGs, without ancillary metadata or trailing
data. This completes the inspected outgoing-history/comment surfaces, not a
promise about future changes. Zero Actions runs is not passing CI. Final
source/package scans must cover subsequent preparation revisions.

## Transition plan for owner review

1. Review the final source SHA, package checksums and private verification manifest
   recorded alongside this packet. Exposure inventory, current offline advisory
   review, supported-fix regression, populated restore and TLS checks are complete
   within their stated scopes. Recheck if the source, artifacts or remote surfaces
   change before publication.
2. Review this support/risk statement and the final documentation diff. Keep known
   limitations visible. Decide whether the resulting scope is suitable for the
   first public source alpha.
3. Prepare concrete GitHub protections under [the enforcement guide](../../../.github/REVIEW_ENFORCEMENT.md).
   Preserve manual CI unless the owner explicitly changes that policy. Obtain real
   successful run/job names and trusted publishing source before requiring checks;
   names in workflow YAML alone are not verified statuses.
4. Resolve the owner-only review exemption without exempting required checks,
   force-push or deletion protections. If GitHub cannot express that scope, present
   the actual alternatives to the owner rather than enabling a broad bypass.
   Native bypass is merger-actor based, not PR-author based; the two-ruleset proposal
   needs an explicit manual-policy decision or a separately reviewed author-aware
   invariant check before claiming an author-only exception is enforced.
   The independent reviewer roster is empty: non-owner contributions wait for
   eligible reviewers; owner-operated agents do not count as separate people.
5. Obtain explicit visibility authorization, impose a short merge/write freeze,
   then activate and read back the chosen protections at the authorized transition.
   Test insufficient/stale approvals, missing/failed checks and prohibited pushes
   on disposable equivalents. Retain the freeze on failure.
6. Publish only the separately approved source/tag/assets. Changing repository
   visibility does not authorize deployment or updating anyone's installed plugin.

## Concrete go/no-go

**No-go for publication now.** Technical preparation supports owner review; it
does not substitute for the following decisions and transition validation:

- Review and accept or defer the newly reconciled conditional native-library and
  maintenance risks in the [residual assessment](residual-security-20261206.md).
  Earlier installation-specific acceptance is not silently extended.
- Choose the documented owner-bypass boundary: manual enforcement of own changes
  only, or a separately reviewed author-aware required check. No broad bypass
  or automated reputation system is implied.
- Approve the exact local preparation revision for any private push/merge; the
  earlier specific push rejection remains respected. Main is still `8c3d811`.
- Before lifting a publication freeze, obtain actual trusted CI contexts, activate
  and test the chosen protections under separate authorization, and obtain an
  explicit source-visibility/release decision. No workflow run or enforcement
  success is inferred from configuration alone.

The native zoom/screen-reader and broader host/device limitations remain disclosed
rather than silently treated as completed. Final artifact identities are external
verification receipts to avoid a document/ZIP self-checksum cycle.
No deployment, public release, visibility change or protection activation is
performed by preparing this document.
