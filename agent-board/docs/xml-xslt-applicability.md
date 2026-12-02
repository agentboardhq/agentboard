# PostgreSQL XML/XSLT applicability review

Task #1369, reviewed 2026-12-02. This is a bounded source and binary review of the
11 additional libxml2 and three libxslt detections in the restricted local alpha.
It does not accept risks, suppress scanner results, or change the prior six XML
exceptions. No live database was inspected or modified by this investigation.

## Exact scope and evidence

Candidate image:
`sha256:a85c65ea35593c36b82ec64b2bb5f70e494cc49b576c6effbc5000dff811e5ce`.
Installed packages are PostgreSQL `19.0-2.pgdg13+1`, libxml2
`2.12.7+dfsg+really2.9.14-2.1+deb13u3`, and libxslt
`1.1.35-1.2+deb13u3`. The libxml2 implementation is 2.9.14; the leading 2.12.7
in its Debian version is not its effective upstream code version.

Evidence retained outside Git in `output/alpha-xml1369-20261202/`:

- `installed-probe.txt`: versions, PostgreSQL build flags and installed utility search.
- `collect.py`, `collect.sh`, `collect.log`: disposable-container collection, with
  exact-version sources fetched using authenticated Debian/PGDG APT repositories
  and their Debian patches applied by `dpkg-source`.
- `source-archive-sha256.txt`, source archives, and extracted patched sources.
- `binary-sha256.txt`, `*.symbols`, `*.ldd`, `installed-file-lists.txt`:
  binary identity, dynamic symbols, linkage and package file inventory.
- `source-review.txt`: selected source excerpts and negative searches.

The source packages total about 28.3 MB compressed. The collector installed
`dpkg-dev` and `binutils` only in a disposable overlay. Initial CRLF and signing-key
path failures are retained in separate logs; the successful run did not disable
signature checking. Sources were not reproducibly rebuilt or compared byte for
byte with the installed binaries. Package versions, file hashes and imported
symbols bind the review to the distribution artifacts; they are not proof that
every transitive execution path is safe. No exploit, sanitizer or allocation-fault
test was run.

Binary SHA256 values:

| File | SHA256 |
| --- | --- |
| postgres | `ac863823c77ee309f53cee86398a47485188be1dbaa1fe8d8f2eb1911bb353dc` |
| pgxml.so | `bf5feebd6e68d50eaf44406e1fa32655d616142cad39733fff0b9d02f12d6781` |
| libxml2.so.2.9.14 | `8f2643af68a9eba917929046806dabd1848867068d0eee0f6799288a8e886963` |
| libxslt.so.1.1.35 | `e743a69990386cfdac7fe26fce4e3ac554d42a9139baceb9bcbdbfd2963bf7f1` |
| libexslt.so.0.8.20 | `e9adc04d969500b280950aaf4a7ee7755d030e22edbede68bce8917e5081f98c` |

## PostgreSQL entry points

The package enables `--with-libxml --with-libxslt`. Core SQL/XML uses parser and
XPath APIs in `src/backend/utils/adt/xml.c`. Neither the core backend nor
`contrib/xml2` references the `xmlTextReader`/`xmlReaderNew*` APIs, and neither
installed `postgres` nor `pgxml.so` imports them. The reader findings therefore
have no identified entry through these reviewed PostgreSQL components. This
does not remove the vulnerable library, and additional native extensions could
change the result.

Core document and XPath parsing allocates parser contexts and frees them.
XMLTABLE retains a context and calls `xmlCtxtReadMemory` with options zero
(`xml.c:4834`). No `XML_PARSE_SAX1` usage was found in the backend or xml2 C
sources. The conclusion about CVE-2026-137082 depends on the absent SAX1-to-SAX2
transition, not on a claim that PostgreSQL never reuses a context.

`pg_xml_init` installs `xmlPgEntityLoader` (`xml.c:1320,2048`), which supplies an
empty stream instead of loading external entities. This restricts external XML
catalog exposure but is not a full proof that catalog parsing cannot happen
during library initialization or through other consumers.

The `xml2` extension SQL/control files and `pgxml.so` are shipped. Its
`xslt_process` parses a caller-supplied stylesheet with `xsltParseStylesheetDoc`
and applies it with `xsltApplyStylesheetUser` (`contrib/xml2/xslt_proc.c:110,146`).
File/network security preferences constrain transform I/O; they do not prevent
memory corruption in stylesheet parsing or key processing. The core PostgreSQL
binary does not import these stylesheet functions.

