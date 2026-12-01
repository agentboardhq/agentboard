import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { collect } from './build-notices.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agentboard-notices-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, content) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content)) }
  put('fallbacks.json', {})
  put('package-lock.json', { packages: { '': {}, 'node_modules/alpha': { version: '1.0.0' }, 'node_modules/dev-only': { version: '1', dev: true } } })
  put('node_modules/alpha/package.json', { name: 'alpha', version: '1.0.0' })
  return { root, put, read: () => collect('web', root, '', join(root, 'fallbacks.json')) }
}

test('complete license and nested third-party notices survive packaging without host paths', t => {
  const f = fixture(t)
  f.put('node_modules/alpha/LICENSE', 'Copyright Example\nFull permission and disclaimer text.\n')
  f.put('node_modules/alpha/src/third-party-notices.txt', 'Inherited author and permission text.\n')
  const output = f.read()
  assert.match(output, /Full permission and disclaimer text/)
  assert.match(output, /Inherited author and permission text/)
  assert.ok(!output.includes(f.root))
  assert.ok(!output.includes('dev-only'))
  console.log('Verified: complete license and nested notices are preserved without development-only packages or machine paths.')
})

test('missing license text refuses a distributable artifact', t => {
  const f = fixture(t)
  f.put('node_modules/alpha/NOTICE', 'Attribution alone is not a license.')
  f.put('node_modules/alpha/vendor/LICENSE', 'A vendor license does not grant rights to the parent package.')
  assert.throws(f.read, /Missing license text/)
  console.log('Verified: an attribution notice cannot silently substitute for the required license text.')
})

test('reviewed fallback rejects changed bytes and a new package version', t => {
  const f = fixture(t), body = 'Reviewed full license text.\n'
  f.put('fallback.txt', body)
  f.put('fallbacks.json', { 'web:alpha@1.0.0': [{ file: 'fallback.txt', source: 'https://example.test/pinned/LICENSE', sha256: createHash('sha256').update(body).digest('hex') }] })
  assert.match(f.read(), /Reviewed full license text/)
  f.put('fallback.txt', 'Changed text')
  assert.throws(f.read, /checksum mismatch/)
  f.put('fallback.txt', body)
  f.put('package-lock.json', { packages: { 'node_modules/alpha': { version: '2.0.0' } } })
  f.put('node_modules/alpha/package.json', { name: 'alpha', version: '2.0.0' })
  assert.throws(f.read, /Review fallback for new package version/)
  console.log('Verified: changed fallback text and dependency versions require a fresh license review.')
})

test('equivalent restored packages produce identical notices across absolute roots', t => {
  const a = fixture(t), b = fixture(t)
  for (const f of [a, b]) {
    f.put('node_modules/alpha/UNLICENSE', 'Public-domain dedication and warranty disclaimer.\n')
    f.put('node_modules/beta/package.json', { name: 'beta', version: '1.0.0' })
    f.put('node_modules/beta/LICENSE', 'Second package full license.\n')
  }
  a.put('package-lock.json', { packages: { 'node_modules/alpha': { version: '1.0.0' }, 'node_modules/beta': { version: '1.0.0' } } })
  b.put('package-lock.json', { packages: { 'node_modules/beta': { version: '1.0.0' }, 'node_modules/alpha': { version: '1.0.0' } } })
  assert.equal(a.read(), b.read())
  console.log('Verified: notice output is deterministic and recognizes UNLICENSE.')
})

test('NuGet notice artifact contains resolved transitive package license and notices', t => {
  const f = fixture(t)
  f.put('assets.json', { libraries: { 'Example.Dependency/3.0.0': { type: 'package', path: 'example.dependency/3.0.0' } } })
  f.put('cache/example.dependency/3.0.0/LICENSE.TXT', 'Complete NuGet license.\n')
  f.put('cache/example.dependency/3.0.0/THIRD-PARTY-NOTICES.TXT', 'Inherited NuGet notices.\n')
  const output = collect('nuget', join(f.root, 'assets.json'), join(f.root, 'cache'), join(f.root, 'fallbacks.json'))
  assert.match(output, /Example.Dependency@3.0.0/)
  assert.match(output, /Complete NuGet license/)
  assert.match(output, /Inherited NuGet notices/)
  console.log('Verified: NuGet packaging retains transitive license and inherited notice text.')
})
