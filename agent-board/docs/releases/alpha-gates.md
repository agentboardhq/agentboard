# Alpha release gates — 2 December 2026

The current private-merge assessment is in
[merge readiness](merge-readiness-20261205.md), including the combined UI candidate
and completed same-PC native plugin trial. The tested-image inventory below is a
dated deployment/security baseline, not the current source revision or a newly
built combined-UI image. Public release and local deployment remain separate gates.

This is the historical 2–3 December disposition summary. Older dated sections in `alpha.md` and
`security-dependencies.md` retain historical evidence; their statements that no
risks have been accepted or that Seaweed remains unreviewed are superseded here.
The repository remains private. Preparation is not public-release approval.

## Scoped feature work — 5 December 2026

The owner relaxed the blanket feature freeze for changes that improve alpha
completeness and reliability. Priorities are completing advertised task-parent
operations, preserving editor drafts and correcting UI interaction defects.
Unrelated roadmap expansion remains deferred. New behavior must pass its relevant
regression and authorization checks before integration; older candidate evidence
below does not certify these new changes. Live deployment and publication remain
separate decisions.

## Integration and existing-installation decision — 3 December 2026

The owner authorized private integration of the tested fixes and initial community
review policy. Policy adoption does not represent two independent human audits;
see [the adoption record](../../../.github/REVIEW_ENFORCEMENT.md).

On 2 December the owner separately accepted the explained remaining library,
XML/XSLT, image and host libseccomp risks for the existing trusted LAN/HTTPS
working installation, including its real data. A verified local paired backup was
accepted in place of an off-host copy for now, with the single-PC recovery risk
explicitly explained. Expiry remains 31 December 2026 or availability of a supported
relevant fix, whichever is earlier. This is installation-specific acceptance,
not remediation, a blanket guarantee for other deployments or public-release approval.

The updated installation passed final paired restore with matching public-table
counts, runtime privilege checks, attachment integrity, health, hardening and
authenticated native MCP checks. A new PostgreSQL 19 backup was independently
restored offline. Original data/configuration/images remain retained for rollback.
After a host restart on 3 December, a private deployment's fixed internal API IP
collided with the proxy's dynamic address. Removing internal IP pins and retaining
stable service DNS aliases restored connectivity without changing public endpoints.
The repository Compose recipe did not contain those private IP pins. Recovery was
verified through HTTPS with the existing CA and hostname checks, then native MCP.

The inventory below retains the original release dispositions. Entries labelled
pending are now accepted only for the explicitly described existing installation;
they do not become fixed or universally acceptable. General publication gates,
reviewer enrollment and GitHub enforcement remain open.

## Tested candidate

Runtime source is `2761a911bd6811eb46b1b980d42a55bb5de98a93`. The clean history
starts at `9516bb09832b6d125f863e546f0447689f4b6833`; historical development history
must not be merged into this release repository. First-party code/plugins use
MIT with copyright holder `agentboardhq`; third-party licenses remain applicable.

| Component | Exact tested image SHA256 |
| --- | --- |
| API | `5644ad8133c093ac3d7175b3290a75d72d453abff8b70cdf96f990571d45afe8` |
| PostgreSQL | `a85c65ea35593c36b82ec64b2bb5f70e494cc49b576c6effbc5000dff811e5ce` |
| MCP | `05c331ce6796bb0e4933c28ad7c8bab2544bee5978c7e982869774fa2e2c6891` |
| Blob store, original regression | `cf1eb82b4846788b4cd69ac4ce94a57aa076af2494e48f9e61d4981a1a11bf5a` |
| Blob store, patched and restore-verified | `dde6097351e34079f2a2d4029ce8508b87b6d8cd902e92596283933941cb762d` |

The candidate passed 437 primary and 13 fresh-board API tests, zero failures,
and one intentional separate rate-limit skip. Runtime/migration privilege
separation, populated paired restore, restart persistence and 32 actual MCP
checks covering 80 tools passed. Earlier native two-agent onboarding applies to
unchanged host/plugin behavior. Documentation reconciliation is not another full
regression run. The later blob-only package update has the targeted verification
below; it is not represented as a new full API regression.

## Refreshed scan and supported fix

Trivy 0.76.2 downloaded the database updated 2 December 2026 at 12:55:38 UTC.
The new inventory introduced CVE-2026-140044 in three BusyBox package rows in
the blob image. Alpine's supported `busybox`, `busybox-binsh` and `ssl_client`
1.37.0-r32 updates remove those rows in a same-database rescan. The recipe pins
all three versions. No live service was updated during this verification.

The Seaweed binary SHA256 remains
`15ebaea3d0150255216809f38f8f003b79a8c170d86fa9f59da0233685816d85`.
Existing attachment read-back, import and restart verification passed using the
real restored snapshot. The first verification harness incorrectly selected the
build's config digest instead of Docker's image ID; it failed before replacement,
was corrected, and all checks then passed. The optional libgssapi warning remains
with successful blob-verifier exit and zero missing objects.