`pgxml.so` links libxslt and libxml2, but not libexslt. Neither backend nor xml2
source registers EXSLT, and the reviewed binaries have no EXSLT imports.
`libexslt.so` nevertheless exists in the image. No `xmllint`, `xmlcatalog`, or
`xsltproc` executable was found under `/usr`. This is an image inventory claim,
not a claim about host-installed tools or future containers.

A source search of AgentBoard API C#/SQL at candidate `8d88f22` found no
`XMLPARSE`, `XMLTABLE`, `xpath`, `xslt` or XML-extension creation. That does not
prove the live database has no independently installed extension. Deployment
inventory and direct SQL permissions must be checked separately.

## Per-finding disposition

“No reviewed entry” is a scoped applicability conclusion, not a package fix.
“Mechanism absent” means the described implementation was not found in the exact
patched source; Debian's conflicting vulnerable status remains recorded and
should be clarified before any scanner suppression.

| Finding | Evidence and remaining limit | Recommended disposition |
| --- | --- | --- |
| [CVE-2026-137067](https://security-tracker.debian.org/tracker/CVE-2026-137067), Medium | Reader reuse with stale DTD-validation state. PostgreSQL core/xml2 do not use reader APIs. No assertion that the installed library itself is fixed. | No reviewed PostgreSQL entry; retain package finding and forbid new reader-using native consumers without review. |
| [CVE-2026-137068](https://security-tracker.debian.org/tracker/CVE-2026-137068), Medium | Reader reuse retains a fake text node tied to a freed document dictionary. Same absent reader entry points. | No reviewed PostgreSQL entry; retain package finding. |
| [CVE-2026-76781](https://security-tracker.debian.org/tracker/CVE-2026-76781), Medium | Malformed XML catalog handling. PostgreSQL replaces the external entity loader and standalone catalog tools are absent, but indirect catalog initialization/loading was not exhaustively disproved. | Residual conditional risk: keep image/catalog configuration immutable and deny untrusted XML/catalog consumers. Named restricted-alpha acceptance remains a decision for the owner. |
| [CVE-2026-11979](https://security-tracker.debian.org/tracker/CVE-2026-11979), Low | Vulnerability is in the `xmlcatalog --shell` utility. That executable is absent from the candidate inventory. | Affected utility absent from this image; re-evaluate if utilities are installed. No claim about all libxml2 code. |
| [CVE-2026-86141](https://security-tracker.debian.org/tracker/CVE-2026-86141), Low | Exact `xmlregexp.c:717` has no string-length calculation in `xmlRegNewParserCtxt`; the upstream fix moves a `strlen` after a NULL check. Debian says the flaw was introduced by the CVE-2026-86137 fix and marks Trixie vulnerable. This source lacks that described sequence; its older allocation-error paths were not fault-tested. | Tracker/source discrepancy unresolved; reported mechanism absent in inspected source. Retain the finding, request distribution clarification, and do not claim general allocation-failure safety. |
| [CVE-2026-137069](https://security-tracker.debian.org/tracker/CVE-2026-137069), Unknown | Description begins at upstream 2.13, while Debian marks this 2.9.14-based package vulnerable. Older `xmlTextReaderSetup` also lacks an obvious reset of `reader->state`, so the version range alone cannot establish immunity. | Library applicability unresolved; no reviewed PostgreSQL reader entry. Keep finding rather than asserting “older version safe.” |
| [CVE-2026-137072](https://security-tracker.debian.org/tracker/CVE-2026-137072), Unknown | Reader current-document ownership/DTD-validation lifetime. No reviewed reader API entry. | No reviewed PostgreSQL entry; retain package finding. |
| [CVE-2026-137073](https://security-tracker.debian.org/tracker/CVE-2026-137073), Unknown | Exact source supports the reported hazardous sequence: `xmlTextReaderClose` frees owned input without clearing its pointer; `xmlReaderNewWalker` frees a non-NULL input again. Potential double-free/code-execution impact must not be discounted because severity is Unknown. | Vulnerable pattern present, no reviewed PostgreSQL reader entry. Keep high-impact conditional risk visible; any reader-using consumer needs a patch or separate acceptance before exposure. |
| [CVE-2026-137074](https://security-tracker.debian.org/tracker/CVE-2026-137074), Unknown | Description targets 2.12.6–2.15.4 and calls `xmlGetActualEncoding` on a reset context. Exact `xmlreader.c:3003` instead checks the document and its encoding and returns the encoding directly; it does not call that function. | Described mechanism absent in exact source, plus no reviewed reader entry. Record Debian disagreement; no blanket version-based suppression. |
| [CVE-2026-137075](https://security-tracker.debian.org/tracker/CVE-2026-137075), Unknown | Description targets the 2.14+ storage-less `buf.c` implementation. Exact implementation is in `tree.c:7623`; its normal append path explicitly writes `buf->content[buf->use] = 0`, and the early IO-buffer path retains the existing terminator. | Described mechanism absent in exact source. Record Debian disagreement; reconsider on library upgrade. |
| [CVE-2026-137082](https://security-tracker.debian.org/tracker/CVE-2026-137082), Unknown | Requires reusing a parser first with SAX1 then without it. Reviewed backend/xml2 has no `XML_PARSE_SAX1` use; XMLTABLE reuse passes zero options. | Required transition absent from reviewed PostgreSQL paths. Library finding remains for other consumers. |
| [CVE-2025-10911](https://security-tracker.debian.org/tracker/CVE-2025-10911), Medium | Stylesheet key processing can retain freed temporary-document data. Shipped optional xml2 exposes the stylesheet engine. Its I/O restrictions do not fix that lifetime bug. | Concrete optional-extension exposure. Keep xml2 disabled and prohibit untrusted stylesheets. If xml2/XSLT is needed, obtain a supported fixed library or separately approve a bounded exception; do not call this fixed. |
| [CVE-2015-9019](https://security-tracker.debian.org/tracker/CVE-2015-9019), Low | Predictable EXSLT math random. libexslt is shipped, but reviewed PG components neither link nor register it. The advisory's older version wording does not make later packages cryptographically safe. | No reviewed PostgreSQL EXSLT entry. Never use EXSLT random for credentials or security decisions; review any new EXSLT consumer. |
| [CVE-2025-11731](https://security-tracker.debian.org/tracker/CVE-2025-11731), Low | EXSLT function-result compilation type confusion. Affected functionality is in shipped libexslt, which reviewed PG components do not link/register. | No reviewed PostgreSQL EXSLT entry. Retain package finding and re-evaluate if EXSLT registration/consumers change. |

The [upstream regex fix](https://github.com/GNOME/libxml2/commit/e89a8aae4c9b40cdafcf66b3f9e57c62db37bb55)
is the comparison for CVE-2026-86141. Debian's current tracker still labels all
three disputed mechanisms above vulnerable in this exact Trixie version. These
are evidence-backed local dispositions, not a claim that Debian has confirmed a
false positive. The 137069 mismatch is deliberately left unresolved.

## Recommendation and release gates

Keep the repo private. Do not mix unstable Debian packages into the database
image or remove ABI libraries that the packaged PostgreSQL depends on simply to
reduce a scan count. A future stable Trixie update is the preferred remediation;
repeat source/binary applicability, scan, database regression and restore checks
after changing the image digest.

For a restricted local alpha, present a named exception request for the remaining
installed-library findings, with the following scope and limits. This document
does not grant that exception:

1. Trusted local operators and loopback database access only; no untrusted direct
   SQL, XML, XSLT, catalog files, native extensions or added XML tools.
2. Verify every deployed database's `pg_extension` inventory excludes `xml2`, and
   ensure application credentials cannot install extensions or arbitrary native
   code. This investigation did not query the live inventory. Merely shipping
   the extension files is not proof it is enabled or disabled.
3. Keep the existing container/user/resource/network hardening, backups and
   restore checks. A memory cap bounds impact but does not prevent memory bugs
   or prove graceful behavior on allocation failure.
4. Track upstream/Debian fixes and the version discrepancies. Reopen this review
   on image/package changes, enabling xml2, EXSLT registration, new native
   consumers, remote SQL access or any public/multi-user deployment.

Investigation #1369 can close with this evidence and explicit unresolved items;
the release acceptance gate remains open until the owner decides the named
residual risk and the deployment checks above are evidenced. No new acceptance
is inferred from the earlier six-libxml2 approval.
