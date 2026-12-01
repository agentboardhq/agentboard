// Whether the file NODE_EXTRA_CA_CERTS names is something Node can actually trust.
//
// A module of its own, rather than a few lines in server.mjs, so a test can import it: server.mjs
// connects to stdio the moment it is loaded, and a check that can only be exercised by starting the whole
// adapter ends up tested by hand once and never again.
//
// The first version looked for the text "-----BEGIN CERTIFICATE-----" and nothing more, so a block with
// that marker around junk passed, which is exactly the "invalid CA material" this exists to refuse. Every
// block is therefore parsed as X.509 by Node's own parser. A regex can say a file LOOKS like a
// certificate; only parsing says Node will be able to use it.
import { X509Certificate } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'

const BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g

/**
 * Null when `path` holds one or more valid PEM certificates and nothing else that matters; otherwise a
 * sentence saying what is wrong with it, written to follow "NODE_EXTRA_CA_CERTS=<path> ".
 *
 * Text OUTSIDE the PEM blocks is allowed, deliberately: certificate bundles routinely carry comment lines
 * (`# Issuer: ...`) between blocks, and Node's loader skips them, so refusing them would reject bundles
 * that work. Everything INSIDE a block has to parse.
 */
export function caProblem(path) {
  let info
  try { info = statSync(path) }
  catch (error) { return error.code === 'ENOENT' ? 'does not exist in the container' : `cannot be read (${error.code ?? 'error'})` }
  // Docker's doing, usually: a --volume whose host source does not exist is created as an empty directory
  // and mounted anyway, so a mistyped path arrives here as a directory rather than as an error.
  if (!info.isFile()) return 'is a directory or other non-file -- Docker creates an empty directory when a --volume source does not exist'

  let text
  try { text = readFileSync(path, 'latin1') } // latin1: every byte maps, so DER cannot throw while decoding
  catch (error) { return `cannot be read (${error.code ?? 'error'})` }

  // Before anything else, and on the raw text: a key anywhere in the file means the wrong file -- or a
  // combined bundle -- was mounted, and only the public certificate belongs in this container.
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) return 'contains a private key; mount only the public CA certificate'

  const blocks = [...text.matchAll(BLOCK)]
  // A BEGIN with no matching END would otherwise be skipped silently by the block pattern, letting a
  // truncated second certificate pass because the first one was fine.
  const opened = (text.match(/-----BEGIN /g) ?? []).length
  if (opened !== blocks.length) return 'has a PEM block with no matching END line (truncated or mismatched labels)'
  if (blocks.length === 0) return 'is not a PEM certificate -- a DER (binary) certificate must be converted to PEM first'

  for (const [index, [whole, label]] of blocks.entries()) {
    if (label !== 'CERTIFICATE') return `holds a "${label}" block (block ${index + 1}); only CERTIFICATE blocks belong here`
    try { new X509Certificate(whole) }
    catch { return `has a CERTIFICATE block that does not parse as X.509 (block ${index + 1} of ${blocks.length})` }
  }
  return null
}
