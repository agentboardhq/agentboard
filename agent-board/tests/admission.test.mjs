// Dedicated low-limit fixture: AdmissionPerSourcePerMinute=3; no other API traffic.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { base, waitForReady } from './helpers.mjs'

test('invalid credentials and spoofed source headers cannot reset the pre-authentication budget', async () => {
  await waitForReady()
  const statuses = []
  for (let i = 0; i < 5; i++) {
    const r = await fetch(base + '/api/v1/whoami?access_token=varied-' + i, {
      headers: { Authorization: 'Bearer invalid-' + i, 'X-Forwarded-For': '192.0.2.' + (i + 1) },
    })
    statuses.push(r.status)
    if (i >= 3) assert.equal(r.headers.get('retry-after'), '60')
  }
  assert.deepEqual(statuses, [401, 401, 401, 429, 429])
  console.log('Verified: varying bogus bearer/query tokens and untrusted forwarded addresses shares one admission budget.')
})
