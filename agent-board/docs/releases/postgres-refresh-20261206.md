# PostgreSQL security refresh and alpha gate follow-up — 6 December 2026

Current status: private main was merged at `2ef5a79` on 6 December 2026; the local board was subsequently updated. The dated checkpoint below preserves its original scope. See [current documentation and plugin reconciliation](onboarding-ownership-20261206.md) and [SQLite applicability](sqlite-triage-20261206.md). No public release is implied.

Prepared from private candidate `469df22348bf906f12ba93b9aa07def5e3b9b687`
for task #1489. No main merge, live deployment, publication, visibility change
or GitHub permission change is included.

Runtime change: `c7dd42a3a13d9ef97bbb8581e03019ea5817411f` (Dockerfile only).

## Supported OpenSSL fixes

The PostgreSQL Dockerfile upgrades only `libssl3t64`, `openssl` and
`openssl-provider-legacy` from `3.5.9-1~deb13u1` to `3.5.10-1~deb13u1`.
Complete installed-package manifests differ only in these three entries.
Versions stay pinned so a missing package fails the build.
[Debian DSA-6682-1](https://security-tracker.debian.org/tracker/DSA-6682-1)
identifies this supported Trixie security update.

| Artifact | Docker image ID |
| --- | --- |
| Previous PostgreSQL | `sha256:a85c65ea35593c36b82ec64b2bb5f70e494cc49b576c6effbc5000dff811e5ce` |
| Refreshed PostgreSQL | `sha256:f66d818edccff25341b2eaf33cd51539a97791c5205697030eb72d0184b90d81` |

Compose built the API-test database image separately as
`sha256:48546edf0a878b7efa25c09bbf5062449f1ed10c63c0b1d534bc3db0453ff841`.
`image-equivalence.json` verifies identical root filesystem layers and runtime
configuration (environment, command, entrypoint, user, working directory, ports
and volumes) to the scanned/restored image; the image IDs are not conflated.

The PostgreSQL server SHA256 is unchanged:
`ac863823c77ee309f53cee86398a47485188be1dbaa1fe8d8f2eb1911bb353dc`.
The gosu SHA256 is unchanged:
`b1892636c281590f34bc63c1118f058cd9de66c4ea463772e3909672d8b302ac`.

## Same-database advisory comparison

Trivy 0.76.2 scanned both exact images with the database updated
`2026-12-06T13:05:18.395091984Z`, downloaded for this run. Raw reports and
the database SHA256 are retained in `scan-summary.json`. The database SHA256 is
`076099e670fcb6de933b338693f1aab2d2ea650044e17ebb32b669a899a8acdf`.

| Image | Critical | High | Medium | Low | Unknown |
| --- | ---: | ---: | ---: | ---: | ---: |
| Previous, rescanned | 2 | 96 | 166 | 174 | 15 |
| Refreshed | 2 | 90 | 148 | 159 | 15 |

The refresh removes 39 package/advisory rows and introduces none against the
same database. All six High rows for CVE-2026-107494/CVE-2026-124709 disappear.
No remaining High/Critical Debian row advertises an available fixed package.
This is not a zero-vulnerability image.

All 92 remaining High/Critical rows map to the earlier named inventory:
38 carry existing exact-component non-applicability evidence; 54 carry the
restricted-local-alpha disposition. The 26 gosu High/Critical advisory IDs
exactly match the [function-aware analysis](../gosu-reachability.md), and the
actual binary hash matches. Neither a newer Go compiler version nor a blanket
scanner suppression was used. Other package versions are unchanged; their
existing restrictions and expiry remain, not a new general/public acceptance.

Compared with the 5 December scan database, the new database adds one Unknown
row, SQLite CVE-2026-145577, to both images. It reports an authorizer bypass for
untrusted SQLite SQL and no Debian fixed version. AgentBoard source has no
SQLite integration and uses Npgsql/PostgreSQL; that narrows the product path,
but is not proof that all optional image utilities are unaffected. Keep this
new row separately triaged as #1490; do not inherit an acceptance or silently
suppress it.

## Regression and restore

The fresh full API run passes **447 primary + 13 fresh-board tests**, zero
failures, exit 0. One separate rate-limit case is intentionally skipped in this
configuration; it is not claimed as freshly tested. The guarded runner used
checked `10.245.214.0/24` and project
`abtest-4e6bfeb8d63a485484190e2cd2d083a3`. Its containers, volumes, generated
images and reserved network were removed. Raw evidence lives under
`output/alpha-security-refresh-20261206/`, especially `pg1489-api.log`.

No frontend/API/MCP source, test assertion, timeout or test write-budget setting
changed. Earlier frontend1079/MCP44 results retain their original scope; they
were not rerun or relabelled for this database-package-only change.

The separate populated synthetic restore passed on checked `10.245.215.0/24`:
83 public tables, six tasks, 40 wiki pages, three users and one attachment.
Current migrations and `--verify-database` passed; attachment import and
`--verify-blobs` checked one live object with zero missing. A new custom-format
dump restored every public-table count into another empty database. Database
counts and attachment integrity survived a database/blob restart. Optional
`libgssapi_krb5.so.2` notices remained with successful verifier exits, as in the
earlier baseline. This is a synthetic rehearsal, not a backup or restore of the
live board. Its exact project `abtest-258644f9292b499e95b1d3d4c73896a7`, volumes
and checked network were removed by the harness/runner.

## GitHub policy-only verification

The owner explicitly reaffirmed on 6 December: **keep the existing enforcement
deferral; verify policy only**. Native browser initialization failed, the
alternative browser was signed out, and no noninteractive GitHub credential
was available. A signed-out 404 is not evidence that a private repository or
protection rule is absent. No authenticated settings readback is claimed.

Reviewed `CONTRIBUTING.md`, `.github/REVIEW_ENFORCEMENT.md`,
`.github/MERGE_CHECKLIST.md` and `.github/workflows/ci.yml`. They consistently
require exact-revision validation, resolution of known blockers and an explicit
merge decision. The temporary owner exception changes only independent-review
quorum for owner-authorized work; it neither invents reviewers nor waives checks.
Non-owner contributions still require eligible independent reviewers. CI remains
manual (`workflow_dispatch`), and no required-status enforcement is claimed.

[GitHub documents](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
that private-repository branch protections require an eligible paid plan.
The selected policy remains activation at the separately authorized public
transition: read back saved rules, verify owner-only review scope and required
checks, and test denied missing/failed/stale checks and direct/force/deletion
operations on disposable equivalents. Do not test destructively on main.
That work remains #1373/#429; the owner has deferred it from this private alpha
merge assessment. No subscription, trigger or visibility change was made.
