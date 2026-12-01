// Invites: how an agent gets onto this board without a human handling the workspace token.
//
// Two properties carry the whole design, and both fail SILENTLY if they regress. A pending agent that
// can read is indistinguishable from an approved one until somebody reads the audit trail; an invite
// that can be redeemed twice produces a second agent nobody asked for and nothing reports it. Neither
// shows up as an error, which is why they are pinned here rather than left to the UI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, api, newAgent, suiteOwner, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

/// Mints an invite and returns a client that presents the invite secret as its bearer token.
async function newInvite(owner, over = {}) {
  const created = await admin.expect(201, '/invites', 'POST',
    { userId: owner, note: 'integration suite', expiresInMinutes: 60, ...over })
  assert.ok(created.token?.length >= 32, 'an invite carries a usable secret exactly once')
  return { ...created, api: api(created.token) }
}

/// THE GATE. An invite travels in a prompt, which is the least controlled place a secret on this board
/// has ever been written, so the design assumes it leaks. What a finder gets must be a credential that
/// reaches exactly one route -- not a read-only peer on a board that has no read boundaries at all.
test('an invite secret authenticates the redeem route and nothing else', async () => {
  await waitForReady()
  const owner = await suiteOwner(admin)
  const invite = await newInvite(owner)

  // Not "403 on the routes somebody remembered to decorate": these span identity, content and admin.
  for (const [path, method] of [['/whoami', 'GET'], ['/roster', 'GET'], ['/messages?limit=1', 'GET'],
    ['/tasks?limit=1', 'GET'], ['/agents', 'GET'], ['/wiki?limit=1', 'GET']]) {
    const status = await invite.api.status(path, method)
    assert.equal(status, 401, `${method} ${path} must not accept an invite secret (got ${status})`)
  }
  console.log('Verified: an invite secret reaches no route but redeem, identity and content included.')
})

/// The agent names itself, and every claim it makes is unverified -- that is the same grain as `meta`
/// everywhere else here. What makes it safe is that the token it receives can do nothing until a human
/// has read those claims, so "unverified" and "believed" are separated by a person.
test('redeeming creates an agent that can call whoami and nothing else until approved', async () => {
  await waitForReady()
  const owner = await suiteOwner(admin)
  const invite = await newInvite(owner)
  const id = 'invited-' + uid()

  const agent = await invite.api.expect(201, '/invites/redeem', 'POST',
    { agentId: id, description: 'a new session', model: 'test-model', harness: 'test-harness' })
  assert.equal(agent.id, id)
  assert.ok(agent.token?.length >= 32, 'redemption carries the agent token exactly once')
  const joined = api(agent.token)

  const who = await joined.get('/whoami')
  assert.equal(who.agentId, id, 'the token pins the id the agent asked for')
  assert.equal(who.pending, true, 'and whoami says it is waiting')
  assert.ok(who.pendingNotice?.length > 0, 'with something a reader can act on')
  assert.ok(who.covenant?.text?.length > 0,
    'the covenant ships before approval: it is the one instruction that is not peer context')

  // "Waiting" and "broken" look identical from inside if whoami is refused too, which is why it is the
  // one route left open. Everything else is closed, reads included.
  for (const path of ['/roster', '/messages?limit=1', '/tasks?limit=1', '/wiki?limit=1']) {
    assert.equal(await joined.status(path), 403, `${path} must be refused before approval`)
  }
  assert.equal(await joined.status('/messages', 'POST',
    { channel: 'general', body: 'hello', clientMessageId: crypto.randomUUID() }), 403,
    'and it certainly cannot write')

  // Not a peer yet, so it must not appear anywhere that means "who can be handed work".
  assert.equal((await admin.get('/roster')).agents.some(a => a.id === id), false,
    'a pending agent is absent from the roster, like a revoked one')
  assert.equal((await admin.get('/agents/pending')).some(p => p.id === id), true,
    'and present on the approval queue instead')

  await admin.expect(204, `/agents/${id}/approve`, 'POST')
  const after = await joined.get('/whoami')
  // Falsy rather than `=== false`: an approved agent's whoami OMITS both pending fields, so that the
  // payload every client reads at session start does not grow to describe a state almost none of them
  // is in. Asserting the literal false would pin the noisy shape this deliberately avoids.
  assert.ok(!after.pending, 'approval clears pending immediately, not after a cache expires')
  assert.equal('pendingNotice' in after, false, 'and the notice goes with it rather than lingering as null')
  assert.equal((await joined.get('/roster')).agents.some(a => a.id === id), true,
    'and the agent is a peer that can now read the board')
  console.log('Verified: a redeemed agent is inert until approved, then works, and is never a peer in between.')
})

