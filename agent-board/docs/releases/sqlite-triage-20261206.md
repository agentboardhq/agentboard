# SQLite authorizer advisory — alpha disposition, 6 December 2026

**CVE-2026-145577 is a package-remediation follow-up, not a blocker for merging
the checked private alpha candidate.** The installed library is vulnerable, but
the affected authorizer boundary is not used by the shipped consumers. This is
an exact-configuration applicability finding, not a package fix, a scanner false
positive, inherited risk acceptance or general-public release approval.

Scope: candidate `e06834d362dc868e6104c553ebd30e45a1959679`, PostgreSQL image
`sha256:f66d818edccff25341b2eaf33cd51539a97791c5205697030eb72d0184b90d81`,
Linux amd64, the distributed Compose configuration and its supported startup,
migration, runtime and backup/restore paths. Task #1490 records the triage.

## The library is genuinely affected

Installed Debian `libsqlite3-0` is `3.46.1-7+deb13u2`. Its shared library hash is
`317d80bf5d592f98a71e14d2330591d6a339f631f37c5977835af748a1f26715`.
The upstream [fix](https://github.com/sqlite/sqlite/commit/6ae99493992cd05bcbae9734d6974d2405070593)
adds authorizer checks to the optimized table-transfer path. The relevant
precondition is an application registering a SQLite authorizer, relying on it
to deny source-table reads, and accepting SQL that can trigger the optimized
`INSERT INTO ... SELECT * FROM ...` path.

A synthetic in-memory test loaded the exact extracted shared library through
ctypes in an isolated, read-only, network-disabled Python analysis container.
Direct reading of a protected table returned `SQLITE_AUTH` (23), while the
optimized transfer returned 0 and copied the synthetic row. The transfer's
authorizer log contained the destination insert but no source read. This
confirms the installed library defect; it does not reproduce an AgentBoard
attack path. No application or real user data was used.

## Why SQLite is present

It comes from the PostgreSQL Debian base image's utility dependencies, not from
AgentBoard's database layer. Complete ELF inspection found these three direct
consumers:

| Consumer | Installed package/source | SQLite purpose | Authorizer use |
| --- | --- | --- | --- |
| `/usr/bin/gpg` | `gpg`, source `gnupg2 2.4.7-21+deb13u1` | Local trust-on-first-use records | No registration/import found |
| `/usr/lib/gnupg/keyboxd` | Owned by the same `gpg` package | Local key database | No registration/import found |
| `liblastlog2.so.2.0.0` | `liblastlog2-2`, source `util-linux 2.41.5-0+deb13u1` | Login-history records | No registration/import found |

Package reverse dependencies list `gpg` and `liblastlog2-2`; keyboxd is shipped
inside `gpg`, not a fourth independent dependency. Removing SQLite alone would
break these dependencies and is not an appropriate untested cleanup.

## Reachability evidence

- Enumerated all 1,011 ELF files in the exact exported image. All were supported
  ELF64 little-endian files with section tables; none was silently omitted for
  architecture or missing sections. Inspected dynamic dependencies and SQLite
  imports/exports. Only the three consumers above import SQLite; none imports
  `sqlite3_set_authorizer`.
- An image-file string check found that registration name only in SQLite itself
  and its Debian symbols manifest, not in consumers or scripts. This complements
  the import check; it is not treated as proof against arbitrary computed code.
- Downloaded the matching Debian source archives and Debian patch archives through
  authenticated APT repository metadata. Both gnupg2 and util-linux sources and
  patches contain no `sqlite3_set_authorizer` reference. Inspected the actual
  SQLite paths: `g10/tofu.c`, `g10/gpgsql.c`, `kbx/backend-sqlite.c`, and
  `liblastlog2/src/lastlog2.c`. They implement utility-owned SQL/storage operations,
  not an authorizer-protected arbitrary-SQL service. Source archives and hashes
  are retained. The source and exact-binary checks corroborate each other.
- `ldd` on the PostgreSQL server shows no SQLite dependency. AgentBoard source
  and deployment paths contain no SQLite integration; the API creates Npgsql
  connections to PostgreSQL. There is no supported endpoint accepting SQLite
  SQL or adding an authorizer-protected SQLite connection.

The decisive finding is absence of the affected security boundary, not the
scanner's Unknown severity or a claim that utilities never execute. Even if a
shipped utility opens its local SQLite database, this specific authorizer bypass
cannot bypass a policy it never registers. Other SQLite defects, utility input
handling and arbitrary code execution are outside this conclusion.

## Follow-up and re-evaluation triggers

Fresh `apt-get update` in a disposable copy still offered
`3.46.1-7+deb13u2` as the Trixie candidate on 6 December; no supported newer
binary package was available from the configured repositories. Track the
supported Debian fix or a separately tested utility-footprint reduction. Keep
the scanner row visible. Do not blanket-suppress SQLite or replace Debian
libraries with an unreviewed upstream build merely to erase the row.

Re-evaluate before adding SQLite consumers, custom PostgreSQL extensions or
utility plugins, enabling untrusted SQL against SQLite, registering an SQLite
authorizer, changing these image/component versions, or expanding the supported
deployment contract. Recheck advisory/package status at public-release review.
This finding does not authorize a main merge, deployment or publication, and
does not settle the other image findings.

## Verification record

Raw evidence is in `output/alpha-sqlite-triage-20261206/`:
`elf-consumers.json`, `inspection-coverage.json`, `source-inspection.json`,
`source-check.log`, `sqlite-probe.json`, the probe/inspection scripts, and exact
downloaded source archives. The first source-archive enumeration accidentally
included the detached `.asc` signature and failed before util-linux inspection;
the corrected archive filter completed both source trees and patch archives.
No failed invocation is represented as a successful inspection.

No runtime, package recipe or test behavior changed. Consequently the existing
447 + 13 API and restore results retain their original scope; they were not
rerun or relabelled for this documentation-only assessment. Disposable analysis
containers were removed, and no live service or volume was inspected or changed.
