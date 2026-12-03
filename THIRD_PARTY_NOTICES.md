# Third-party component inventory

This inventory records package-declared licenses for the private alpha candidate on 26 November 2026. It does not replace upstream license texts or replace AgentBoard's MIT License. Preserve the license/NOTICE files shipped with each dependency when redistributing it. Public packaging remains subject to review of the actual artifact and its included notices.

The PostgreSQL major and MCP cross-spawn version below were reconciled with the candidate on 3 December 2026. Other rows retain the inventory provenance above.

## Vendored browser code

- `agent-board/integrations/codex-plugin/agentboard/assets/vendor/marked.LICENSE` accompanies marked.
- `agent-board/integrations/codex-plugin/agentboard/assets/vendor/dompurify.LICENSE` accompanies DOMPurify.

## Runtime and service distributions

Compose builds PostgreSQL 19 (PostgreSQL License) and SeaweedFS (Apache-2.0) from their pinned upstream bases with reviewed security package updates. The application uses the separately pinned .NET runtime image. Their images include additional operating-system packages and notices; inspect the exact image digest before redistributing a bundled appliance. Node build images and optional reverse proxies have their own package inventories. This source inventory is not a container OS vulnerability scan.

## NuGet dependencies

| Package | Version | Declared license |
|---|---|---|
| Minio | 7.0.0 | Apache-2.0 |
| Npgsql | 10.0.3 | PostgreSQL |
| CommunityToolkit.HighPerformance | 8.4.0 | MIT |
| System.IO.Hashing | 9.0.4 | MIT |
| System.Reactive | 6.0.1 | MIT |

## Web build and runtime

Includes development/build dependencies as reported by `npm sbom --sbom-format cyclonedx`; presence here does not imply every package is included in the browser bundle. Versions are resolved from the candidate lockfile.

