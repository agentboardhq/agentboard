# MCP Trixie evaluation

Evaluation date: 2026-12-01. **Trixie was tested but is not selected for the alpha.**
The candidate integration was reverted in `f83ba90`; the alpha retains the patched
Node 24 Bookworm image. This is a conservative release recommendation, not an
acceptance or suppression of either image's residual findings. Both images run
Node 24.23.0, so this experiment changes the OS baseline rather than updating Node.

## Evidence and identities

These are private workspace evidence paths, relative to the workspace containing
the repository. They are not distributed with this document. The IDs below are
Docker image IDs from `Metadata.ImageID`, not Trivy artifact IDs or base-image
manifest digests. Times are scan-report `CreatedAt` values, not image build times.

| Image | Docker image ID | Scan report created (UTC) | Private report |
| --- | --- | --- | --- |
| Bookworm baseline | `sha256:05c331ce6796bb0e4933c28ad7c8bab2544bee5978c7e982869774fa2e2c6891` | 2026-12-01 18:16:04.963512297 | `output/alpha-security-20261201/final-mcp.json` |
| Trixie candidate | `sha256:e01bee11e7f94a7c2adcc2d633eb3de31745e9f0d7dff5ef616312560f2ee39b` | 2026-12-01 22:33:33.957129807 | `output/alpha-hardening-20261201/mcp-trixie.json` |

The candidate uses `node:24-trixie-slim` index digest
`sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143`,
with `libzstd1=1.5.7+dfsg-1+deb13u1` and
`login.defs=1:4.17.4-2+deb13u1`, `passwd=1:4.17.4-2+deb13u1` upgrades.
It preserves production-only npm installation, npm removal, license copying and
the non-root `node` user. It does not carry Bookworm package pins into Trixie.

## Exact high/critical comparison

| Scan | High rows | Critical rows | Distinct high/critical advisory IDs |
| --- | ---: | ---: | ---: |
| Bookworm | 32 | 1 | 9 |
| Trixie | 50 | 0 | 13 |

There are four removed advisory IDs, eight added and five retained. Comparing
`(VulnerabilityID, PkgName)` keys gives 19 removed and 36 added keys: a net increase
of 17 rows. Debian source-package matches repeat across binary packages; a row is
not an independent exploit. These counts cover HIGH and CRITICAL only.

### Removed advisories

