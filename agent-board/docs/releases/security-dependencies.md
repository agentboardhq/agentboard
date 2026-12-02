# Alpha dependency review — 1 December 2026

Current release decisions and remaining gates: [alpha gate summary](alpha-gates.md). Older dated sections below are historical evidence.

## Runtime database privilege separation — 2 December 2026

Task #1372 separates the long-lived API credential from the one-shot provisioning
and migration owner. Normal startup performs read-only permission/schema checks;
DDL and permission reconciliation run only through `--migrate`. The runtime role
cannot install extensions/native functions, assume owner authority, use server
files/programs, create schema objects, reset sequences, or rewrite the migration
ledger, covenant or audit history. Startup also rejects elevated memberships and
protected-column grants. This is a startup guard, not continuous enforcement
against subsequent operator changes. The migration owner remains privileged and
is never passed to the API. See [database permissions](../database-permissions.md).

Exact app image:
`sha256:5644ad8133c093ac3d7175b3290a75d72d453abff8b70cdf96f990571d45afe8`.
The two Compose regression images have different image identities but all `/app`
files match this candidate byte for byte; payload manifest SHA256 is
`6884f725d613f8dca371bb3c4190c6e3ff25f0de78411123a19c848b34c54686`.
PostgreSQL, MCP and blob images are unchanged. Both Trivy policies retain the
same 0 Critical/0 High/34 Medium/5 Low app inventory using the still-current
1 December 13:06:31 UTC database; no newer database or new risk waiver is claimed.

Validation passed: full API regression **437 + 13 fresh-board passes, zero
failures, one intentionally separate rate-limit skip**; isolated permission and
column-grant negative checks; historical migration adoption/refusal/rollback;
wiki importer 16/16; actual MCP 32 checks/80 tools; populated synthetic restore,
login, task/wiki/attachment integrity, hardening, restart persistence, a new paired
backup and a second restore into fresh volumes with recreated runtime credentials.
The fresh-cluster restores use `--no-owner --no-acl` and explicit grant reconciliation.
Runner tests 8/8 and backup script tests 10/10 pass. Both setup scripts generate
distinct secrets and refuse incomplete existing configuration without overwriting it.
Independent static review found no release-blocking defect.

Evidence is private under `output/alpha-db1372-20261202/`,
`output/alpha-db1372-restore/` and `output/alpha-db1372-wiki/`. Initial negative-test
identity-column error and obsolete runner mock were corrected; assertions now
exercise actual privilege denial and migration-startup failure respectively.
The existing optional libgssapi export warning persists with successful export
and restore/hash verification. Owned synthetic fixtures were removed. The live
board/database, Docker daemon and repository visibility were not changed.

This supersedes the older app artifact below. It does not deploy the new runtime
role to an existing board: that still requires a reviewed maintenance/backup
procedure. Host libseccomp work #1371 and outstanding scoped risk decisions remain
separate release gates.


## App package refresh — 2 December 2026

