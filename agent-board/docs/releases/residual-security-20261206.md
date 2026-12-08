# Residual security review — 6 December 2026

This is an exact-artifact assessment for public-alpha preparation, not new risk
acceptance, a promise of exploit absence, or authorization to deploy or publish.
The [approval packet](public-alpha-readiness-20261206.md) records remaining gates.

## Artifacts and evidence

| Image | SHA256 |
| --- | --- |
| App after supported fixes | `fe1dee45d73b36166fec941aa1cecd0f526e8093835256a68a0897849f582ce5` |
| Accepted MCP payload | `955ed3123231d3bc72458d17478dc8f7de2fed6c8b7ef85bf177784bc8df64f3` |
| PostgreSQL after OpenSSL refresh | `f66d818edccff25341b2eaf33cd51539a97791c5205697030eb72d0184b90d81` |
| Seaweed | `dde6097351e34079f2a2d4029ce8508b87b6d8cd902e92596283933941cb762d` |

Trivy database: 6 December 2026, 18:54:25 UTC. The updated app has zero
Critical/High, 51 Medium and five Low rows. Fifteen package/advisory identities
were removed by the supported package refresh, with none added in the same-DB
comparison. This does not resolve every retained row. The older 2 December named
inventory is historical; its acceptance only covers the documented installation.

Comparing against that inventory identifies 25 app, three MCP and eight PostgreSQL
rows requiring reconciliation. This is not a claim that all advisories were just
published. The two PostgreSQL SQLite entries have separate assessments below.

Read-only filesystem inspection covered all 746 app, 695 MCP and 1,011 PostgreSQL
ELF files, without unsupported architectures or sectionless files. Evidence retains
file hashes, direct dependencies and selected imports/markers. Dynamic imports,
string absence and managed first-party code are not sufficient to exclude all
internal or compiled native paths. The inspection used never-started disposable
containers; no live data or services were touched.

## Newer app findings

| Advisory / rows | Trigger and assessment |
| --- | --- |
| CVE-2026-91094 / 1 | Quilt source-package extraction. The shipped app has no dpkg-source. Not applicable to its supported runtime; reassess if source-build tools are added. |
| CVE-2026-40558 / 1 | Perl Net::FTP passive connection redirection. The shipped app has no Net/FTP.pm. App-only component exclusion; PostgreSQL contains the module and is not covered by this exclusion. |
| CVE-2026-95690 / 2 | DTLS fragment memory exhaustion. AgentBoard uses HTTP/TLS, not DTLS. The openssl utility does support DTLS, so arbitrary operator utility use remains outside this exclusion. |
| CVE-2026-121481 / 2 | EVP_EncodeBlock with a near-INT_MAX input can overflow output. Vendor excludes ordinary TLS/QUIC/CMS paths; no external ELF import was found. Internal/dynamic calls are not globally excluded. Keep as a conditional library risk. |
| CVE-2026-137326 / 1 | ICU x11-compound-text converter cloning/substitution can corrupt heap memory. No first-party use or ucnv marker in .NET native ELF files was found, but ICU internal consumers exist. This is limited negative evidence, not proof of non-applicability. |
| CVE-2026-102010, 114690, 114691, 115455, 115456, 125709 / 18 | GCC/libstdc++ heap erase, parallel search, enormous boolean-vector allocation, wide bitset extraction, from_chars and file-stream failure paths. Templates/internal native consumers prevent a blanket exclusion. Retain crash/memory-corruption uncertainty; no supported fix is reported by the current scan. |

Fresh configured Ubuntu repository checks also show no newer candidate for the
listed ICU, GCC runtime, dpkg, Perl or OpenSSL packages after the supported refresh.
This establishes current package availability, not that every advisory is fixed.

The GCC rows are six advisories repeated across three source-related packages,
not eighteen independently demonstrated exploits. Nevertheless they remain open
conditional findings; a zero High/Critical total does not close them.

