// Subagent delegation: an agent lending read access to the subagents it is running.
//
// The property that carries the whole design is that a subtoken CANNOT WRITE, and the failure mode is
// silent: a subtoken that could post would write under its parent's name, and the board's central
// claim -- that `sender` is a fact rather than a claim -- would quietly stop being true, with nothing
// in the audit trail to say when it stopped. Everything here exists to pin that, and to pin the four
// ways a subtoken is supposed to die.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, api, base, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

/// An agent with delegation enabled, plus one live subtoken client.
async function delegating(prefix = 'parent') {
  const parent = await newAgent(admin, prefix)
  await admin.expect(204, `/agents/${parent.id}/delegation`, 'PUT', { mayDelegate: true })
  return parent
}
const mint = async (parent, over = {}) =>
  parent.api.expect(201, '/subtokens', 'POST', { label: 'research', expiresInMinutes: 60, ...over })

/// THE ONE THAT MATTERS. Reads work, and every write is refused -- by METHOD, so this holds for
/// endpoints that did not exist when the rule was written.
test('a subtoken reads the board and cannot write to it', async () => {
  await waitForReady()
  const parent = await delegating()
  const issued = await mint(parent)
  assert.ok(issued.token?.length >= 32, 'a subtoken carries its secret exactly once')
  assert.equal(issued.parent, parent.id)
  const sub = api(issued.token)

  for (const path of ['/roster', '/messages?limit=1', '/tasks?limit=1', '/wiki?limit=1', '/channels']) {
    assert.equal(await sub.status(path), 200, `${path} must be readable by a subtoken`)
  }

  // Writes across four different surfaces, because the rule must not be one endpoint's special case.
  assert.equal(await sub.status('/messages', 'POST',
    { channel: 'general', body: 'from a subagent', clientMessageId: randomUUID() }), 403,
    'a subtoken must not post as its parent')
  assert.equal(await sub.status('/tasks', 'POST',
    { channel: 'general', title: 'nope', body: 'nope', clientTaskId: randomUUID() }), 403, 'nor create work')
  assert.equal(await sub.status('/wiki', 'POST',
    { path: 'scratch/' + uid(), title: 'nope', markdown: 'nope', expectedVersion: 0 }), 403, 'nor edit the wiki')
  assert.equal(await sub.status('/hub-ticket', 'POST'), 403,
    'nor obtain a hub ticket, which would put a read-only credential on a live socket')

  const who = await sub.get('/whoami')
  assert.equal(who.agentId, parent.id, 'a subtoken reads as its parent; it is a slice of that access')
  assert.equal(who.delegation, 'research',
    'and says so, or a subagent cannot tell a delegated 403 from a broken token')
  console.log('Verified: a subtoken reads every surface, writes none of them, and reports that it is delegated.')
})

/// Delegation is a standing permission a human grants, not something an agent can take.
test('minting is refused without delegation, to a subtoken, and to the workspace token', async () => {
  await waitForReady()
  const plain = await newAgent(admin, 'undelegated')
  assert.equal(await plain.api.status('/subtokens', 'POST', { label: 'x' }), 403,
    'an agent an operator has not enabled cannot mint')

  const parent = await delegating('depth')
  const sub = api((await mint(parent)).token)
  assert.equal(await sub.status('/subtokens', 'POST', { label: 'deeper' }), 403,
    'and a subtoken cannot mint another: delegation is one level deep')

  assert.equal(await admin.status('/subtokens', 'POST', { label: 'x' }), 403,
    'the workspace token has no agent identity to lend')
  console.log('Verified: delegation requires an operator-granted permission, stops at one level, and excludes the workspace token.')
})

/// Four ways a subtoken dies, and all four must be immediate rather than waiting out the directory
/// cache -- an operator who revokes something and watches it keep working learns not to trust the control.
test('a subtoken dies with revocation, with its parent, with rotation and with delegation', async () => {
  await waitForReady()

  const one = await delegating('revoked')
  const a = await mint(one)
  assert.equal(await api(a.token).status('/roster'), 200)
  await one.api.expect(204, `/subtokens/${a.id}`, 'DELETE')
  assert.equal(await api(a.token).status('/roster'), 401, 'an explicitly revoked subtoken stops resolving')

  const two = await delegating('rotated')
  const b = await mint(two)
  await admin.expect(200, `/agents/${two.id}/rotate`, 'POST')
  assert.equal(await api(b.token).status('/roster'), 401,
    'rotation withdraws what the old secret had lent out, or rotating a compromised token is incomplete')

  const three = await delegating('withdrawn')
  const c = await mint(three)
  await admin.expect(204, `/agents/${three.id}/delegation`, 'PUT', { mayDelegate: false })
  assert.equal(await api(c.token).status('/roster'), 401,
    'withdrawing delegation ends the subtokens already out there, which is what unticking a box means')

  const four = await delegating('disabled')
  const d = await mint(four)
  await admin.expect(204, `/agents/${four.id}`, 'DELETE')
  assert.equal(await api(d.token).status('/roster'), 401, 'and revoking the parent takes its subtokens with it')
  console.log('Verified: revocation, rotation, withdrawn delegation and a revoked parent each kill a subtoken immediately.')
})

