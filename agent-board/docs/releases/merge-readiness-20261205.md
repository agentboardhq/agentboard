# Private-main merge readiness — 6 December 2026

This checkpoint supersedes the older bounded-candidate status. It does not
authorize publication, a tag, a main merge or a live deployment.

## Candidate and verified checks

The owner-authorized broader UI was integrated at `156756b`, with evidence at
`bcdb604`. The compatible SignalR transitive dependency `ws` was then updated
from 7.5.13 to 7.5.14 at `2ba10d2` to address GHSA-37g9-w4hg-h9qr.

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

## Remaining verification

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
- PostgreSQL now has available OpenSSL fixes: `libssl3t64`, `openssl` and
  `openssl-provider-legacy` 3.5.9 → 3.5.10 for CVE-2026-107494 and CVE-2026-124709.
  Rebuild/rescan and regression/restore verification remain required. Go stdlib
  rows must be reconciled with the previous gosu reachability disposition rather
  than assumed reachable or silently waived. Existing local risk acceptance does
  not automatically cover new findings or a general public release.
- Source/plugin packages and source/history secret scans at `b8388ea` passed:
  both raw secret scans exit 1 solely for the documented invalid-key fixture
  `ca-check.test.mjs:79`, with no additional findings. The private candidate was
  pushed/read back and main remained `e934b120`. Final documentation-only evidence
  is repackaged separately so source hashes refer to the committed final revision.
- Fresh GitHub protection readback remains unverified: `gh` was unavailable and
  browser initialization failed. The owner's review exception does not imply
  that automated protections or required CI checks are enforced.

Native zoom and screen-reader acceptance is explicitly owner-deferred (#1485).
Public-transition protection activation and negative checks (#1373/#429), general
public risk disclosure and explicit publication approval remain separate gates.
Latest local deployment is also separate and must preserve connections, paired
backup and rollback. No publication or live-service change was performed here.

Local evidence: `agent-board/output/merge-gates-20261205/`. Earlier failed or
interrupted checks are retained rather than relabelled as successful.