| Artifact | Critical | High | Medium | Low | Unknown |
| --- | ---: | ---: | ---: | ---: | ---: |
| API | 0 | 0 | 35 | 5 | 0 |
| PostgreSQL | 2 | 96 | 161 | 171 | 16 |
| MCP | 1 | 32 | 108 | 93 | 9 |
| Patched blob store | 0 | 0 | 0 | 0 | 1 |

The [named per-package inventory](alpha-findings-20261202.csv) preserves all
scanner rows and separates earlier accepted/non-applicable entries from pending
decisions. After the recorded exclusions, **561 package rows / 264 distinct
artifact-advisory combinations remain pending**, separate from host libseccomp.
Scanner severity changes do not create an acceptance. No broad suppression was
added. The PostgreSQL scanner's fixed-version rows concern embedded Go components
already assessed against exact gosu functions; they are not 61 available Debian
package updates.

New lower-severity scope includes API libzstd CVE-2026-124851, PostgreSQL OpenSSL
CVE-2026-120666 and MCP shadow-utils CVE-2026-135901. OpenSSL's advisory requires
a particular AES-SIV AAD ordering and excludes its own TLS/QUIC/CMS paths; this
narrows investigation but does not certify every consumer. Ubuntu still lists
the zstd issue as needing evaluation. Neither new advisory is silently waived.
Sources: [Ubuntu zstd](https://ubuntu.com/security/CVE-2026-124851),
[OpenSSL advisory inventory](https://openssl-library.org/news/vulnerabilities-3.5/).

## Security decisions already recorded

The owner accepted six PostgreSQL libxml2 advisories and eighteen OS
artifact/advisory combinations for the exact assessed PostgreSQL/MCP images.
The original High/Critical inventory contains 131 package rows: 42 have scoped
non-applicability evidence; 89 are covered by those restricted exceptions.
Counts describe the original inventory, not guaranteed future scanner output.

The six XML advisories are CVE-2026-6653, CVE-2026-86138, CVE-2026-86140,
CVE-2026-86142, CVE-2026-86143 and CVE-2026-86144. Exceptions expire on
31 December 2026 or availability of a supported relevant security fix, whichever
comes first. They require trusted local evaluation, non-sensitive/disposable
data, loopback access, unpublished storage, tested hardening, no untrusted
SQL/XML/extensions or arbitrary administrative/utility execution, and verified
paired off-host backups. Changed artifacts, inputs, privileges or exposure need
reassessment. Hardening is mitigation, not remediation.

Exact gosu analysis supports non-applicability, rather than acceptance, for its
reviewed findings. Seaweed GO-2026-5932 is likewise not affected on the exact
artifact: matching binary/source analysis found no affected OpenPGP packages.
Neither conclusion is a global suppression or applies automatically to upgrades.

## Decisions still required

| Gate | Remaining action |
| --- | --- |
| Lower-severity library/utility findings | Decide the named inventory by actual use and consequences; the earlier High/Critical exceptions do not cover it. Core runtime/TLS, maintenance tools and optional authentication can still carry crash, corruption, disclosure or authentication risks. |
| Additional XML/XSLT | Keep xml2 disabled and runtime unable to install native extensions. Source review narrows several paths but retains catalog, allocation-error/source-tracker uncertainty and optional XSLT exposure. No blanket parser waiver. |
| Image libseccomp | Thirteen conditional image/advisory entries remain after one version exclusion. Normal service linkage does not prove absence from maintenance or dynamically loaded code. |
| Host libseccomp | Separate decision: Docker Desktop's inspected newer installer still has the same library. No verified fixed host release or host exception has been recorded. |
| Publication | Resolve risks, review exact source/artifacts and disclosures, adopt the community PR policy and test enforceable protections, then obtain explicit owner go/no-go before visibility/tag/release changes. |

The host recommendation is to retain default seccomp and privilege/resource
limits while seeking an official fixed artifact or verified applicable
mitigation. Do not manually replace Docker VM libraries or claim a version-only
Desktop upgrade closes the issue. [The applicability report](../libseccomp-applicability.md)
documents what the default profile excludes and what remains unproven.

## Local upgrade is a separate decision

A real existing-board snapshot was restored into isolated PostgreSQL 19 and blob
volumes on 2 December. Candidate migration, runtime permission validation and
blob verification passed; every public-table row count was preserved. The copied
HTTP/background service was not started. This is stronger upgrade evidence than
synthetic fixtures alone, but is not a completed deployment or final cutover backup.

Use the [separate-volume upgrade procedure](../postgresql-upgrade.md). Capture a
fresh write-quiescent pair at cutover, preserve original volumes/config/images,
verify the destination before admitting writes, and retain an off-host copy.
After destination writes start, rollback requires reconciliation; simply
restarting the old board would lose those newer writes.

A board holding real working data or accepting LAN clients does not automatically
meet the non-sensitive, loopback alpha exception. Choose its access profile and
review its risks explicitly. A maintenance window is not a technical prerequisite;
backup consistency, recovery verification and avoiding two writable histories are.