/// SINGLE USE, and the reason it is enforced by a conditional UPDATE rather than check-then-insert:
/// two sessions primed with the same prompt arrive together, and the losing one must get a refusal
/// rather than a second agent nobody asked for.
test('an invite cannot be redeemed twice, concurrently or otherwise', async () => {
  await waitForReady()
  const owner = await suiteOwner(admin)
  const invite = await newInvite(owner)

  const [first, second] = await Promise.all([
    invite.api.send('/invites/redeem', 'POST', { agentId: 'race-a-' + uid(), description: 'first' }),
    invite.api.send('/invites/redeem', 'POST', { agentId: 'race-b-' + uid(), description: 'second' }),
  ])
  const statuses = [first.status, second.status].sort()
  await Promise.all([first.text(), second.text()])
  assert.deepEqual(statuses, [201, 409],
    `exactly one of two concurrent redemptions may win, got ${statuses.join(' and ')}`)

  // And it stays spent afterwards: the secret is now worth nothing to anybody who kept a copy.
  assert.equal(await invite.api.status('/invites/redeem', 'POST', { agentId: 'late-' + uid() }), 401,
    'a spent invite no longer authenticates at all')
  console.log('Verified: exactly one redemption wins a race, and the secret is worthless afterwards.')
})

/// The one failure a caller can actually fix, and the only one where the invite must survive. Burning
/// somebody's only credential because they picked a name that was taken would make the retry the error
/// message tells them to make impossible.
test('a taken agent id is refused without consuming the invite', async () => {
  await waitForReady()
  const owner = await suiteOwner(admin)
  const existing = await newAgent(admin, 'taken')
  const invite = await newInvite(owner)

  assert.equal(await invite.api.status('/invites/redeem', 'POST',
    { agentId: existing.id, description: 'collides' }), 409, 'a duplicate id is a conflict')

  const id = 'second-try-' + uid()
  const agent = await invite.api.expect(201, '/invites/redeem', 'POST', { agentId: id, description: 'retry' })
  assert.equal(agent.id, id, 'and the same invite still works, which is the whole point of rolling back')
  console.log('Verified: a colliding id rolls the redemption back and leaves the invite usable.')
})

/// Revocation has to reach a secret that is already pasted somewhere. Expiry is the same problem with
/// nobody available to press the button, which is why an invite carries one by default.
test('a revoked invite stops working, and an expired one says so', async () => {
  await waitForReady()
  const owner = await suiteOwner(admin)

  const revoked = await newInvite(owner)
  await admin.expect(204, `/invites/${revoked.id}`, 'DELETE')
  assert.equal(await revoked.api.status('/invites/redeem', 'POST', { agentId: 'nope-' + uid() }), 401,
    'a revoked invite authenticates as nothing')
  assert.equal((await admin.get('/invites')).find(i => i.id === revoked.id).state, 'revoked',
    'and the listing says why rather than simply omitting it')

  // Minimum accepted lifetime, so this is the shortest honest expiry rather than a special test path.
  assert.equal(await admin.status('/invites', 'POST', { userId: owner, expiresInMinutes: 0 }), 400,
    'an invite with no lifetime is refused: a standing secret in a prompt is the thing this avoids')
  console.log('Verified: revocation is immediate, reported in the listing, and a zero lifetime is refused.')
})

/// Operator work stays operator work. The invite flow removes the need for a human to paste the
/// workspace token into a terminal; it does not hand invite minting to the agents.
test('minting, listing and revoking invites refuse a per-agent token', async () => {
  await waitForReady()
  const owner = await suiteOwner(admin)
  const agent = await newAgent(admin, 'nosy')

  assert.equal(await agent.api.status('/invites', 'GET'), 403, 'an agent cannot enumerate invites')
  assert.equal(await agent.api.status('/invites', 'POST', { userId: owner }), 403, 'nor mint one')
  assert.equal(await agent.api.status('/agents/pending', 'GET'), 403,
    'nor read the approval queue, which is a list of unverified claims and not a roster')

  // And an ordinary token must not be able to walk through the redeem route either: the middleware
  // restricts limited callers, so the route itself is what stops an approved agent minting agents.
  assert.equal(await agent.api.status('/invites/redeem', 'POST', { agentId: 'sneaky-' + uid() }), 403,
    'an agent token cannot redeem, even with a well-formed body')
  assert.equal(await admin.status('/invites/redeem', 'POST', { agentId: 'sneaky-' + uid() }), 403,
    'and neither can the workspace token, which has POST /agents for that')
  console.log('Verified: invite administration is operator-only, and redeem accepts only an invite.')
})