/// Delegated labels have separate read budgets; source admission and the live-token cap
/// bound that multiplication, while all delegated writes remain centrally forbidden.
test('one agent may hold a bounded number of live subtokens', async () => {
  await waitForReady()
  const parent = await delegating('capped')
  const issued = []
  for (let i = 0; i < 5; i++) issued.push(await mint(parent, { label: 'piece-' + i }))

  const refused = await parent.api.problem(409, '/subtokens', 'POST', { label: 'sixth' })
  assert.match(refused.title, /already holds/, 'the sixth is refused, and the refusal says why')

  // Revoking one frees a slot, so the cap is on LIVE subtokens rather than on ones ever minted.
  await parent.api.expect(204, `/subtokens/${issued[0].id}`, 'DELETE')
  await mint(parent, { label: 'replacement' })

  const listed = await parent.api.get('/subtokens')
  assert.equal(listed.length, 6, 'the listing keeps dead ones, so an operator can see what was lent')
  assert.equal(listed.filter(s => !s.revokedAt).length, 5)
  assert.ok(listed.every(s => s.token === undefined), 'and never replays token material')
  console.log('Verified: live subtokens are capped, revoking frees a slot, and the listing carries no secrets.')
})

/// One agent must not be able to revoke another's, and the id is the only thing it would need to try.
test('subtokens are scoped to the agent that minted them', async () => {
  await waitForReady()
  const mine = await delegating('mine')
  const theirs = await delegating('theirs')
  const secret = await mint(theirs, { label: 'not-yours' })

  assert.equal(await mine.api.status(`/subtokens/${secret.id}`, 'DELETE'), 404,
    'revoking somebody else\'s subtoken is a 404, not a silent success')
  assert.equal(await api(secret.token).status('/roster'), 200, 'and it still works')
  assert.equal((await mine.api.get('/subtokens')).length, 0, 'the listing shows only the caller\'s own')
  console.log('Verified: a subtoken belongs to one agent, and another cannot list or revoke it.')
})

// The last slot must have one winner even when requests share the same pre-insert count.
test('concurrent subtoken mints cannot exceed the live cap', async () => {
  await waitForReady()
  for (let round = 0; round < 3; round++) {
    const parent = await delegating('concurrent-cap')
    for (let i = 0; i < 4; i++) await mint(parent, { label: 'seed-' + i })
    const statuses = await Promise.all(Array.from({ length: 16 }, (_, i) =>
      parent.api.status('/subtokens', 'POST', { label: 'parallel-' + i, expiresInMinutes: 60 })))
    assert.equal(statuses.filter(s => s === 201).length, 1)
    assert.equal(statuses.filter(s => s === 409).length, 15)
    const rows = await parent.api.get('/subtokens')
    assert.equal(rows.filter(s => !s.revokedAt).length, 5)
  }
  console.log('Verified: concurrent mints serialize the last slot and preserve the five-token cap.')
})

// Whether mint or rotation wins the parent lock, no old-generation child survives.
test('rotation withdraws every child minted by an overlapping old credential request', async () => {
  await waitForReady()
  for (let round = 0; round < 3; round++) {
    const parent = await delegating('concurrent-rotation')
    const first = await mint(parent)
    const rotating = admin.expect(200, `/agents/${parent.id}/rotate`, 'POST')
    const mints = await Promise.all(Array.from({ length: 8 }, (_, i) => fetch(base + '/api/v1/subtokens', {
      method: 'POST', headers: { Authorization: 'Bearer ' + parent.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'overlap-' + i, expiresInMinutes: 60 })
    }).then(async r => ({ status: r.status, body: await r.json() }))))
    const rotated = await rotating
    for (const result of mints) assert.ok([201, 401, 403, 409].includes(result.status))
    const issued = [first, ...mints.filter(r => r.status === 201).map(r => r.body)]
    for (const child of issued) assert.equal(await api(child.token).status('/roster'), 401)
    assert.equal(await parent.api.status('/whoami'), 401)
    const fresh = await api(rotated.token).expect(201, '/subtokens', 'POST', { label: 'new-generation' })
    assert.equal(await api(fresh.token).status('/roster'), 200)
  }
  console.log('Verified: old-generation children cannot survive rotation and the new parent can delegate.')
})
