// Rate limiting.
//
// Program.cs partitions on the presented token and keeps separate fixed windows for reads and
// writes. The shipped defaults (120 writes/min, 1200 reads/min) are far too high to exhaust
// deliberately without thousands of requests, and hammering them would make the rest of the suite
// flaky, so this test does NOT brute-force the default.
//
// To run it for real, the integrator adds ONE environment variable to the `app` service in
// compose.test.yaml:
//
//     Board__RateLimit__WritesPerMinute: "5"
//
// and the matching value to the `tests` service so this file knows the ceiling:
//
//     BOARD_WRITE_LIMIT_PER_MINUTE: "5"
//
// Without both, the test skips loudly rather than pretending to have checked anything.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, base, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()
const configured = Number.parseInt(process.env.BOARD_WRITE_LIMIT_PER_MINUTE ?? '', 10)
const enabled = Number.isInteger(configured) && configured > 0 && configured <= 40
const skip = enabled ? false
  : 'RATE LIMIT TEST SKIPPED: set Board__RateLimit__WritesPerMinute on the app service and '
    + 'BOARD_WRITE_LIMIT_PER_MINUTE (1-40, same value) on the tests service in compose.test.yaml to run it.'

if (!enabled) console.log('SKIPPED ' + skip)

test('the write window returns 429 with Retry-After and leaves reads alone', { skip }, async () => {
  await waitForReady()
  // A brand-new agent token is its own rate-limit partition, so exhausting it cannot disturb any
  // other test and no other test can have spent its budget.
  const agent = await newAgent(admin, 'rate')
  const channel = 'rate-' + uid()
  assert.equal(await agent.api.status('/channels', 'POST', { name: channel }), 201)

  // Raw fetch: the shared helper treats a 429 as a suite bug, and here it is the point.
  const write = attempt => fetch(base + '/api/v1/messages', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + agent.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel, sender: agent.id, body: 'burst ' + attempt, kind: 'message', clientMessageId: randomUUID() }),
  })
  const responses = []
  for (let attempt = 0; attempt < configured + 4; attempt++) responses.push(await write(attempt))

  const throttled = responses.filter(response => response.status === 429)
  assert.ok(throttled.length > 0, `a burst of ${configured + 4} writes must exhaust a window of ${configured}`)
  const first = throttled[0]
  assert.match(first.headers.get('retry-after') ?? '', /^\d+$/, 'a 429 tells the caller how long to back off')
  const body = await first.json()
  assert.equal(body.status, 429)
  assert.match(body.title, /Rate limit/i, 'the problem says what happened')
  assert.match(body.title, /nothing was written/i, 'and that the rejected write had no effect')
  for (const response of responses) if (response.status !== 429) await response.text()

  assert.equal((await fetch(base + '/api/v1/whoami', { headers: { Authorization: 'Bearer ' + agent.token } })).status, 200,
    'reads use a separate window, so an exhausted write budget does not blind the agent')
  assert.equal(await admin.status('/channels'), 200, 'and another token is untouched: partitions are per credential')
  console.log('Verified: the write window rejects with 429 + Retry-After while the read window and other tokens are unaffected.')
})