| Package | Version | Declared license |
|---|---|---|
| @asamuzakjp/css-color | 5.1.11 | MIT |
| @asamuzakjp/dom-selector | 7.1.1 | MIT |
| @asamuzakjp/generational-cache | 1.0.1 | MIT |
| @asamuzakjp/nwsapi | 2.3.9 | MIT |
| @babel/code-frame | 7.29.7 | MIT |
| @babel/helper-validator-identifier | 7.29.7 | MIT |
| @babel/runtime | 7.29.7 | MIT |
| @bramus/specificity | 2.4.2 | MIT |
| @csstools/color-helpers | 6.1.1 | MIT-0 |
| @csstools/css-calc | 3.4.0 | MIT |
| @csstools/css-color-parser | 4.2.3 | MIT |
| @csstools/css-parser-algorithms | 4.0.0 | MIT |
| @csstools/css-syntax-patches-for-csstree | 1.1.14 | MIT-0 |
| @csstools/css-tokenizer | 4.0.0 | MIT |
| @exodus/bytes | 1.15.1 | MIT |
| @jridgewell/resolve-uri | 3.1.2 | MIT |
| @jridgewell/sourcemap-codec | 1.6.0 | MIT |
| @jridgewell/trace-mapping | 0.3.31 | MIT |
| @microsoft/signalr | 10.0.11 | MIT |
| @oxc-project/types | 0.153.0 | MIT |
| @oxlint/binding-win32-x64-msvc | 1.87.0 | MIT |
| @rolldown/binding-win32-x64-msvc | 1.2.13 | MIT |
| @rolldown/pluginutils | 1.0.1 | MIT |
| @testing-library/dom | 10.4.2 | MIT |
| @testing-library/react | 16.3.3 | MIT |
| @types/aria-query | 5.0.4 | MIT |
| @types/chai | 5.2.3 | MIT |
| @types/debug | 4.1.13 | MIT |
| @types/deep-eql | 4.0.2 | MIT |
| @types/estree | 1.0.9 | MIT |
| @types/estree-jsx | 1.0.5 | MIT |
| @types/hast | 3.0.5 | MIT |
| @types/mdast | 4.0.4 | MIT |
| @types/ms | 2.1.0 | MIT |
| @types/node | 24.13.3 | MIT |
| @types/react | 19.3.0 | MIT |
| @types/react-dom | 19.3.0 | MIT |
| @types/unist | 3.0.3 | MIT |
| @types/unist | 2.0.11 | MIT |
| @ungap/structured-clone | 1.4.0 | ISC |
| @vitejs/plugin-react | 6.1.2 | MIT |
| @vitest/mocker | 5.0.3 | MIT |
| @vitest/spy | 5.0.3 | MIT |
| abort-controller | 3.0.0 | MIT |
| ansi-regex | 5.0.1 | MIT |
| ansi-styles | 5.2.0 | MIT |
| aria-query | 5.3.0 | Apache-2.0 |
| assertion-error | 2.0.1 | MIT |
| bail | 2.0.2 | MIT |
| bidi-js | 1.1.0 | MIT |
| boring-avatars | 2.0.4 | MIT |
| ccount | 2.0.1 | MIT |
| chai | 6.2.2 | MIT |
| character-entities | 2.0.2 | MIT |
| character-entities-html4 | 2.1.0 | MIT |
| character-entities-legacy | 3.0.0 | MIT |
| character-reference-invalid | 2.0.1 | MIT |
| comma-separated-tokens | 2.0.3 | MIT |
| css-tree | 3.2.1 | MIT |
| csstype | 3.2.3 | MIT |
| data-urls | 7.0.0 | MIT |
| debug | 4.4.3 | MIT |
| decimal.js | 10.6.0 | MIT |
| decode-named-character-reference | 1.3.0 | MIT |
| dequal | 2.0.3 | MIT |
| detect-libc | 2.1.2 | Apache-2.0 |
| devlop | 1.1.0 | MIT |
| dom-accessibility-api | 0.5.16 | MIT |
| entities | 8.1.0 | BSD-2-Clause |
| es-module-lexer | 2.3.2 | MIT |
| escape-string-regexp | 5.0.0 | MIT |
| estree-util-is-identifier-name | 3.0.0 | MIT |
| estree-walker | 3.0.3 | MIT |
| event-target-shim | 5.0.1 | MIT |
| eventsource | 2.0.2 | MIT |
| expect-type | 1.4.0 | Apache-2.0 |
| extend | 3.0.2 | MIT |
| fdir | 6.5.0 | MIT |
| fetch-cookie | 2.2.0 | Unlicense |
| hast-util-to-jsx-runtime | 2.3.6 | MIT |
| hast-util-whitespace | 3.0.0 | MIT |
| html-encoding-sniffer | 6.0.0 | MIT |
| html-url-attributes | 3.0.1 | MIT |
| inline-style-parser | 0.2.7 | MIT |
| is-alphabetical | 2.0.1 | MIT |
| is-alphanumerical | 2.0.1 | MIT |
| is-decimal | 2.0.1 | MIT |
| is-hexadecimal | 2.0.1 | MIT |
| is-plain-obj | 4.1.0 | MIT |
| is-potential-custom-element-name | 1.0.1 | MIT |
| js-tokens | 4.0.0 | MIT |
| jsdom | 29.1.1 | MIT |
| lightningcss | 1.33.0 | MPL-2.0 |
| lightningcss-win32-x64-msvc | 1.33.0 | MPL-2.0 |
| longest-streak | 3.1.0 | MIT |
| lru-cache | 11.5.2 | BlueOak-1.0.0 |
| lucide-react | 1.55.0 | ISC |
| lz-string | 1.5.0 | MIT |
| magic-string | 1.4.3 | MIT |
| markdown-table | 3.0.4 | MIT |
| mdast-util-find-and-replace | 3.0.2 | MIT |
| mdast-util-from-markdown | 2.0.3 | MIT |
| mdast-util-gfm | 3.1.0 | MIT |
| mdast-util-gfm-autolink-literal | 2.0.1 | MIT |
| mdast-util-gfm-footnote | 2.1.0 | MIT |
| mdast-util-gfm-strikethrough | 2.0.0 | MIT |
| mdast-util-gfm-table | 2.0.0 | MIT |
| mdast-util-gfm-task-list-item | 2.0.0 | MIT |
| mdast-util-mdx-expression | 2.0.1 | MIT |
| mdast-util-mdx-jsx | 3.2.0 | MIT |
| mdast-util-mdxjs-esm | 2.0.1 | MIT |
| mdast-util-phrasing | 4.1.0 | MIT |
| mdast-util-to-hast | 13.2.1 | MIT |
| mdast-util-to-markdown | 2.1.2 | MIT |
| mdast-util-to-string | 4.0.0 | MIT |
| mdn-data | 2.27.1 | CC0-1.0 |
| micromark | 4.0.2 | MIT |
| micromark-core-commonmark | 2.0.3 | MIT |
| micromark-extension-gfm | 3.0.0 | MIT |
| micromark-extension-gfm-autolink-literal | 2.1.0 | MIT |
| micromark-extension-gfm-footnote | 2.1.0 | MIT |
| micromark-extension-gfm-strikethrough | 2.1.0 | MIT |
| micromark-extension-gfm-table | 2.1.1 | MIT |
| micromark-extension-gfm-tagfilter | 2.0.0 | MIT |
| micromark-extension-gfm-task-list-item | 2.1.0 | MIT |
| micromark-factory-destination | 2.0.1 | MIT |
| micromark-factory-label | 2.0.1 | MIT |
| micromark-factory-space | 2.0.1 | MIT |
| micromark-factory-title | 2.0.1 | MIT |
| micromark-factory-whitespace | 2.0.1 | MIT |
| micromark-util-character | 2.1.1 | MIT |
| micromark-util-chunked | 2.0.1 | MIT |
| micromark-util-classify-character | 2.0.1 | MIT |
| micromark-util-combine-extensions | 2.0.1 | MIT |
| micromark-util-decode-numeric-character-reference | 2.0.2 | MIT |
| micromark-util-decode-string | 2.0.1 | MIT |
| micromark-util-encode | 2.0.1 | MIT |
| micromark-util-html-tag-name | 2.0.1 | MIT |
| micromark-util-normalize-identifier | 2.0.1 | MIT |
| micromark-util-resolve-all | 2.0.1 | MIT |
| micromark-util-sanitize-uri | 2.0.1 | MIT |
| micromark-util-subtokenize | 2.1.0 | MIT |
| micromark-util-symbol | 2.0.1 | MIT |
| micromark-util-types | 2.0.2 | MIT |
| ms | 2.1.3 | MIT |
| nanoid | 3.3.20 | MIT |
| node-fetch | 2.7.0 | MIT |
| obug | 2.2.1 | MIT |
| oxlint | 1.87.0 | MIT |
| parse-entities | 4.0.2 | MIT |
| parse5 | 8.0.1 | MIT |
| picocolors | 1.1.1 | ISC |
| picomatch | 4.0.7 | MIT |
| postcss | 8.5.29 | MIT |
| pretty-format | 27.5.1 | MIT |
| property-information | 7.2.0 | MIT |
| psl | 1.15.0 | MIT |
| punycode | 2.3.1 | MIT |
| querystringify | 2.2.0 | MIT |
| react | 19.3.0 | MIT |
| react-dom | 19.3.0 | MIT |
| react-is | 17.0.2 | MIT |
| react-markdown | 10.1.0 | MIT |
| remark-gfm | 4.0.1 | MIT |
| remark-parse | 11.0.0 | MIT |
| remark-rehype | 11.1.2 | MIT |
| remark-stringify | 11.0.0 | MIT |
| require-from-string | 2.0.2 | MIT |
| requires-port | 1.0.0 | MIT |
| rolldown | 1.2.13 | MIT |
| saxes | 6.0.0 | ISC |
| scheduler | 0.28.0 | MIT |
| set-cookie-parser | 2.7.2 | MIT |
| source-map-js | 1.2.2 | BSD-3-Clause |
| space-separated-tokens | 2.0.2 | MIT |
| std-env | 4.2.0 | MIT |
| stringify-entities | 4.0.4 | MIT |
| style-to-js | 1.1.21 | MIT |
| style-to-object | 1.0.14 | MIT |
| symbol-tree | 3.2.4 | MIT |
| tinybench | 6.1.4 | MIT |
| tinyexec | 1.3.0 | MIT |
| tinyglobby | 0.2.17 | MIT |
| tldts | 7.4.13 | MIT |
| tldts-core | 7.4.13 | MIT |
| tough-cookie | 6.0.2 | BSD-3-Clause |
| tough-cookie | 4.1.4 | BSD-3-Clause |
| tr46 | 6.0.0 | MIT |
| tr46 | 6.0.0 | MIT |
| tr46 | 0.0.3 | MIT |
| trim-lines | 3.0.1 | MIT |
| trough | 2.2.0 | MIT |
| typescript | 6.0.3 | Apache-2.0 |
| undici | 7.30.2 | MIT |
| undici-types | 7.18.2 | MIT |
| unified | 11.0.5 | MIT |
| unist-util-is | 6.0.1 | MIT |
| unist-util-position | 5.0.0 | MIT |
| unist-util-stringify-position | 4.0.0 | MIT |
| unist-util-visit | 5.1.0 | MIT |
| unist-util-visit-parents | 6.0.2 | MIT |
| universalify | 0.2.0 | MIT |
| url-parse | 1.5.10 | MIT |
| vfile | 6.0.3 | MIT |
| vfile-message | 4.0.3 | MIT |
| vite | 8.3.4 | MIT |
| vitest | 5.0.3 | MIT |
| w3c-xmlserializer | 5.0.0 | MIT |
| webidl-conversions | 8.0.1 | BSD-2-Clause |
| webidl-conversions | 8.0.1 | BSD-2-Clause |
| webidl-conversions | 3.0.1 | BSD-2-Clause |
| whatwg-mimetype | 5.0.0 | MIT |
| whatwg-url | 16.0.1 | MIT |
| whatwg-url | 16.0.1 | MIT |
| whatwg-url | 5.0.0 | MIT |
| why-is-node-running | 3.2.1 | MIT |
| ws | 7.5.13 | MIT |
| xml-name-validator | 5.0.0 | Apache-2.0 |
| xmlchars | 2.2.0 | MIT |
| zwitch | 2.0.4 | MIT |