The candidate now pins `libssl3t64` and `openssl` to `3.0.13-0ubuntu3.17`, and
`ca-certificates` to `20261130ubuntu0.24.04.1`, preserving the existing ICU fix and
.NET runtime digest. The OpenSSL update fixes a PKCS#11 signing use-after-free;
it does not establish remediation of the retained PEM-parsing CVE-2026-107493.
See the [official package changelog](https://changelogs.ubuntu.com/changelogs/pool/main/o/openssl/openssl_3.0.13-0ubuntu3.17/changelog).

The updated app image is
`sha256:a24e84947dd9b7a13bb98071c96a7cc42c54a73ee7df6cf3b0a579fb09dd2a4b`.
Trivy 0.76.2 reports zero High/Critical, 34 Medium and five Low findings, with no
reported fixed versions. The frozen comparison and normal update-policy scans
both used the still-current database dated 2026-12-01 13:06:31 UTC; the second run
did not download a newer database. The finding inventory is unchanged, so this
refresh is not a new risk waiver or a claim that the residual findings disappeared.

All `/app` payload files match the prior candidate byte for byte. Targeted checks
pass populated database/blob restore, named-human login, task/wiki persistence,
exact attachment checksum, restart persistence and runtime hardening. The actual
MCP rehearsal passes 32 checks across 80 tools. A .NET client running in the updated
image accepts a matching certificate under a trusted test CA, and rejects both a
hostname mismatch and an untrusted issuer; package versions and the system CA
bundle were verified. The earlier full 450-test result remains historical: it was
not rerun or relabelled as a run of this new image.

Private evidence is under `output/alpha-app1368-20261202/` in the coordinator
checkout, including both scan reports, payload manifests, TLS checks, restore,
restart and MCP logs. Tests use disposable containers and synthetic volumes;
the live board and its database have not been upgraded. Subsequent XML/XSLT and
libseccomp applicability reviews are separate from this app package change.
The updated app also exports a new paired database/blob backup that passes the
offline scratch restore verifier. The existing optional `libgssapi_krb5.so.2`
warning remains during export; the exporter exits successfully and the attachment
archive passes verification. No Kerberos compatibility is claimed by this check.

This is a review checkpoint, not security acceptance or permission to publish.
The candidate configuration uses PostgreSQL 19-Trixie with four pinned Debian
package updates. Patched-image regression and restore checks pass; no live board has been upgraded.
Runtime scan counts are package/advisory rows, not counts
of demonstrated application exploits.

## Runtime evidence

Trivy 0.76.2, vulnerability database updated 1 December 2026 at 13:06:31 UTC:

| Evaluated artifact | High | Critical | Other findings | Status |
| --- | ---: | ---: | --- | --- |
| Candidate app, .NET 10.0.15 with ICU security update | 0 | 0 | 34 medium, 5 low | No high/critical findings in this scan |
| Candidate MCP adapter, Node 24.23.0 with system-library and cross-spawn fixes | 32 | 1 | 108 medium, 91 low, 11 unknown | Nine distinct high/critical advisories remain; review required |
| Candidate SeaweedFS 4.55 with OpenSSL update | 0 | 0 | One unknown | OpenPGP applicability remains unresolved |
| Official PostgreSQL 19-Trixie | 98 | 2 | 155 medium, 171 low, 21 unknown | 48 distinct high/critical advisories; not accepted |
| Patched PostgreSQL 19-Trixie candidate | 96 | 2 | 155 medium, 171 low, 19 unknown | 47 distinct high/critical advisories; residual acceptance pending |
| Candidate PostgreSQL 17-Bookworm with PAM/zlib/zstd updates | 134 | 4 | 250 medium, 204 low, 21 unknown | Comparison baseline, not a clean security result |

The evaluated official PostgreSQL image is pinned to
`postgres:19-trixie@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e`.
Its available Debian fixes are `libzstd1` and `zstd` at
`1.5.7+dfsg-1+deb13u1`, plus `login.defs` and `passwd` at
`1:4.17.4-2+deb13u1` (unknown severity in this scan).
All four updates are now installed and verified in the candidate. A same-database
rescan removes exactly four package/advisory rows (two high and two unknown), with
no new findings and no remaining OS-package findings with an available fix in this
scan. Fix versions reported for the embedded Go runtime in `gosu` are not Debian
package updates. Using a newer database major did not eliminate residual findings.

The patched-image populated restore validates the production layout:
`postgres19-data:/var/lib/postgresql`, without a PGDATA override. Login, original
task/wiki, exact attachment hash and restart persistence pass. A new PostgreSQL 19
paired backup also restores through the updated verifier, including covenant
immutability, row references and attachment hashes. The patched two-stage 17
adoption to 19 restore preserves all rows, ledger timestamps and sequences.
The PostgreSQL 19 starter-wiki suite passes 16 checks, and seven manifest-tool
checks pass. The first restart HTTP probe ran before readiness and failed; the
ready-state check passed. The optional libgssapi warning remains during blob export;
the exporter exits successfully and the archive passes hash verification.

Final patched PostgreSQL regression passes: 437 primary tests and 13 fresh-board
tests, zero failures, one intentionally separate rate-limit skip (primary duration
1,797 seconds). It used PostgreSQL image `a85c65ea3559`, app `c5dda53db6c8` and
SeaweedFS `cf1eb82b4846`. The later app `8de529c3d6d2` changes the starter-wiki
content; it passed the affected checks below, not a second full API run. Implementation
commit `88d2e51` records the selected configuration. The final MCP image passed
32 actual adapter checks covering 80 tools against the patched 19 restored fixture.
Owned regression, restore and wiki containers, networks and synthetic volumes were
removed. The live board, its original database volume and rollback image remain intact.

The populated PostgreSQL 17 backup restored successfully into a separate
PostgreSQL 19 instance. Named-human login, original task/wiki data and exact
attachment SHA256 passed. This proves the exercised dump/restore path, not
in-place data-directory compatibility. The restore fixture used explicit `PGDATA=/var/lib/postgresql/data/19/docker`;
it did not validate switching an existing volume to the official default layout.
Full PostgreSQL 19 regression passed: 437 primary-suite tests plus 13 fresh-board
tests, zero failures, and one intentionally skipped separate rate-limit case.
The checked internal network, containers and disposable volumes were removed. The preceding PostgreSQL 17 regression reported a scheduling race-test
failure. A reviewed test-only correction replaces timing assumptions with
explicit before/race/after phases and passes the focused API check (one test).
The original PostgreSQL 17 run finished with 436 passes, one failure and one
intentional rate-limit skip; the separate fresh-board checks passed 13/13.
The successful PostgreSQL 19 rerun includes the corrected race test. The original
failed run remains part of the evidence; it is not retrospectively relabelled green.

Exact scanned image IDs (local tags may later move):

- `final-app`: `sha256:c5dda53db6c88674e1e811875be611f41a67cac38d3673679f086f0c2bbd8a45`.
- `final-mcp`: `sha256:05c331ce6796bb0e4933c28ad7c8bab2544bee5978c7e982869774fa2e2c6891`.
- `final-seaweed`: `sha256:cf1eb82b4846788b4cd69ac4ce94a57aa076af2494e48f9e61d4981a1a11bf5a`.
- `final-postgres`: `sha256:efeb70d42d31fbd82af1fa0022c5b8924ce3f27c766bf189bf322912431c954e`.
- `postgres19-trixie`: `sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e`.
- `postgres19-patched`: `sha256:a85c65ea35593c36b82ec64b2bb5f70e494cc49b576c6effbc5000dff811e5ce`.
- `app-wiki15`: `sha256:8de529c3d6d242c482d7dbb9f763fe1f547911af35809b15a4f05717ca90200d`.

The final app differs from `final-app` by reviewed starter-wiki content; its rescan
still reports zero high/critical, 34 medium and five low findings. Restored-board
authentication, data, attachments and packaged notices pass on this final image.

Gitleaks 8.30.1 scans of the exact implementation tree and its seven-commit clean
history each return exit 1 for the known deliberately invalid key fixture at
`integrations/mcp/ca-check.test.mjs:79`, with no other finding. This is not a
zero-findings result. The old private repository history was not imported.

An additional copy of the PostgreSQL 17 migration suite, pointed at 19, passed
fresh initialization/idempotence but failed its legacy-adoption expectation.
That boundary is deliberate: an unadopted legacy database must complete baseline
adoption on PostgreSQL 17 before logical backup/restore to 19. The version guard
and schema-signature verification remain intact. Fresh 19 installations and
restores already carrying the baseline ledger do not use that adoption branch.
The copied run is retained as a failed check, not relabelled green.

A separate two-engine check passed the original PostgreSQL 17 fresh, legacy,
refusal, current-migration and future-rollback guarantees, then logically restored
an adopted populated database into pinned PostgreSQL 19. All rows, the complete
migration ledger and sequence state remained unchanged through two subsequent
current migration startups. Both disposable containers and their volumes were
removed. This verifies the two-stage route without weakening the legacy guard.

The patched MCP runtime also passed 32 live checks covering 80 tools against a
separate PostgreSQL 19 restored fixture; its disposable volumes were removed.

## Remaining security decisions

- The four available PostgreSQL Debian fixes are applied. A derived image installs
  distribution fixes; it does not require maintaining a PostgreSQL source fork.
  Refresh the pinned upstream digest and remove the extra layer once an upstream
  rebuild includes these or later fixes, then repeat the scan and compatibility checks.
- PostgreSQL includes XML functionality. No ordinary application arbitrary-SQL
  or XML parser endpoint was identified, but libxml2 findings cannot be called
  universally unreachable. Keep the database private and restrict SQL access.
- All 26 High/Critical findings in this exact `gosu` artifact are now assessed
  as not affected: matching source and actual binary symbol scans cover every
  scanner advisory and report no affected functions. This is scoped evidence,
  not a blanket compiler-version suppression; see [gosu analysis](../gosu-reachability.md).
- Local mount, cgroup, authentication and service utilities require individual
  precondition review. No privileged mode or host bind mounts are part
  of the supported database profile.
- The SeaweedFS OpenPGP module and remaining MCP operating-system advisories
  remain explicit review items. Unknown reachability is not a clean result.
- Any residual acceptance must name the exact artifact, deployment constraints,
  responsible owner and review deadline. Suggested expiry: the next security
  update or 30 days, whichever comes first. No residual acceptance is recorded.

## Hardened alpha follow-up

The Node 24 Trixie evaluation passed 44 serialized adapter tests and 32 actual-board
checks, but introduced additional unresolved advisories. Keep the patched Bookworm
adapter for this alpha: [comparison and decision](mcp-trixie-evaluation.md).
The Trixie scan has 50 High and zero Critical package rows, versus the retained
Bookworm image's 32 High and one Critical. The latter Critical is Debian MiniZip
non-applicability, not an accepted exploitable issue.

[Container hardening](../container-hardening.md) now defines no-new-privileges,
minimal startup capabilities, non-root service processes and bounded memory/PIDs.
These constraints reduce opportunities for privilege escalation and resource
exhaustion; they do not fix library vulnerabilities. Separate MCP launchers need
the documented flags. Tests do not mean the user's installed plugin was changed.

For the retained PostgreSQL and MCP images, the 131 raw High/Critical package
rows remain in the reports. Exact gosu analysis and the earlier absent-component
review support non-applicability for 42 rows (32 artifact/advisory entries):
26 gosu rows; PostgreSQL tpm2daemon, homed and Python libxml2 binding rows; and
MCP MiniZip, homed and Archive::Tar rows. These classifications are tied to the
recorded binaries and vendor scope, not global ignores. The remaining 89 rows
represent 24 artifact/advisory entries requiring a scoped decision. One remaining
Critical entry is PostgreSQL libxml2 CVE-2026-6653. Seaweed's OpenPGP Unknown and
other unreviewed severities are not silently included in that High/Critical count.
No residual risk is accepted. The updated per-row private decision inventory is
`output/alpha-hardening-20261201/remaining-findings-assessed.csv`.

The completed hardened regression passes 437 primary and 13 fresh-board tests,
with zero failures and one intentional separate-rate-limit skip. Fresh and restored
runtime settings, paired backup/restore, restart persistence and actual adapters
pass. The [release checkpoint](alpha.md#container-security-follow-ups--12-december-2026)
records exact image distinctions, failed preliminary runs and cleanup evidence.

## Currency review

The direct npm inventory has 19 packages: six already latest, nine with a newer
same-major release, and four whose latest release changes major version.
An outdated version is not automatically a security finding. Current npm and
NuGet vulnerability inventories reported no advisories after the narrow
cross-spawn remediation.

The table compares latest releases. A separate same-major registry check confirms
SignalR 10.0.11, jsdom 29.1.1 and TypeScript 6.0.3 are current in their lines.
Node type definitions have a compatible update from 24.13.3 to 24.19.4;
prefer that over the latest major 26.

| Dependency | Candidate | Available version | Recommendation |
| --- | --- | --- | --- |
| .NET / ASP.NET | 10.0.15 | 10.0.15 LTS; 11.0 STS | Keep fully patched LTS |
| Node | 24.23.0 | 24.23.0; newer LTS 26 | Keep supported 24; evaluate a Trixie base separately |
| SeaweedFS | 4.55 | 4.56 | Scan upstream release, then test blobs and restore before adoption |
| MCP SDK | 1.32.1 | 1.32.2 | Narrow patch candidate; unit and actual adapter checks |
| React / React DOM | 19.3.0 | 19.3.1 | Update together with web regression |
| React types | 19.3.0 | 19.3.3 | Compatible update with typecheck |
| Vite / React plugin | 8.3.4 / 6.1.2 | 8.4.0 / 6.3.0 | Build-tool update with build and tests |
| Vitest / Oxlint | 5.0.3 / 1.87.0 | 5.1.2 / 1.96.0 | Review test/lint changes before updating |
| Lucide | 1.55.0 | 1.85.0 | Optional; no security urgency established |
| Npgsql | 10.0.3 | 11.0.0 | Separate breaking-change review; not required merely by PostgreSQL 19 |
| SignalR | 10.0.11 | 11.0.0 | Keep aligned with .NET 10 pending compatibility review |
| TypeScript / jsdom | 6.0.3 / 29.1.1 | 7.0.2 / 31.0.1 | Separate major migrations |
| Python tooling | 3.13 | 3.15.2 | Supported older branch; upgrade with Windows/Linux tooling tests |
| CI checkout / setup-node / setup-dotnet / setup-python actions | 4 / 4 / 4 / 5 | 7.0.1 / 7.1.0 / 6.1.0 / 7.1.0 | Review runner/auth/cache changes and verify hosted CI |

Minio 7.0.0 and Zod 4.6.7 are current. Minio supplies older transitive
CommunityToolkit.HighPerformance 8.4.0 (latest 8.4.2), System.IO.Hashing 9.0.4
(latest 11.0.0) and System.Reactive 6.0.1 (latest 7.0.0). Prefer an upstream
refresh over forcing unrelated major versions. A package version of 9 does
not mean the application runs the .NET 9 runtime. Keep Node type definitions
on the Node 24 line rather than automatically taking the latest major.

Compose, the backup verifier and starter-wiki fixture now use the patched 19 image.
The legacy schema-adoption fixture deliberately stays on 17 to exercise its guard.
Follow the [upgrade runbook](../postgresql-upgrade.md), including new volumes and
retained rollback artifacts; never point 19 at the existing 17 data directory.
The historical LAN transfer helper omits blobs and supports only the old database
layout; it is not a supported current-board transfer path.

Sources: [PostgreSQL versioning](https://www.postgresql.org/support/versioning/),
[official PostgreSQL images](https://github.com/docker-library/official-images/blob/master/library/postgres),
[.NET lifecycle](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core),
[Node lifecycle](https://nodejs.org/en/about/previous-releases),
[SeaweedFS 4.56](https://github.com/seaweedfs/seaweedfs/releases/tag/4.56),
[Npgsql 11 changes](https://www.npgsql.org/doc/release-notes/11.0.html),
[gosu security policy](https://github.com/tianon/gosu/security).
