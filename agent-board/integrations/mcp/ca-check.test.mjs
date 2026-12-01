// What NODE_EXTRA_CA_CERTS may name, exercised through the real check rather than its patterns.
//
// Run: node --test integrations/mcp/ca-check.test.mjs  (no dependencies; also runs inside the adapter image)
//
// The two certificates below are PUBLIC fixtures: self-signed, generated for this file, their private keys
// deleted the moment they were made. Nothing here is a credential, and the "private key" case uses a block
// that only has the shape of one -- the check refuses on the label, so no real key ever needs to exist in
// this repository. They carry CRLF line endings because that is what openssl wrote on Windows, and a
// certificate file can arrive either way.
//
// The case that motivated the file is the marker test: the first version of this check looked for the
// text BEGIN CERTIFICATE and passed a block with that marker around junk. Every refused case below would
// have passed that version except the key, the directory and the missing file, which is the point of
// having them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caProblem } from './ca-check.mjs'

const ONE = "-----BEGIN CERTIFICATE-----\r\nMIIBqjCCAU+gAwIBAgIUb5I6tc0hIzD/XSN2D4UF4vLr9s8wCgYIKoZIzj0EAwIw\r\nKjEoMCYGA1UEAwwfYWdlbnRib2FyZCBjYS1jaGVjayBmaXh0dXJlIG9uZTAeFw0y\r\nNjEwMDMxOTU4MzJaFw0zNjA5MzAxOTU4MzJaMCoxKDAmBgNVBAMMH2FnZW50Ym9h\r\ncmQgY2EtY2hlY2sgZml4dHVyZSBvbmUwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC\r\nAATLCP7+hoUASDgN7nVhr8Iv5y+iFHir13gsyCgUWitXNO6z4u1yMYsgl6pqbk01\r\nKMS3XArdWnTpdB6C+nS4iyLpo1MwUTAdBgNVHQ4EFgQUN9E6nGn5Bmi/V4Bl+/4F\r\nfBn2DrowHwYDVR0jBBgwFoAUN9E6nGn5Bmi/V4Bl+/4FfBn2DrowDwYDVR0TAQH/\r\nBAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEAmTpaZTbzXA2L6r53kg1TlX8xR17u\r\nvt9XOEvlQeFRXzsCIQCqS0CqsGycnaX95CWBFIWHGXbMrn3oM9io0ZjObXHYRg==\r\n-----END CERTIFICATE-----"
const TWO = "-----BEGIN CERTIFICATE-----\r\nMIIBqTCCAU+gAwIBAgIUbYh3fAUvElNKg6sUl+mmrV/xEFcwCgYIKoZIzj0EAwIw\r\nKjEoMCYGA1UEAwwfYWdlbnRib2FyZCBjYS1jaGVjayBmaXh0dXJlIHR3bzAeFw0y\r\nNjEwMDMxOTU4MzJaFw0zNjA5MzAxOTU4MzJaMCoxKDAmBgNVBAMMH2FnZW50Ym9h\r\ncmQgY2EtY2hlY2sgZml4dHVyZSB0d28wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC\r\nAASZJxSjZVkmM55nJei+ZHzfAveZCBAPVk+ukgP2M8Ca9qgcSJhtLpFm0lIrDkY0\r\nCG7B5WdXzzD5eJS5WC5vl+EDo1MwUTAdBgNVHQ4EFgQUUZN1P95hLLf+vZTRINBS\r\n5uhmrtUwHwYDVR0jBBgwFoAUUZN1P95hLLf+vZTRINBS5uhmrtUwDwYDVR0TAQH/\r\nBAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiACsBRXMVyplCxnLowW/WyWTe8B7yg2\r\nJDrST45LnRzfhAIhAP+vTbvyEGKKrMyzTOWAkBmPddwkvN7R1C81u4CyPA2I\r\n-----END CERTIFICATE-----"