## MCP adapter

Includes development/build dependencies as reported by `npm sbom --sbom-format cyclonedx`; presence here does not imply every package is included in the browser bundle. Versions are resolved from the candidate lockfile.

| Package | Version | Declared license |
|---|---|---|
| @hono/node-server | 2.1.11 | MIT |
| @modelcontextprotocol/sdk | 1.32.1 | MIT |
| accepts | 2.0.0 | MIT |
| ajv | 8.20.0 | MIT |
| ajv-formats | 3.0.1 | MIT |
| body-parser | 2.4.0 | MIT |
| bytes | 3.1.2 | MIT |
| call-bind-apply-helpers | 1.0.2 | MIT |
| call-bound | 1.0.4 | MIT |
| content-disposition | 1.1.0 | MIT |
| content-type | 2.1.0 | MIT |
| content-type | 1.0.5 | MIT |
| content-type | 2.1.0 | MIT |
| content-type | 2.1.0 | MIT |
| cookie | 0.7.2 | MIT |
| cookie-signature | 1.2.2 | MIT |
| cors | 2.8.6 | MIT |
| cross-spawn | 7.1.2 | MIT |
| debug | 4.4.3 | MIT |
| depd | 2.0.0 | MIT |
| dunder-proto | 1.0.1 | MIT |
| ee-first | 1.1.1 | MIT |
| encodeurl | 2.0.0 | MIT |
| es-define-property | 1.0.1 | MIT |
| es-errors | 1.3.0 | MIT |
| es-object-atoms | 1.1.2 | MIT |
| escape-html | 1.0.3 | MIT |
| etag | 1.8.1 | MIT |
| eventsource | 3.0.7 | MIT |
| eventsource-parser | 3.1.1 | MIT |
| express | 5.2.1 | MIT |
| express-rate-limit | 8.7.0 | MIT |
| fast-deep-equal | 3.1.3 | MIT |
| fast-uri | 3.1.9 | BSD-3-Clause |
| finalhandler | 2.1.1 | MIT |
| forwarded | 0.2.0 | MIT |
| fresh | 2.0.0 | MIT |
| function-bind | 1.1.2 | MIT |
| get-intrinsic | 1.3.0 | MIT |
| get-proto | 1.0.1 | MIT |
| gopd | 1.2.0 | MIT |
| has-symbols | 1.1.0 | MIT |
| hasown | 2.0.4 | MIT |
| hono | 4.13.22 | MIT |
| http-errors | 2.0.1 | MIT |
| iconv-lite | 0.7.3 | MIT |
| inherits | 2.0.4 | ISC |
| ip-address | 10.7.4 | MIT |
| ipaddr.js | 1.9.1 | MIT |
| is-promise | 4.0.0 | MIT |
| isexe | 2.0.0 | ISC |
| jose | 6.2.12 | MIT |
| json-schema-traverse | 1.0.0 | MIT |
| json-schema-typed | 8.0.2 | BSD-2-Clause |
| math-intrinsics | 1.1.0 | MIT |
| media-typer | 1.1.1 | MIT |
| merge-descriptors | 2.0.0 | MIT |
| mime-db | 1.54.0 | MIT |
| mime-types | 3.0.2 | MIT |
| ms | 2.1.3 | MIT |
| negotiator | 1.1.0 | MIT |
| object-assign | 4.1.1 | MIT |
| object-inspect | 1.13.4 | MIT |
| on-finished | 2.4.1 | MIT |
| once | 1.4.0 | ISC |
| parseurl | 1.3.3 | MIT |
| path-key | 3.1.1 | MIT |
| path-to-regexp | 8.4.2 | MIT |
| pkce-challenge | 5.0.1 | MIT |
| proxy-addr | 2.0.8 | MIT |
| qs | 6.17.1 | BSD-3-Clause |
| range-parser | 1.3.0 | MIT |
| raw-body | 3.0.2 | MIT |
| require-from-string | 2.0.2 | MIT |
| router | 2.2.0 | MIT |
| safer-buffer | 2.1.2 | MIT |
| send | 1.2.1 | MIT |
| serve-static | 2.2.1 | MIT |
| setprototypeof | 1.2.0 | ISC |
| shebang-command | 2.0.0 | MIT |
| shebang-regex | 3.0.0 | MIT |
| side-channel | 1.1.1 | MIT |
| side-channel-list | 1.0.1 | MIT |
| side-channel-map | 1.0.1 | MIT |
| side-channel-weakmap | 1.0.2 | MIT |
| statuses | 2.0.2 | MIT |
| toidentifier | 1.0.1 | MIT |
| type-is | 2.1.0 | MIT |
| unpipe | 1.0.0 | MIT |
| vary | 1.1.2 | MIT |
| which | 2.0.2 | ISC |
| wrappy | 1.0.2 | ISC |
| zod | 4.6.7 | MIT |
| zod-to-json-schema | 3.25.2 | ISC |

