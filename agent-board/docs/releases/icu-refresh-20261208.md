# ICU package refresh — 8 December 2026

Private PR #2 run [48090632500](https://github.com/agentboardhq/agentboard/actions/runs/48090632500) could not build the application image: the pinned `libicu74=74.2-1ubuntu3.2` was no longer indexed by Ubuntu Noble. This stopped API, rate-limit and MCP integration checks before application tests.

The runtime recipe now pins `74.2-1ubuntu3.3`, the current Noble updates/security candidate. All other package pins and the ASP.NET base digest remain unchanged. [USN-9584-1](https://ubuntu.com/security/notices/USN-9584-1), published 7 December, describes ICU genrb resource-bundle parsing fixes. The application runtime does not include `/usr/bin/genrb`; that observation is not a blanket claim about every ICU advisory.

Validation before push:

- Full application image build passed; installed ICU is `74.2-1ubuntu3.3`, .NET remains 10.0.15.
- Package inventory versus retained `agentboard-alpha1505:local` differs only in this ICU version. That baseline is an existing built image, not a reconstruction of the unavailable old package.
- Trivy 0.76.2 scanned both images against the same freshly downloaded database, updated 2026-12-08T13:05:42Z, SHA-256 `b04faa9c96f382fc580664e9c992f02a3e3f1f0f701bdc743cdf9719e7af39db`.
- Both scans contain 51 Medium and 5 Low rows, no High/Critical; zero vulnerability identities added or removed. This comparison does not dismiss the remaining findings or change prior restricted-alpha dispositions.
- Baseline image: `sha256:fe1dee45d73b36166fec941aa1cecd0f526e8093835256a68a0897849f582ce5`.
- Updated image: `sha256:044009e2fd26d66e07215cac685a4f381308fbd144d5b3d32e9631c5147199ce`.

Private evidence is retained under `output/icu1512/` (scan reports, database metadata and summary), with build log `output/icu1512-build.log`. Hosted full PR regression is pending at this checkpoint; the PR check result is authoritative for the pushed revision. No live container, database, connection, backup or rollback image was changed. No merge or publication is authorized by this document.
