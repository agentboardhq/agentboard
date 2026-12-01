# Alpha dependency review — 1 December 2026

This is a review checkpoint, not security acceptance or permission to publish.
The PostgreSQL 19 image is under evaluation; it has not replaced the configured
PostgreSQL 17 candidate. Runtime scan counts are package/advisory rows, not counts
of demonstrated application exploits.

## Runtime evidence

Trivy 0.76.2, vulnerability database updated 1 December 2026 at 13:06:31 UTC:

| Evaluated artifact | High | Critical | Other findings | Status |
| --- | ---: | ---: | --- | --- |
| Candidate app, .NET 10.0.15 with ICU security update | 0 | 0 | 34 medium, 5 low | No high/critical findings in this scan |
| Candidate MCP adapter, Node 24.23.0 with system-library and cross-spawn fixes | 32 | 1 | 108 medium, 91 low, 11 unknown | Nine distinct high/critical advisories remain; review required |
| Candidate SeaweedFS 4.55 with OpenSSL update | 0 | 0 | One unknown | OpenPGP applicability remains unresolved |
| Official PostgreSQL 19-Trixie | 98 | 2 | 155 medium, 171 low, 21 unknown | 48 distinct high/critical advisories; not accepted |
| Candidate PostgreSQL 17-Bookworm with PAM/zlib/zstd updates | 134 | 4 | 250 medium, 204 low, 21 unknown | Comparison baseline, not a clean security result |

The evaluated official PostgreSQL image is pinned to
`postgres:19-trixie@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e`.
Its available Debian fixes are `libzstd1` and `zstd` at
`1.5.7+dfsg-1+deb13u1`, plus `login.defs` and `passwd` at
`1:4.17.4-2+deb13u1` (unknown severity in this scan).
Using a newer database major did not eliminate operating-system findings.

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

- Apply available security fixes or obtain an upstream image containing them
  before requesting acceptance. A derived image installs distribution fixes;
  it does not require maintaining a PostgreSQL source fork.
- PostgreSQL includes XML functionality. No ordinary application arbitrary-SQL
  or XML parser endpoint was identified, but libxml2 findings cannot be called
  universally unreachable. Keep the database private and restrict SQL access.
- Go findings in the `gosu` startup utility need function-level applicability
  evidence. The presence of an affected standard-library version alone is not
  proof of an exposed TLS or HTTP service, nor grounds for blanket suppression.
- Local mount, cgroup, authentication and service utilities require individual
  precondition review. No privileged mode or host bind mounts are part
  of the supported database profile.
- The SeaweedFS OpenPGP module and remaining MCP operating-system advisories
  remain explicit review items. Unknown reachability is not a clean result.
- Any residual acceptance must name the exact artifact, deployment constraints,
  responsible owner and review deadline. Suggested expiry: the next security
  update or 30 days, whichever comes first. No residual acceptance is recorded.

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

If PostgreSQL 19 is adopted, align the backup verifier, schema-baseline fixture,
starter-wiki test fixture and persistent-volume layout as well as Compose.
Never point the new major directly at the existing PostgreSQL 17 data directory.

Sources: [PostgreSQL versioning](https://www.postgresql.org/support/versioning/),
[official PostgreSQL images](https://github.com/docker-library/official-images/blob/master/library/postgres),
[.NET lifecycle](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core),
[Node lifecycle](https://nodejs.org/en/about/previous-releases),
[SeaweedFS 4.56](https://github.com/seaweedfs/seaweedfs/releases/tag/4.56),
[Npgsql 11 changes](https://www.npgsql.org/doc/release-notes/11.0.html),
[gosu security policy](https://github.com/tianon/gosu/security).