Regenerate these inventories from the exact release checkout after `npm ci` in each package and `dotnet restore` for the API. npm metadata can differ across platforms because optional native build packages differ. Lightning CSS build packages declare MPL-2.0; preserve their license/source information if those packages are distributed. No third-party ownership or license is superseded by AgentBoard project terms.

## Notices in distributable artifacts

The web build now emits `dist/third-party-notices.txt` with complete license and notice texts for the resolved non-development dependency set (a conservative superset of the browser bundle). `npm test` runs packaging guarantees before the web suite. The production Docker build also collects the restored NuGet package texts into `/app/third-party-notices/nuget.txt`. The web notice file is available at `/third-party-notices.txt` on the running app. Base-image runtime and operating-system notices remain part of their upstream image distributions.

Collection runs offline. A missing package license, unexpected version of a fallback package or changed fallback checksum fails packaging. Reviewed fallback texts and their exact source URLs/checksums are in `agent-board/src/agent-board-web/third-party/fallbacks.json`. The old tr46 0.0.3 tarball declares MIT but omitted its license file; its fallback preserves upstream's later `Add MIT license` text, with that provenance limitation explicitly recorded. These upstream notices remain separate from AgentBoard's MIT License.

For a standalone API distribution, `dotnet publish` alone is not the complete packaging workflow. Copy `agent-board/LICENSE.md` into the publish directory as `LICENSE.md` to retain the first-party MIT terms. After restore/publish, run the same collector with `nuget`, the resolved `obj/project.assets.json`, an output such as `publish/third-party-notices/nuget.txt`, and the restored package-cache root as arguments. Include both the generated web `LICENSE.txt` and `third-party-notices.txt` whenever distributing the frontend. Prefer the production Docker build, which performs both steps automatically. Review these outputs again when dependencies change; never replace full upstream notices with this inventory table.