| Advisory | Old rows | Assessment |
| --- | ---: | --- |
| [CVE-2026-53613](https://security-tracker.debian.org/tracker/CVE-2026-53613) | 8 | Restricted mount target race; Debian marks installed Trixie util-linux `2.41.5-0+deb13u1` fixed. |
| [CVE-2026-53615](https://security-tracker.debian.org/tracker/CVE-2026-53615) | 8 | Crafted DOS partition metadata parsing; the same Trixie version is fixed. |
| [CVE-2026-41992](https://security-tracker.debian.org/tracker/CVE-2026-41992) | 1 | Crafted LZW/LZH decompression sequence; Trixie gzip `1.13-1+deb13u1` fixes it. Bookworm is postponed. |
| [CVE-2023-45853](https://security-tracker.debian.org/tracker/CVE-2023-45853) | 1 | MiniZip code associated with the zlib source package. Runtime inspection found MiniZip absent from the old artifact. Removing this critical scan row does not establish removal of reachable critical functionality. |

Both old util-linux advisories repeat across `bsdutils`, `libblkid1`, `libmount1`,
`libsmartcols1`, `libuuid1`, `mount`, `util-linux` and `util-linux-extra`.

### Added advisories

| Advisory | New rows | Assessment and remaining uncertainty |
| --- | ---: | --- |
| [CVE-2026-76642](https://security-tracker.debian.org/tracker/CVE-2026-76642) | 9 | Mount helper posthooks; vulnerable code introduced after Bookworm. Trixie remains affected. |
| [CVE-2026-78408](https://security-tracker.debian.org/tracker/CVE-2026-78408) | 9 | `nsenter --join-cgroup` privilege handling; code introduced in v2.40. Exploitation requires privileged execution against attacker-controlled state. |
| [CVE-2026-78409](https://security-tracker.debian.org/tracker/CVE-2026-78409) | 9 | `X-mount.subdir` path traversal. Debian marks Trixie affected, but the upstream version description needs reconciliation; do not suppress automatically. |
| [CVE-2026-119373](https://security-tracker.debian.org/tracker/CVE-2026-119373), [CVE-2026-119374](https://security-tracker.debian.org/tracker/CVE-2026-119374), [CVE-2026-119379](https://security-tracker.debian.org/tracker/CVE-2026-119379) | 3 | One row each in `libsqlite3-0` 3.46.1-7+deb13u2. FTS5/session-extension paths; fixed upstream in 3.54.0. MCP reachability is unproven. |
| [CVE-2026-107494](https://security-tracker.debian.org/tracker/CVE-2026-107494), [CVE-2026-124709](https://security-tracker.debian.org/tracker/CVE-2026-124709) | 4 | Two rows each, in `libssl3t64` and `openssl-provider-legacy` 3.5.9-1~deb13u1. QUIC memory exhaustion; upstream rates LOW while the scan rates HIGH. Bookworm's older OpenSSL lacks the affected feature paths. MCP reachability is unproven. |

The three added util-linux IDs each match `bsdutils`, `libblkid1`, `liblastlog2-2`,
`libmount1`, `libsmartcols1`, `libuuid1`, `login`, `mount` and `util-linux` at
`1:2.41.5-0+deb13u1`.

For 78409, the [upstream advisory](https://github.com/util-linux/util-linux/security/advisories/GHSA-8f2p-47x3-43mv)
describes affected versions starting at 2.42 and fixes including 2.41.6 and 2.42.3.
Debian backports and the exact installed code need checking before resolving that
discrepancy. OpenSSL announces 3.5.10 fixes in its
[November 24 advisory](https://openssl-library.org/news/secadv/20261124.txt) and
[November 17 advisory](https://openssl-library.org/news/secadv/20261117.txt).
Announced upstream fixes do not prove a Debian package is available. Node's
embedded OpenSSL and the distro shared library must be assessed separately.

### Retained advisories

The retained IDs are [ACL CVE-2026-54369](https://security-tracker.debian.org/tracker/CVE-2026-54369),
[systemd CVE-2026-16742](https://security-tracker.debian.org/tracker/CVE-2026-16742),
[ncurses CVE-2025-69720](https://security-tracker.debian.org/tracker/CVE-2025-69720),
[Perl CVE-2026-9538](https://security-tracker.debian.org/tracker/CVE-2026-9538) and
[util-linux CVE-2026-78410](https://security-tracker.debian.org/tracker/CVE-2026-78410).
Their Trixie row counts are respectively 1, 2, 3, 1 and 9 (16 total).
The old util-linux match had eight rows; changed binary package membership also
contributes to the exact-key comparison. Observations that homed or Archive::Tar
were absent from the old image must be revalidated for a new image.

## Regression evidence

Private evidence is in `output/alpha-hardening-20261201/`:

- `mcp-unit-concurrent-failed.log`: **43 passed, 1 failed**. The provenance adapter
  test hit an SDK request timeout of 60 seconds. The log also reports
  `Failed to load CA certificates off thread: resource temporarily unavailable`.
- `mcp-unit.log` and `mcp-unit.py`: **44 passed, 0 failed** with
  `--test-concurrency=1`, under the same 512 MiB memory and 128-PID limits,
  `no-new-privileges`, dropped capabilities and disabled external networking.
  The previously failing provenance test passed in approximately 507 ms.

Nine concurrent test-file processes, plus their spawned adapter processes, share
one container's resource budget. The warning and successful serialized run
strongly support aggregate process/thread pressure as the cause. Exact PID
exhaustion versus memory/thread allocation is not established without cgroup
event evidence. This workload is different from one normal adapter container;
the failed concurrent run remains a failed run and is retained as evidence.

Both images subsequently passed 32 actual-board checks covering 80 tools against
the separate restored PostgreSQL 19 fixture, with the same MCP runtime limits.
The runtime verifier confirmed non-root identity, zero effective capabilities,
no-new-privileges and kernel resource limits. A back-to-back Bookworm run received
HTTP 429 from the fixture's rate limiter; after restarting only that disposable
app, all 32 checks passed without changed assertions. See `mcp-smoke-trixie.log`,
`mcp-hardened-bookworm.log` (failure) and `mcp-hardened-bookworm-retry.log`.

## Release decision

Retain the patched Bookworm baseline for this alpha while tracking its existing
residual findings. Trixie removes real bugs but also adds vulnerable feature code
and dependencies requiring new dispositions. A zero-critical summary alone is
insufficient evidence that this trade improves the deployed MCP security posture.

Before reconsidering Trixie, identify consumers of the SQLite and distro OpenSSL
libraries, resolve the util-linux version discrepancy, check available Debian
fixes, and validate privilege hardening and actual workload behavior. Any residual
risk acceptance belongs to the owner and must name the exact artifact and scope;
this evaluation does not grant it. Revisit when fixes or reachability evidence
change, and no later than 2026-12-31 if the decision remains open.
