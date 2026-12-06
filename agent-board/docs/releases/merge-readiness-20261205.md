# Private-main merge readiness — 6 December 2026

Current status: private main was merged at `2ef5a79` on 6 December 2026; the local board was subsequently updated. The dated checkpoint below preserves its original scope. See [current documentation and plugin reconciliation](onboarding-ownership-20261206.md) and [SQLite applicability](sqlite-triage-20261206.md). No public release is implied.

This checkpoint supersedes the older bounded-candidate status. It does not
authorize publication, a tag, a main merge or a live deployment.

## Candidate and verified checks

The owner-authorized broader UI was integrated at `156756b`, with evidence at
`bcdb604`. The compatible SignalR transitive dependency `ws` was then updated
from 7.5.13 to 7.5.14 at `2ba10d2` to address GHSA-37g9-w4hg-h9qr.

The reviewed PostgreSQL refresh `c7dd42a` and its evidence `b9607e5` are now
integrated locally. Only three OpenSSL package pins changed at runtime. See
[PostgreSQL refresh evidence](postgres-refresh-20261206.md) for exact image IDs,
same-database comparisons, restore checks and GitHub policy verification.
This local advance has not been pushed; the last verified remote candidate is
`469df22`. Main remains at its last verified `e934b120` checkpoint.

SQLite applicability evidence `520a95c` is integrated without runtime changes.
The owner records #1490 as a follow-up for this exact supported setup; ongoing
supported-package tracking is #1492. See [the scoped SQLite assessment](sqlite-triage-20261206.md).

- Exact patched frontend: 86 files / 1,079 tests pass; production build and lint
  exit 0. Existing chunk-size and lint warnings remain.
- Final web and MCP npm audits report zero findings.
- After a successful API restore, the NuGet transitive vulnerability query exits
  0 with no vulnerable packages. This supersedes the integration-time NU1900
  metadata-access limitation, not the historical build log itself.
- UI integration evidence records 44 MCP tests, API build and targeted synthetic
  browser checks. See [the integration report](ui-integration-20261205.md).
- Main was fetched at `e934b120`; it is an ancestor of the candidate. At `bcdb604`
  the candidate was 99 commits ahead and zero behind.

## Managed plugin acceptance

The same-PC isolated native Codex trial is complete (#1396). The owner verified
`assistant-coordinator`, adapter 0.5.0 and onboarding version 6 at each stage:

| Stage | Native distribution release |
| --- | --- |
| Initial activation | `codex-ad2812a7123af8a8ed13` |
| Controlled update | `codex-16c6d93c3860d4970509` |
| Rollback | `codex-ad2812a7123af8a8ed13` |

Plugin versions were `0.2.1+board.` followed by the corresponding release.
The update was an explicitly labelled local metadata fixture, not a published
release. Current-version no-op, restored binding and original/extra backup hashes
were checked. The temporary setup relay was stopped. The normal connection,
backups and retained rollback artifacts were preserved. No further owner plugin
step is required for this bounded trial; other hosts and fresh machines remain
unverified. See [plugin distribution](../plugin-distribution.md).

## Security refresh and remaining gates

- Fresh full API regression on 6 December passes: 447 primary tests plus 13
  fresh-board tests, zero failures, exit 0. One separate rate-limit test is
  intentionally skipped in this configuration; its earlier dedicated result is
  historical. The runner rejected an overlapping subnet before running on checked
  `10.245.213.0/24`. Its containers, volumes, generated images and network were
  removed; post-run container/volume inspection found no remaining fixtures.
- Fresh container advisory inventory completed on retained image IDs using the
  database updated 5 December at 19:07 UTC. API baseline: 0 High/Critical;
  PostgreSQL: 96 High/2 Critical; central MCP and accepted managed-plugin image:
  each 16 High/1 Critical; blob image: 0 High/Critical. These are package finding
  counts, not counts of reachable exploits. Reports retain exact IDs and database
  hash. This is not a scan of a newly built combined-UI release image.
- PostgreSQL refresh #1489 is verified: three OpenSSL packages now use
  3.5.10-1~deb13u1. Rescanning baseline and patched images with the same 6 December
  database removes 39 rows, including six High findings, and adds none. Remaining
  90 High/2 Critical rows map to earlier component-specific dispositions; gosu
  and PostgreSQL server hashes are unchanged. This supersedes the older PostgreSQL
  inventory above without claiming the other images were rescanned again.
- A separate fresh run against the refreshed PostgreSQL image passes 447 primary
  plus 13 fresh-board tests, zero failures, one intentional separate-rate-limit
  skip. Populated synthetic restore, all 83 public-table counts, migrations,
  runtime privileges, blob integrity and restart pass. The API-test image has
  identical filesystem layers/runtime configuration to the scanned/restored image.
  These results do not imply that the live database was upgraded.
- SQLite CVE-2026-145577 remains a genuine Unknown package finding in both
  same-database scans. #1490 triage is complete: exact-library reproduction,
  all 1,011 ELF files and matching consumer source/patch inspection establish
  that the affected authorizer boundary is not used by the shipped consumers
  or supported PostgreSQL/Npgsql paths. The owner records it as a follow-up,
  not a private-alpha merge blocker for this exact configuration. #1492 tracks
  a supported fix and re-evaluation on component/configuration changes. This is
  not a package fix, blanket suppression or general-public risk waiver.
- Source/plugin packages and source/history secret scans at `b8388ea` passed:
  both raw secret scans exit 1 solely for the documented invalid-key fixture
  `ca-check.test.mjs:79`, with no additional findings. The private candidate was
  pushed/read back and main remained `e934b120`. Final documentation-only evidence
  is repackaged separately so source hashes refer to the committed final revision.
- GitHub policy-only review is complete. The owner reaffirmed the existing
  enforcement deferral; authenticated protection readback is not claimed or a
  new prerequisite imposed on this private assessment. CI remains manual and the
  owner exception changes only the independent-review quorum. Actual enforcement
  activation/readback/negative tests remain #1373/#429 at the authorized public
  transition. No settings, permissions, triggers or visibility were changed.

Exact packages and source/history scans for this documentation revision are
recorded in `agent-board/output/readiness-sqlite-20261206/`, with the full
source commit and SHA256 hashes in its manifest. This is local review packaging,
not an approved public release. No identified private-alpha blocker remains in
this reconciled checklist. Before merging main, approve the exact final local
revision, push the candidate under explicit authorization and recheck main has
not advanced; resolve any newly introduced differences before the merge. The
owner review exception and manual checks remain in force. Do not describe the
image as clean or the general-public risk review as complete. #1492, deferred
native accessibility acceptance and public-transition enforcement remain follow-ups.

Native zoom and screen-reader acceptance is explicitly owner-deferred (#1485).
Public-transition protection activation and negative checks (#1373/#429), general
public risk disclosure and explicit publication approval remain separate gates.
Latest local deployment is also separate and must preserve connections, paired
backup and rollback. No publication or live-service change was performed here.

Local evidence: `agent-board/output/merge-gates-20261205/`. Earlier failed or
interrupted checks are retained rather than relabelled as successful.
