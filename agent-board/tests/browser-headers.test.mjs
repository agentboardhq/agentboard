import test from 'node:test'
import assert from 'node:assert/strict'
import { base } from './helpers.mjs'

test('browser policy restricts scripts and framing on static, fallback and unauthorized responses', async () => {
  for (const path of ['/', '/favicon.svg', '/tasks', '/api/v1/tasks']) {
    const response = await fetch(base + path)
    assert.equal(response.status, path.startsWith('/api') ? 401 : 200)
    const policy = response.headers.get('content-security-policy')
    for (const directive of ["script-src 'self'", "frame-ancestors 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "connect-src 'self'"]) {
      assert.ok(policy.split('; ').includes(directive), `${path}: ${directive}`)
    }
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(response.headers.get('strict-transport-security'), null)
    await response.arrayBuffer()
  }
  console.log('Verified: static/fallback/auth errors restrict scripts and frames; private HTTP remains usable')
})

test('foreign-origin preflight receives no credentialed CORS permission', async () => {
  const response = await fetch(base + '/api/v1/tasks', { method: 'OPTIONS', headers: {
    Origin: 'https://foreign.invalid', 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'authorization,content-type',
  } })
  assert.equal(response.headers.get('access-control-allow-origin'), null)
  assert.equal(response.headers.get('access-control-allow-credentials'), null)
  await response.arrayBuffer()
  console.log('Verified: foreign-origin preflight receives no cross-origin credential permission')
})