Vendor descriptions/status:
[dpkg](https://ubuntu.com/security/CVE-2026-91094),
[Perl FTP](https://ubuntu.com/security/CVE-2026-40558),
[DTLS](https://ubuntu.com/security/CVE-2026-95690),
[OpenSSL encoding](https://ubuntu.com/security/CVE-2026-121481),
[ICU](https://ubuntu.com/security/CVE-2026-137326),
[GCC heap](https://ubuntu.com/security/CVE-2026-102010),
[parallel search](https://ubuntu.com/security/CVE-2026-114690),
[boolean vector](https://ubuntu.com/security/CVE-2026-114691),
[bitset](https://ubuntu.com/security/CVE-2026-115455),
[from_chars](https://ubuntu.com/security/CVE-2026-115456),
[file stream](https://ubuntu.com/security/CVE-2026-125709).

## XZ/liblzma maintenance exposure

Three upstream advisories account for three MCP and six PostgreSQL rows:

- [GHSA-vhhh-g38j-pr8q](https://github.com/tukaani-project/xz/security/advisories/GHSA-vhhh-g38j-pr8q): LZMA2 encoding may corrupt output; small dictionaries can cause invalid reads.
- [GHSA-6237-3fq8-r2hg](https://github.com/tukaani-project/xz/security/advisories/GHSA-6237-3fq8-r2hg): an x86 BCJ filter buffer above 4 GiB can deadlock or corrupt output.
- [GHSA-jvh7-x64f-69mg](https://github.com/tukaani-project/xz/security/advisories/GHSA-jvh7-x64f-69mg): threaded encoder reinitialization can overflow or corrupt output.

Upstream 5.8.5 fixes these; the inspected Debian stable packages still lack the
fix. Fresh apt-get update/apt-cache policy checks in disposable containers confirm
installed and candidate versions match: MCP liblzma5 5.4.1-1+deb12u2; PostgreSQL
liblzma5/xz-utils 5.8.1-1+deb13u2. Do not mix unstable distro libraries into the release without separate
compatibility review. MCP Node has no direct liblzma dependency; apt/dpkg encoder
consumers are present. PostgreSQL has xz/zstd/apt/dpkg encoding utilities and
libxml2/systemd decoding consumers. Its server has transitive liblzma linkage,
so the library is not absent. pg_dump/pg_restore have no direct liblzma dependency;
the supported backup uses pg_dump -Fc, not xz. These are maintenance-path
limitations, not a universal non-applicability declaration. Avoid adding xz
compression or arbitrary package-building workloads until supported fixes are tested.

## SQLite and prior findings

CVE-2026-145577 is a real authorizer defect with no affected authorization boundary
in the reviewed consumers: see [the exact-source analysis](sqlite-triage-20261206.md).
CVE-2026-145576 requires the optional zipfile extension, absent from the inspected
image/library. The exact in-memory module/function/initializer probes fail as
expected, and consumer source/image inventories contain no extension registration.
Reopen both assessments upon changed consumers, extensions, untrusted SQL or
archive-processing paths. Neither assessment is a package fix.

Previously documented OS/XML/host conditions remain in the
[historical gate record](alpha-gates.md). The existing installation exception
expires on 31 December 2026 or an applicable supported fix sooner. It does not
transfer to future operators. Seaweed's retained OpenPGP advisory remains scoped
to the previously inspected, unchanged binary; no affected package was present.

## Recommendation and subsequent owner decision

The offline lockfile and runtime language-package scans report no advisories in
their recognized dependencies; their scope is recorded in the approval packet.
Keep preparation private until final tests/artifacts and risk decisions are reconciled. For source publication, disclose the conditional native-library
and maintenance risks rather than describing the images as security-clean. A
restricted trusted local alpha may be a reasonable owner decision, but it is not
permission for Internet-facing, untrusted multi-tenant, production or arbitrary
utility workloads. The owner subsequently accepted these documented conditions
for the restricted alpha with the existing limits and verified paired local
backup. The decision does not extend to other operators or broader exposure.
See the [current approval packet](public-alpha-readiness-20261206.md) for completed
CI/plugin checks and the remaining publication/protection gates.

Preserve memory/privilege/network limits and verified paired backups. Recheck
supported package availability before publication; new relevant fixes supersede
deferrals. Private evidence is under output/public-alpha-1503/security/residual1506/.
