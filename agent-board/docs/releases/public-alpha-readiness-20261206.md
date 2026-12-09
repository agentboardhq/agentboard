# Public-alpha approval packet — 6 December 2026

**Review packet prepared; publication is not approved.** This record concerns
source visibility, not deployment of a publicly reachable AgentBoard service.
Current checkpoint: 9 December 2026. Private main is
`9a48394e762e17f9b34bfc29a22f8149c77903be`. The change-aware workflow, ICU
security pin refresh and withdrawal test-barrier fix are merged through approved
head `e8b67d5`; eligible full PR CI passed all 15 jobs. No deployment or public
visibility change followed. The owner selected GitHub Free and retains the manual
own-change review exception. Remaining hosted acceptance and the exact activation
procedure are recorded in [the transition runbook](github-transition-20261209.md).
Final artifact identities are kept outside this document to avoid checksum cycles.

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
| Main and eligible full PR CI | `9a48394`; [run 48155898941](https://github.com/agentboardhq/agentboard/actions/runs/48155898941) passed all 15 jobs on approved head `e8b67d5`; merge tree identical | 32m26s; earlier failures retained; ruleset enforcement not yet active |
| Latest desktop acceptance | `assistant-coordinator`, adapter 0.5.0, release `codex-701b7ba3259fc2d9d5cc`, onboarding 7, three ownership tools exposed and read calls pass | Read-only; no live ownership transfer or general host acceptance claimed |
| Source history | Nine remote branches, no tags, 156 commits, single clean root `9516bb0`; author/committer identities use agentboardhq noreply addresses | Snapshot of named outgoing refs; not all GitHub metadata |
| Secret scanning | Historical Gitleaks 8.30.1 scans of the then-outgoing history and exact 44b83a1 source/plugin packages | Each raw exit 1 contains only known invalid-key fixture `ca-check.test.mjs:79`; not a zero-finding claim |
| Starter documentation | Bundle 17, 32 selected pages with verified exact archive hashes | Reviewed offline snapshot; not fresh live approval of every page |
| Functional/security regression | Prior 1079 web tests and PostgreSQL refresh 447 primary + 13 fresh-board API tests, populated restore and privilege checks | Historical runs retain exact scopes; not relabelled as fresh tests of later documentation |

Private audit evidence is retained in `output/public-alpha-1503/`,
`output/alpha-packages-20261207/` and `output/public-content-20261208/`; no credentials,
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
The owner subsequently accepted these documented residual conditions for the
restricted alpha, with existing limits and verified local paired backups. This
does not assert vulnerability-free software, transfer acceptance to other operators
or permit Internet-facing deployment. Expiry remains 31 December 2026 or an
applicable supported fix sooner.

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

## Historical GitHub exposure inventory (8 December, before PR 2)

Authenticated browser inspection on 8 December found main `44b83a1`, nine branches
(all other branches have zero commits ahead of main), no tags, zero issues across
all states, one merged policy PR with zero discussion comments/reviews, no releases,
no packages and no linked projects. Wikis and Discussions remain disabled. The
separate historical repository remains private. The original PR body contains
pre-merge/manual-CI wording; it is a dated historical record, not current policy.

Actions now lists three runs: failed, cancelled and successful, respectively. The
successful run has all 12 original jobs green; it is not acceptance of the new
change-aware gate. No uploaded release assets are claimed. Actions logs contain
synthetic CI test output; the exposure inventory is not a new line-by-line audit
of every hosted log. Never insert credentials or operational exports into CI output.

No classic rule was saved at the prior inspection; a fresh ruleset readback still
says none have been created and displays the private-plan enforcement warning.
Default workflow tokens are read-only, Actions PR approvals are off and private
fork workflow execution is disabled. No settings were changed. The prepared
[protection plan](../../../.github/protection-plan/README.md) preserves these
boundaries and requires public-transition readback/negative tests. SSH remote reads
failed with publickey during this check; remote inventory used authenticated UI.

The tracked binary inventory contains three README screenshots and one decorative
hero PNG. Visual inspection found demo content and no visible credentials or
private operational data. The screenshots depict an earlier UI revision; the
README now labels that limitation rather than presenting them as current UI.

At the 6 December checkpoint, all 145 then-outgoing commits were inspected through authenticated commit-detail pages:
each showed zero commit comments. Five history pages covered 35/35/35/35/5
commits; the complete SHA set matched local outgoing history. Historical binary
inspection covered all 1,308 blobs (20,259,784 bytes): the only four NUL-containing
objects were the same four reviewed PNGs, without ancillary metadata or trailing
data. These are historical inspection counts, not a fresh inspection of later comments.
The later preparation and CI commits add 11 commits through main44b83a1. Final
source/history/package scans must cover the exact new preparation revision;
remote metadata must be rechecked if it changes before publication.

## Transition plan and remaining gates

The owner has accepted the documented restricted-alpha risks and selected manual
own-change discipline for the native actor-based review bypass. These decisions
are complete; they are not independent review quorum or a general security warranty.
The reviewer roster remains empty: non-owner contributions wait for eligible humans.

1. Review the final pre-transition documentation candidate and refreshed content
   evidence. Automatic change-aware PR checks are already merged; full manual
   release mode remains available.
2. Record hosted docs/UI selection and missing/cancelled gate results in the
   transition runbook. Full eligible PR acceptance already passed on `e8b67d5`.
   These prove CI behavior, not currently unavailable private Free-plan enforcement.
3. Refresh exact source artifacts/checksums after final revision approval. Plugin
   inputs remain unchanged from the verified `codex-701b7ba3259fc2d9d5cc` package;
   verify byte identity before carrying forward its native acceptance.
4. Review the two-layer protection plan, impose a merge/write freeze and obtain
   explicit visibility/protection authorization. Activate and read back rules at
   the authorized transition; verify owner/non-owner approvals, invalidation,
   failed/missing/cancelled checks and prohibited pushes on disposable equivalents.
   Keep the freeze if selective enforcement cannot be demonstrated.
5. Publish only separately approved source/tag/assets. Repository visibility does
   not authorize deployment, plugin installation or a service exposure change.

**No-go for publication now:** final documentation changes require review,
protections require activation/negative tests, and visibility still needs explicit
owner authorization. No additional risk decision is invented merely because prior
documentation was stale. Native zoom/screen-reader and broader host/device checks
remain disclosed deferrals. Current dependency-fix availability must be reconciled
at the actual transition; this content check is not a fresh vulnerability database scan.
