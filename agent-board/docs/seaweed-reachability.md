# SeaweedFS OpenPGP advisory applicability

The local alpha's pinned SeaweedFS 4.55 image contains `golang.org/x/crypto`
v0.58.0. That module detection does not establish that its deprecated OpenPGP
packages are linked. [GO-2026-5932](https://pkg.go.dev/vuln/GO-2026-5932) names
seven OpenPGP packages, rather than every cryptographic operation in the module.

## Exact artifact and result

On 2026-12-02, the reviewed image was
`sha256:cf1eb82b4846788b4cd69ac4ce94a57aa076af2494e48f9e61d4981a1a11bf5a`.
Its `/usr/bin/weed` SHA-256 is
`15ebaea3d0150255216809f38f8f003b79a8c170d86fa9f59da0233685816d85`.
Build metadata identifies source commit
`a98c9e27185cf1003eca095761a39973c60734db`, Go 1.26.11,
Linux/amd64, CGO disabled and no additional build tags.

All seven affected packages are absent from the exact binary's readable symbol
table and from the matching source's 1,741-package dependency graph for `./weed`.
All 243 embedded third-party module versions and checksums match the source graph.
`govulncheck` 1.1.4 reports the advisory only at module level in both analyses:
no affected package or symbol is reported. **This exact artifact is assessed as
not affected by GO-2026-5932.** This is an applicability assessment, not an accepted
vulnerability, repaired library, or blanket assurance about SeaweedFS.

Two additional module-level Go detections, GO-2022-0635 and GO-2022-0646, name the
AWS SDK's `service/s3/s3crypto` package. That package is also absent from both the
source graph and binary symbols, so those detections have the same exact-artifact
non-applicability disposition. Raw analyzer findings remain in the evidence.

## Method and limitations

The binary was copied from a never-started temporary container, which was then
removed. Source was downloaded by the embedded full commit, not assumed to match
from an image tag. The official Go 1.26.11 archive checksum was verified. Analysis
used the matching platform/CGO/tag settings and a frozen official Go vulnerability
database with no exclusions. The database ZIP SHA-256 is
`a71565a40a0bd2bf5b1b46bcc333df3c4645ea7543c559d87350889c35702674`, with reported
modification time 2026-11-24T15:56:00Z.

Binary analysis used symbol mode; source analysis used package mode. Package
absence answers this advisory without a whole-program call graph. Neither a
successful command exit nor a module-only finding was treated as proof by itself:
the reconciliation asserts advisory presence, scanner modes, readable symbols,
complete source loading, absent affected imports and matching dependencies.
This does not claim a bit-for-bit reproducible build or assess unrelated findings.

Private release evidence is under `output/alpha-seaweed-20261202/` in the
coordinator checkout: `manifest.json`, `buildinfo.txt`, `symbols.txt`,
`binary-json.stdout`, `source-packages.stdout`, `source-json.stdout`,
`reconciliation.json` and `additional-reconciliation.json`, with command exits,
errors and source/database archives. The audit scripts retain the repeat procedure.
Refresh this assessment when the image, source/build settings or advisory changes.
No global ignore rule is added, and this result does not authorize publication.
