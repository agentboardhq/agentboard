# PostgreSQL image: gosu advisory applicability

This review covers the `gosu` binary in the pinned PostgreSQL candidate, not the
database server, its XML library, or every Go program that an operator might add.
It does not accept a vulnerability or authorize publication.

## Artifact and method

The reviewed PostgreSQL image is
`sha256:a85c65ea35593c36b82ec64b2bb5f70e494cc49b576c6effbc5000dff811e5ce`.
Its `/usr/local/bin/gosu` reports version 1.20, built with Go 1.24.6 for Linux
amd64. The retained Trivy report contains 26 High/Critical rows for its embedded
standard library: 25 High and one Critical. These are compiler/module detections;
they do not establish that the affected functions execute.

The upstream [security policy](https://github.com/tianon/gosu/security) recommends
function-aware analysis. Its version 1.20 wrapper pins `govulncheck` 1.1.4. This
review uses that analyzer directly, with no exclusion list, against both the
actual extracted binary and matching version 1.20 source. Source analysis uses
Go 1.24.6, `GOOS=linux`, `GOARCH=amd64` and `CGO_ENABLED=0`, matching the upstream
build. Using the newest Go compiler for this source check could hide older
standard-library findings and would answer a different question.

The Go vulnerability database is downloaded as one frozen archive. Each of the
26 scanner CVEs must map to a retained Go advisory with affected package/symbol
data. A missing alias, missing symbol scope or failed analyzer command stays
unresolved; an empty report alone is insufficient. The binary symbol table must
be readable. The JSON command's exit status is not a pass/fail result: that mode
can exit successfully even when it reports findings.

## Result

On 2026-12-01, both scans completed and reported **zero affected symbols**.
All 26 retained High/Critical CVEs map to Go database advisories present in both
actual scanner outputs. Twenty-five affect packages absent from the source
dependency graph and have no affected symbol reported in the extracted binary.
The remaining advisory, CVE-2026-39822, affects `os.Root` functions: `os` is
imported, but the affected functions are neither reported in the binary nor
reached in matching-source analysis. These 26 detections are therefore assessed
as **not affected for this exact gosu artifact**, rather than accepted exploitable
risks. Raw Trivy counts remain unchanged.

The actual binary SHA-256 is
`b1892636c281590f34bc63c1118f058cd9de66c4ea463772e3909672d8b302ac`.
The frozen database reports modification time `2026-11-24T15:56:00Z`; its ZIP
SHA-256 is `a71565a40a0bd2bf5b1b46bcc333df3c4645ea7543c559d87350889c35702674`.
The analyzer is v1.1.4 and both recorded configurations use symbol-level scans.
`go tool nm` successfully read the actual binary, including `main.main` and
`runtime.main`; this was not a module-only fallback. Actual binary dependencies
`github.com/moby/sys/user@v0.4.1` and `golang.org/x/sys@v0.1.0` match source analysis.

The binary scan also reports three imported-package advisories and 56
module-level advisories; source analysis reports four and 57 respectively.
Neither reports an affected symbol. These broader counts include other
severities and are not the 26-row High/Critical reconciliation below.

In the table, **A** means affected packages absent from matching-source imports,
with no affected binary symbol or source call reported. **B** means the package
is imported but none of the advisory's affected functions was reported in
binary or source symbol results. Every row has full package/symbol advisory
metadata and an explicit module/package-level finding in both outputs.

| CVE | Go advisory | Affected packages | Evidence |
| --- | --- | --- | --- |
| CVE-2025-61726 | GO-2026-4341 | net/url | A |
| CVE-2025-61729 | GO-2025-4155 | crypto/x509 | A |
| CVE-2025-68121 (Critical) | GO-2026-4337 | crypto/tls | A |
| CVE-2026-111943 | GO-2026-6809 | crypto/x509 | A |
| CVE-2026-25679 | GO-2026-4601 | net/url | A |
| CVE-2026-27145 | GO-2026-5037 | crypto/x509 | A |
| CVE-2026-32280 | GO-2026-4947 | crypto/x509 | A |
| CVE-2026-32281 | GO-2026-4946 | crypto/x509 | A |
| CVE-2026-32283 | GO-2026-4870 | crypto/tls | A |
| CVE-2026-33811 | GO-2026-4981 | net | A |
| CVE-2026-33814 | GO-2026-4918 | golang.org/x/net/http2, net/http | A |
| CVE-2026-33818 | GO-2026-5972 | encoding/asn1 | A |
| CVE-2026-39820 | GO-2026-4986 | net/mail | A |
| CVE-2026-39821 | GO-2026-5026 | golang.org/x/net/idna, net/http, net/http/internal/http2 | A |
| CVE-2026-39822 | GO-2026-4970 | os (Root operations) | B |
| CVE-2026-39836 | GO-2026-4971 | net | A |
| CVE-2026-42499 | GO-2026-4977 | net/mail | A |
| CVE-2026-42504 | GO-2026-5038 | mime | A |
| CVE-2026-56853 | GO-2026-6089 | net/http | A |
| CVE-2026-56858 | GO-2026-6091 | html/template | A |
| CVE-2026-56859 | GO-2026-6088 | encoding/xml | A |
| CVE-2026-56860 | GO-2026-6218 | net/url | A |
| CVE-2026-56862 | GO-2026-6090 | crypto/tls | A |
| CVE-2026-78667 | GO-2026-6609 | net/http | A |
| CVE-2026-78669 | GO-2026-6611 | golang.org/x/net/http2, net/http, net/http/internal/http2 | A |
| CVE-2026-97031 | GO-2026-6607 | crypto/tls | A |

CVE-2026-39836 additionally describes a Windows-only panic in its advisory text,
whereas the actual binary is Linux/amd64. Its machine-readable import record
does not carry a `goos` restriction, so the automated disposition above relies
on absent package/functions, not an inferred machine-readable platform filter.

## Retained evidence and repeat procedure

Local release evidence is under `output/alpha-hardening-20261201/gosu/` in the
coordinator checkout. `audit-manifest.json` records binary, source archive,
toolchain, analyzer and database hashes. `binary-buildinfo.stdout`,
`source-build-config.stdout`, `source-packages.stdout` and `binary-symbols.stdout`
establish the artifact/configuration and dependency checks. `binary-json.stdout`,
`source-json.stdout`, `binary-text.stdout` and `source-text.stdout` retain full
findings; matching `.stderr` and `.exit` files retain command outcomes.
`reconciliation.json` and `reconciliation.md` retain all 26 dispositions against
`output/alpha-security-20261201/postgres19-patched.json`.

`check_gosu.py` downloads a checksum-verified native Go 1.24.6 toolchain, installs
the upstream-pinned analyzer, and scans the extracted binary and matching source
against one frozen database with no exclusions. `reconcile_gosu.py` validates
all 26 aliases, their presence in both outputs, symbol-level configurations,
actual binary symbols, build platform and matching dependency versions before
producing the table. Preserve the source and database archives with these logs;
the extracted toolchain and build caches are disposable. For a new release,
use a new evidence directory and refresh the artifact and database rather than
reusing this assessment as a permanent suppression.

## Interpretation limits

`gosu` performs a process credential switch and then executes the requested
program. A TLS issue in Go's standard library is not automatically an issue in
PostgreSQL's separate OpenSSL-based TLS implementation merely because `gosu`
started PostgreSQL. Conversely, the utility's small purpose is not grounds to
dismiss every finding without checking the affected symbols and platform.

Binary analysis establishes whether known affected symbols occur in this exact
artifact; source analysis supplies call-path evidence. Both are bounded by the
advisory database and static-analysis limitations, including reflection and
unsafe code. Matching a source release is not a claim that the binary was
reproduced bit for bit. Keep raw detections and this scoped applicability record
together, and repeat the assessment when the image, gosu version, build options
or relevant advisory data changes. No global CVE ignore rule is added.

Primary references: [Go analyzer](https://pkg.go.dev/golang.org/x/vuln/cmd/govulncheck),
[database API](https://go.dev/doc/security/vuln/database),
[gosu 1.20 build recipe](https://github.com/tianon/gosu/blob/1.20/Dockerfile),
[upstream analyzer wrapper](https://github.com/tianon/gosu/blob/1.20/govulncheck-with-excludes.sh).