const dir = mkdtempSync(join(tmpdir(), 'ca-check-'))
let n = 0
const file = content => { const path = join(dir, `case-${++n}.pem`); writeFileSync(path, content); return path }
// The base64 between the markers, joined, whichever line ending the fixture uses.
const body = pem => pem.split(/\r?\n/).filter(line => !line.startsWith('-----')).join('')
const block = base64 => `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`

function accepts(path, what) {
  assert.equal(caProblem(path), null, `${what} should be accepted`)
  console.log(`Verified: accepted -- ${what}`)
}
function refuses(path, pattern, what) {
  const problem = caProblem(path)
  assert.ok(problem, `${what} must be refused, but was accepted`)
  assert.match(problem, pattern)
  console.log(`Verified: refused -- ${what}: "${problem}"`)
}

test.after(() => rmSync(dir, { recursive: true, force: true }))

test('a single valid certificate is accepted', () =>
  accepts(file(ONE + '\n'), 'one PEM certificate'))

test('the same certificate with LF line endings is accepted too', () =>
  accepts(file(ONE.replace(/\r\n/g, '\n') + '\n'), 'one PEM certificate, LF'))

test('a bundle of valid certificates is accepted, with comment lines between the blocks', () =>
  accepts(file(`# Issuer: fixture one\n${ONE}\n\n# Issuer: fixture two\n${TWO}\n`), 'a two-certificate bundle with comment lines'))

test('a CERTIFICATE marker around a non-certificate payload is refused -- the case the regex-only check passed', () =>
  refuses(file(block(Buffer.from('this is not a certificate at all').toString('base64'))),
    /does not parse as X\.509/, 'markers around a non-certificate payload'))

test('an empty CERTIFICATE block is refused', () =>
  refuses(file('-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n'), /does not parse as X\.509/, 'a marker-only block'))

test('a CERTIFICATE block whose base64 is corrupt is refused', () => {
  const b = body(ONE)
  refuses(file(block(b.slice(0, 40) + '!!!not*base64###' + b.slice(56))), /does not parse as X\.509/, 'corrupt base64')
})

test('a certificate cut short inside its own block is refused', () =>
  refuses(file(block(body(ONE).slice(0, 200))), /does not parse as X\.509/, 'a certificate truncated inside the block'))

test('a bundle with one good and one malformed block is refused, naming the bad block', () =>
  refuses(file(`${ONE}\n${block('AAAA')}`), /block 2 of 2/, 'a valid block followed by a malformed one'))

test('a block with no END line is refused rather than skipped', () =>
  refuses(file(`${ONE}\n-----BEGIN CERTIFICATE-----\n${body(TWO).slice(0, 64)}\n`), /no matching END/, 'a second certificate with no END line'))

test('a DER (binary) certificate is refused, with the reason', () =>
  refuses(file(Buffer.from(body(ONE), 'base64')), /DER/, 'a valid certificate in DER form'))

test('a file containing a private key is refused, even beside a valid certificate', () =>
  refuses(file(`${ONE}\n-----BEGIN PRIVATE KEY-----\nbm90IGEgcmVhbCBrZXk=\n-----END PRIVATE KEY-----\n`), /private key/, 'a certificate plus a key-shaped block'))

test('an EC private key label is caught as well as the PKCS#8 one', () =>
  refuses(file(`-----BEGIN EC PRIVATE KEY-----\nbm90IGEgcmVhbCBrZXk=\n-----END EC PRIVATE KEY-----\n`), /private key/, 'an EC PRIVATE KEY block'))

test('a block that is not a certificate is refused by its label', () =>
  refuses(file('-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n'), /"PUBLIC KEY" block/, 'a PUBLIC KEY block'))

test('an empty file is refused', () =>
  refuses(file(''), /not a PEM certificate/, 'an empty file'))

test('a directory -- what Docker creates for a missing --volume source -- is refused', () => {
  const sub = join(dir, 'docker-made-this')
  mkdirSync(sub)
  refuses(sub, /directory/, 'a directory at the certificate path')
})

test('a path that does not exist is refused', () =>
  refuses(join(dir, 'no-such-file.pem'), /does not exist/, 'a missing file'))
