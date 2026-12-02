# libseccomp applicability review — 2026-12-02

Task #1370 investigates fourteen scanner rows (seven advisories in each of two
images). It does not accept risk or certify the host. The scanner calls these
`Unknown`; upstream assigns one High, five Medium and one Low. Keep the raw rows.

## Image scope

| Candidate | Exact image ID | Installed libseccomp2 |
| --- | --- | --- |
| PostgreSQL | `sha256:a85c65ea35593c36b82ec64b2bb5f70e494cc49b576c6effbc5000dff811e5ce` | `2.6.0-2` |
| MCP | `sha256:05c331ce6796bb0e4933c28ad7c8bab2544bee5978c7e982869774fa2e2c6891` | `2.5.4-1+deb12u1` |

Retained package probes identify apt as a consumer in both images, plus systemd
and libsystemd-shared in PostgreSQL. The inspected `ldd` graphs for postgres and
node do not contain libseccomp. PostgreSQL's libsystemd.so.0 is a different
library from libsystemd-shared. Package presence does not mean systemd is PID 1.
The MCP entrypoint is `node server.mjs`; repository source/config searches found
no seccomp policy-construction interface in the app or MCP.

This supports **no demonstrated normal service path**, not global non-applicability:
dependency graphs do not exclude later dynamic loading, extensions, child
processes, operator commands or arbitrary code execution. Package maintenance
still invokes consumers. Apt/systemd's complete policy construction was not
audited. Existing stable-suite refresh/simulations offered no libseccomp update.
Do not install an unrelated Debian suite's library or remove dependencies blindly.

## Advisory-specific result

The TEMP suffixes below complete `TEMP-0000000-`. Each link is the upstream
security advisory; affected ranges here describe upstream, not downstream
backport verification.

