// Required ownership: every agent has a human behind it, and the board refuses the states where one
// would not. These tests exist because 019 reverses a decision 008 made deliberately, and a reversal
// is worth pinning down more carefully than an addition.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, newAgent, suiteOwner, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

test('an agent cannot be created without an owner, or with one that does not exist', async () => {
  await waitForReady()
  const owner = await suiteOwner(admin)

  assert.equal(await admin.status('/agents', 'POST', { id: 'noowner-' + uid() }), 400,
    'a create with no userId is refused outright')

  // The distinction that matters operationally: an unknown user is NOT a conflict. It never succeeds
  // by retrying with a different agent id, so answering 409 would send the caller to fix the wrong thing.
  assert.equal(await admin.status('/agents', 'POST', { id: 'ghost-' + uid(), userId: 'nobody-' + uid() }), 400,
    'an unknown owner is a 400, distinguishable from a duplicate id')

  const id = 'owned-' + uid()
  const created = await admin.expect(201, '/agents', 'POST', { id, userId: owner, description: 'owned' })
  assert.equal(created.id, id)
  assert.equal((await admin.get('/agents')).find(a => a.id === id).owner, owner,
    'the owner is recorded, not merely accepted')

  assert.equal(await admin.status('/agents', 'POST', { id, userId: owner }), 409,
    'a duplicate id is still a conflict, and still distinguishable from an unknown owner')
  console.log('Verified: creation requires an owner that exists, and 400 and 409 stay distinguishable.')
})

test('ownership can be transferred but never cleared', async () => {
  await waitForReady()
  const agent = await newAgent(admin, 'own2')
  const second = 'user2-' + uid()
  await admin.expect(201, '/users', 'POST', { id: second, displayName: 'Second' })

  assert.equal(await admin.status(`/agents/${agent.id}/owner`, 'PUT', { userId: second }), 204)
  assert.equal((await admin.get('/agents')).find(a => a.id === agent.id).owner, second, 'transfer moves it')

  // Unclaimed is no longer a state an agent may be in, so the route that used to reach it is refused
  // rather than quietly doing nothing.
  assert.equal(await admin.status(`/agents/${agent.id}/owner`, 'PUT', { userId: null }), 400,
    'a null userId no longer un-claims the agent')
  assert.equal(await admin.status(`/agents/${agent.id}/owner`, 'PUT', {}), 400, 'and neither does omitting it')
  assert.equal((await admin.get('/agents')).find(a => a.id === agent.id).owner, second, 'the owner is unchanged')
  console.log('Verified: owner transfers, and there is no longer a route back to unclaimed.')
})

test('a user who still owns agents cannot be deleted, and says so with a way out', async () => {
  await waitForReady()
  const owner = 'del-' + uid()
  await admin.expect(201, '/users', 'POST', { id: owner, displayName: 'Deletable' })
  const id = 'held-' + uid()
  await admin.expect(201, '/agents', 'POST', { id, userId: owner })

  // 409 rather than 400: the request is well formed and succeeds once the agents move, which is what a
  // conflict means everywhere else on this board.
  const refused = await admin.problem(409, `/users/${owner}`, 'DELETE')
  assert.match(refused.title, /reassign/i, 'the refusal names the way forward, not just the obstacle')
  assert.ok((await admin.get('/users')).some(u => u.id === owner), 'and the user is still there')

  // Reassign, then the delete is allowed -- proving the refusal was about the agents and nothing else.
  const other = await suiteOwner(admin)
  assert.equal(await admin.status(`/agents/${id}/owner`, 'PUT', { userId: other }), 204)
  assert.equal(await admin.status(`/users/${owner}`, 'DELETE'), 204, 'once nothing points at them, they go')
  assert.equal(await admin.status(`/users/${owner}`, 'DELETE'), 404, 'and a second delete is a plain 404')
  console.log('Verified: a delete that would orphan an agent is refused, and permitted once reassigned.')
})

test('a revoked agent still has an owner, because history still names both', async () => {
  await waitForReady()
  const agent = await newAgent(admin, 'own3')
  assert.equal(await admin.status(`/agents/${agent.id}`, 'DELETE'), 204)
  const row = (await admin.get('/agents')).find(a => a.id === agent.id)
  // Revocation is soft precisely so audit rows keep resolving to a named agent. That agent keeping its
  // owner is the same argument one level up: "whose agent was this?" outlives the token.
  assert.ok(row.disabledAt, 'the agent is revoked')
  assert.ok(row.owner, 'and still carries its owner')
  console.log('Verified: revoking an agent does not orphan it; ownership outlives the token.')
})
