// Hub tickets. The deliberate break in v0.2 is that a long-lived token in ?access_token= no longer
// authenticates the SignalR handshake; only a single-use ticket does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, adminToken, negotiate, newAgent, waitForReady } from './helpers.mjs'

const admin = operatorClient()
const bearer = token => ({ Authorization: 'Bearer ' + token })

test('a hub ticket is minted for any authenticated caller and expires in seconds', async () => {
  await waitForReady()
  const minted = await admin.expect(200, '/hub-ticket', 'POST')
  assert.ok(typeof minted.ticket === 'string' && minted.ticket.length >= 32, 'a ticket is issued')
  assert.equal(minted.expiresInSeconds, 30, 'the ticket says how briefly it is worth anything')
  assert.notEqual(minted.ticket, adminToken, 'the ticket is not the long-lived token in disguise')
  const second = await admin.expect(200, '/hub-ticket', 'POST')
  assert.notEqual(second.ticket, minted.ticket, 'every mint is a distinct secret')

  const agent = await newAgent(admin, 'hub')
  const agentTicket = await agent.api.expect(200, '/hub-ticket', 'POST')
  assert.equal((await negotiate('&access_token=' + encodeURIComponent(agentTicket.ticket))).status, 200,
    'a per-agent caller can reach the hub through a ticket of its own')
  console.log('Verified: POST /hub-ticket issues distinct short-lived tickets to admin and agent callers.')
})

test('the long-lived token is refused in the hub query string and accepted in the header', async () => {
  const refused = await negotiate('&access_token=' + encodeURIComponent(adminToken))
  assert.equal(refused.status, 401,
    'BREAKING CHANGE: a long-lived workspace token in ?access_token= no longer authenticates the hub')
  const body = await refused.json()
  assert.match(body.title, /hub ticket/i, 'the 401 names the ticket flow the client must adopt')
  assert.match(body.title, /hub-ticket/, 'the 401 names the endpoint that mints one')
  assert.ok(!JSON.stringify(body).includes(adminToken), 'the presented credential is never echoed back')

  assert.equal((await negotiate('', bearer(adminToken))).status, 200,
    'the same long-lived token in the Authorization header still works, so non-browser clients need no ticket')
  assert.equal((await negotiate()).status, 401, 'no credential at all is still 401')
  console.log('Verified: hub query-string auth accepts only tickets; header auth with the workspace token is unchanged.')
})

test('a ticket is redeemable exactly once, through either channel', async () => {
  const viaQuery = (await admin.expect(200, '/hub-ticket', 'POST')).ticket
  assert.equal((await negotiate('&access_token=' + encodeURIComponent(viaQuery))).status, 200, 'first redemption succeeds')
  assert.equal((await negotiate('&access_token=' + encodeURIComponent(viaQuery))).status, 401,
    'a replayed ticket is indistinguishable from a bogus one')

  // The SignalR JS client sends its access token as a header on negotiate and in the query string
  // only on the upgrade, so a ticket has to be redeemable through either channel.
  const viaHeader = (await admin.expect(200, '/hub-ticket', 'POST')).ticket
  assert.equal((await negotiate('', bearer(viaHeader))).status, 200, 'a ticket works in the Authorization header')
  assert.equal((await negotiate('', bearer(viaHeader))).status, 401, 'and is consumed there too')

  assert.equal((await negotiate('&access_token=obviously-not-a-ticket')).status, 401, 'a garbage ticket is 401')
  assert.equal((await negotiate('&access_token=')).status, 401, 'an empty ticket is 401')
  console.log('Verified: tickets are single use in both the query string and the header; replay and garbage both 401.')
})


async function liveSocket(client) {
  const { base } = await import('./helpers.mjs')
  const { ticket } = await client.expect(200, '/hub-ticket', 'POST')
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/hubs/board?access_token=' + encodeURIComponent(ticket))
  const frames = []
  const closed = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }))
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SignalR handshake timed out')), 5000)
    socket.addEventListener('open', () => socket.send(JSON.stringify({ protocol: 'json', version: 1 }) + String.fromCharCode(30)))
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('SignalR connection refused')) })
    socket.addEventListener('message', event => {
      for (const part of String(event.data).split(String.fromCharCode(30)).filter(Boolean)) {
        const frame = JSON.parse(part); frames.push(frame)
        if (Object.keys(frame).length === 0) { clearTimeout(timer); resolve() }
      }
    })
  })
  return { socket, frames, closed }
}

async function eventually(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('Expected live notification did not arrive')
}

for (const transition of ['revoke', 'rotate']) {
  test(`agent ${transition} invalidates outstanding tickets and disconnects live streams without affecting peers`, async () => {
    const { randomUUID } = await import('node:crypto')
    const { api } = await import('./helpers.mjs')
    const agent = await newAgent(admin, 'live')
    const unaffected = await newAgent(admin, 'peer')
    const victim = await liveSocket(agent.api)
    const peer = await liveSocket(unaffected.api)
    const ticket = (await agent.api.expect(200, '/hub-ticket', 'POST')).ticket
    const channel = 'live-' + randomUUID().slice(0, 8)
    await admin.expect(201, '/channels', 'POST', { name: channel })
    const post = body => admin.expect(201, '/messages', 'POST', {
      channel, sender: 'human', body, kind: 'update', clientMessageId: randomUUID(),
    })
    try {
      const before = await post('Before transition')
      await eventually(() => victim.frames.some(f => f.target === 'messageCreated' && f.arguments[0].id === before.id))
      let replacement
      if (transition === 'revoke') await admin.expect(204, `/agents/${agent.id}`, 'DELETE')
      else replacement = await admin.expect(200, `/agents/${agent.id}/rotate`, 'POST')
      await Promise.race([victim.closed, new Promise((_, reject) => setTimeout(() => reject(new Error('Revoked stream remained open')), 3000))])
      assert.equal(await agent.api.status('/whoami'), 401)
      assert.equal((await negotiate('&access_token=' + encodeURIComponent(ticket))).status, 401)
      const after = await post('After transition')
      await eventually(() => peer.frames.some(f => f.target === 'messageCreated' && f.arguments[0].id === after.id))
      assert.equal(victim.frames.some(f => f.target === 'messageCreated' && f.arguments[0].id === after.id), false)
      if (replacement) {
        const fresh = await liveSocket(api(replacement.token)); fresh.socket.close()
      }
      console.log(`Verified: ${transition} kills pending tickets and live delivery; another agent and fresh rotated credentials remain usable.`)
    } finally { victim.socket.close(); peer.socket.close() }
  })
}