| TEMP suffix / upstream advisory | Severity / fixed release | Required condition and disposition |
| --- | --- | --- |
| 402D17 / [GHSA-4q85-33p6-j5g6](https://github.com/seccomp/libseccomp/security/advisories/GHSA-4q85-33p6-j5g6) | Medium / 2.6.1 | Merging particular 64-bit LT/LE comparisons with equal high halves can weaken policy. Both image versions in range; conditional consumer exposure remains. |
| 414660 / [GHSA-35x7-vh54-jvqf](https://github.com/seccomp/libseccomp/security/advisories/GHSA-35x7-vh54-jvqf) | Medium / 2.6.2 | Multiple 64-bit range comparisons can reuse an incorrect accumulator value. Default-deny alone does not exclude it. Both images in range. |
| 43231F / [GHSA-2hqh-5c36-grrm](https://github.com/seccomp/libseccomp/security/advisories/GHSA-2hqh-5c36-grrm) | Medium / 2.6.1 | More than 65,535 generated BPF instructions can overflow a count and corrupt memory. Requires unusually large generated policy; both images in range. |
| AE2C66 / [GHSA-84vx-jqqr-h4f2](https://github.com/seccomp/libseccomp/security/advisories/GHSA-84vx-jqqr-h4f2) | Low / 2.6.2 | Transaction rejection without the required preceding start can crash. Upstream explicitly limits this to 2.6.0/2.6.1: **MCP 2.5.x is not affected by version**, PostgreSQL remains conditional. |
| ED49F3 / [GHSA-q75f-27j4-2h7j](https://github.com/seccomp/libseccomp/security/advisories/GHSA-q75f-27j4-2h7j) | High / 2.6.2 | Skipping the first sorted syscall entry can omit the syscall-number load; a default-ALLOW policy can fail open. Default-ERRNO excludes that stated fail-open condition, not the other advisories. Both image versions in range. |
| F88C7E / [GHSA-qxh5-4cq9-6mjx](https://github.com/seccomp/libseccomp/security/advisories/GHSA-qxh5-4cq9-6mjx) | Medium / 2.6.2 | Crafted overlapping 64-bit comparisons plus additional argument checks can loop while constructing a filter. Two crafted rules suffice; this is not limited to enormous profiles. Both images in range. |
| FCA4C0 / [GHSA-46fr-jh49-xvhx](https://github.com/seccomp/libseccomp/security/advisories/GHSA-46fr-jh49-xvhx) | Medium / 2.6.1 | Roughly 66,000 rules can wrap the instruction count and enter a dangling-buffer/double-free path. Both images in range. |

Result: **one of fourteen rows has an upstream version exclusion; thirteen remain
conditional image findings**. No suppression or acceptance was performed.
Upstream 2.6.2 is a sufficient fix target for all seven; verified downstream
backports can also satisfy the requirement.

## Separate host runtime finding

The machine runs Docker Desktop **4.47.0 (206054)**, Engine **28.4.0**, containerd
**1.7.27**, runc **1.2.5**. Read-only inspection of the existing Docker Desktop WSL
daemon process root and invocation of its existing loader with `runc --version`
confirmed **host libseccomp 2.5.4**. This library compiles the outer container
policy; replacing libseccomp inside PostgreSQL/MCP does not replace it.

| Artifact | SHA-256 |
| --- | --- |
| Host runc | `e1fb369ff2dfee7403e693da4cd0e9a2a9cd4d4cc015eb44a1fe38515dec614d` |
| Host libseccomp.so.2.5.4 | `df79d556924ecb71a946482802a0a0d584c30a7a25e564eccf19b7b72996bbbe` |

Docker reports `name=seccomp,profile=builtin`. The matching
[Engine v28.4.0 default-profile source](https://raw.githubusercontent.com/moby/moby/v28.4.0/vendor/github.com/moby/profiles/seccomp/default_linux.go)
uses default ERRNO, ordinary equality/masked equality comparisons and one socket
not-equal argument check. It contains no LT/LE/GT/GE comparisons. This supports
absence of the documented range-comparison prerequisites in that source and
excludes ED49F3's default-ALLOW fail-open condition for that profile. AE2C66 is
excluded by the host's 2.5.x version.

These are **scoped source-based inferences**, not proof of all generated runtime
filters: no effective BPF dump, downstream binary/source equivalence audit,
complete multi-architecture expansion analysis, host patch inventory or malicious
profile test was performed. Version reporting alone cannot prove absence of
backported fixes. No host advisory is declared remediated. These observations
must not be generalized to custom policies or another operator's host.

## Recommendation and remaining decision

Keep the [Docker default profile](https://docs.docker.com/engine/security/seccomp/),
existing capability drops and no-new-privileges. Do not accept untrusted profiles,
Docker socket access, arbitrary extensions or package-management commands as part
of the restricted alpha interface. These limits reduce exposure; they do not fix
the libraries.

Plan a supported Docker Desktop update, then verify the actual linked libseccomp
is at least 2.6.2 or has documented fixes for the six applicable host advisories.
[Docker release notes](https://docs.docker.com/desktop/release-notes/) show the
installed 4.47.0 release dates to September 2025; a newer Desktop version alone
does not prove its libseccomp patch status. Preserve the database backup/restore
and rollback path before an owner-approved host restart/update. This investigation
did not perform that update, change mounts, start a privileged container, deploy,
restart services or publish the repository.

For images, retain the thirteen conditional findings until a stable-suite fix
is available or the owner explicitly accepts their restricted maintenance/use
scope. A local-alpha decision must also state how the separate host finding is
handled. Prior acceptance of other OS findings does not silently accept these.

## Reproducible evidence

Local review artifacts are under `output/alpha-seccomp1370-20261202/` in the
coordination checkout: `fetch.py`, seven upstream advisory JSON files,
`advisories.json`, `host-probe.py`, `host-manifest.json`, command stdout/stderr/exit
files and the matching `moby-v28.4.0-default_linux.go`. These are local evidence,
not files promised in a public ZIP. Package/loader probes and refreshed apt logs
are under `output/alpha-lower-review-20261202/`; raw scans remain under
`output/alpha-security-20261201/`. No exploit PoC was executed. This is an
applicability review; it is not a new successful vulnerability scan or regression
claim.
