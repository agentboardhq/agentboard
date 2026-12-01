// The switch from single-user to administered mode, and everything that needs a human (#492, checkpoint 2).
// The failures guarded here: two "first" admins created by a race; a workspace token that keeps making or
// resetting accounts after the board has a named admin -- each one a human principal it could sign in as;
// operator allows that silently survive the switch; a work-giver list that the wrong human, the operator or
// the agent itself can still change; a forged human label that gives work as that human; and a board left
// with no enabled admin.
//
// It runs on its own FRESH board (fresh-board.mjs), right after sender-principal.test.mjs, and performs that
// board's bootstrap itself as a race, handing the winner to helpers.accountAdmin for the tests after it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { accountAdmin, adoptAccountAdmin, admin as operatorClient, api, newAgent, uid, waitForReady } from './helpers.mjs'

const operator = operatorClient()
const anonymous = api()
const password = 'test-only-human-password-492'

async function human(admin, { isAdmin = false } = {}) {
  const email = uid() + '@example.test'
  const account = await admin.expect(201, '/auth/accounts', 'POST', { name: 'Bootstrap test human', email, password, isAdmin })
  const session = await anonymous.expect(200, '/auth/login', 'POST', { email, password })
  return { ...account, principal: 'human:' + account.id, api: api(session.token) }
}

async function room(prefix) {
  const channel = `${prefix}-${uid()}`
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const post = (client, extra) => client.expect(201, '/messages', 'POST',
    { channel, sender: 'label', body: 'work ' + uid(), clientMessageId: randomUUID(), ...extra })
  return { post }
}

/// THE BOOTSTRAP, AS A RACE. Two "first admin" creations at once: exactly one board, one first admin. In the
/// same transaction the board leaves single-user mode, and an operator allow made under it is suspended --
/// kept and marked, not silently kept and not silently gone.
test('the first named admin is created exactly once, and its creation switches the board to administered mode', async () => {
  await waitForReady()
  const agent = await newAgent(operator, 'bootstrap-target')
  assert.equal((await operator.get(`/agents/${agent.id}/work-givers`)).mode, 'single-user',
    'precondition: this runs on a board nothing has bootstrapped yet (see fresh-board.mjs)')
  await operator.expect(200, `/agents/${agent.id}/work-givers`, 'PUT', { principal: 'operator', allowed: true })

  const candidates = [0, 1].map(() => ({ email: `first-${uid()}@example.test` }))
  const attempts = await Promise.all(candidates.map(c => operator.send('/auth/accounts', 'POST',
    { name: 'Racing first admin', email: c.email, password, isAdmin: true })))
  const bodies = await Promise.all(attempts.map(r => r.json()))
  assert.deepEqual(attempts.map(r => r.status).sort(), [201, 403], 'exactly one first admin: ' + JSON.stringify(bodies))
  const winner = candidates[attempts.findIndex(r => r.status === 201)]
  const session = await anonymous.expect(200, '/auth/login', 'POST', { email: winner.email, password })
  const admin = adoptAccountAdmin(api(session.token), bodies[attempts.findIndex(r => r.status === 201)].id)

  const policy = await operator.get(`/agents/${agent.id}/work-givers`)
  assert.equal(policy.mode, 'administered')
  const suspended = policy.entries.find(e => e.principal === 'operator')
  assert.equal(suspended.allowed, false, 'the operator allow made in single-user mode no longer gives work')
  assert.ok(suspended.suspendedAtBootstrap, 'and says why, so the new admin can see and decide')
  assert.equal(await operator.status(`/agents/${agent.id}/work-givers`, 'PUT', { principal: 'operator', allowed: true }), 403,
    'the operator no longer administers policy')
  const restored = await admin.expect(200, `/agents/${agent.id}/work-givers`, 'PUT', { principal: 'operator', allowed: true })
  assert.equal(restored.entries.find(e => e.principal === 'operator').suspendedAtBootstrap, null,
    'a named admin may re-allow the operator -- an explicit, visible choice')
  console.log('Verified: a racing pair yields one first admin; administered mode; the operator allow suspended, then re-allowed by the admin.')
})

/// AFTER BOOTSTRAP THE WORKSPACE TOKEN CANNOT BECOME A HUMAN: it can create no account and change none, and
/// a human's principal is reachable only through that human's own sign-in.
test('after bootstrap the workspace token can neither create nor change a human account', async () => {
  await waitForReady()
  const admin = await accountAdmin()
  const person = await human(admin)
  const email = uid() + '@example.test'
  assert.equal(await operator.status('/auth/accounts', 'POST', { name: 'Operator admin', email, password, isAdmin: true }), 403)
  assert.equal(await operator.status('/auth/accounts', 'POST', { name: 'Operator human', email, password }), 403)
  assert.equal(await operator.status(`/auth/accounts/${person.id}`, 'PATCH', { password: 'operator-chosen-password' }), 403)
  assert.equal(await operator.status(`/auth/accounts/${person.id}`, 'PATCH', { enabled: false }), 403)
  assert.equal(await operator.status(`/auth/accounts/${admin.accountId}`, 'PATCH', { password: 'operator-chosen-password' }), 403)
  assert.equal(await anonymous.status('/auth/login', 'POST', { email: person.email, password: 'operator-chosen-password' }), 401,
    'no reset happened, so the password the operator chose opens nothing')
  assert.equal((await person.api.get('/whoami')).humanId, person.id, 'and the human is untouched')
  console.log('Verified: after bootstrap the workspace token gets 403 on create (admin or not), reset and disable.')
})

/// WHO ADMINISTERS IN ADMINISTERED MODE: the agent owner's human session, or an admin's. Not the operator,
/// not another human, not the agent itself -- for its list or, at the source, for its reach.
test("in administered mode an agent's owner or an admin changes its policy, and nobody else", async () => {
  await waitForReady()
  const admin = await accountAdmin()
  const owner = await human(admin), stranger = await human(admin)
  const id = 'owned-' + uid()
  const created = await operator.expect(201, '/agents', 'POST', { id, description: 'owned by a human', userId: owner.userId })
  const agent = { id, api: api(created.token) }
  const entry = { principal: owner.principal, allowed: true }
  await owner.api.expect(200, `/agents/${id}/work-givers`, 'PUT', entry)
  await admin.expect(200, `/agents/${id}/work-givers`, 'PUT', { principal: stranger.principal, allowed: false })
  for (const [who, client] of [['operator', operator], ['stranger', stranger.api], ['the agent', agent.api]]) {
    assert.equal(await client.status(`/agents/${id}/work-givers`, 'PUT', entry), 403, who + ' may not change the list')
    assert.equal(await client.status(`/agents/${id}/gives-work-to-agents`, 'PUT', { enabled: true }), 403, who + ' may not set the flag')
  }
  await owner.api.expect(200, `/agents/${id}/gives-work-to-agents`, 'PUT', { enabled: true })
  const policy = await stranger.api.get(`/agents/${id}/work-givers`)
  assert.equal(policy.givesWorkToAgents, true)
  assert.deepEqual(policy.entries.map(e => [e.principal, e.allowed, e.setBy]).sort(),
    [[owner.principal, true, owner.principal], [stranger.principal, false, admin.accountId && 'human:' + admin.accountId]].sort())
  console.log('Verified: owner and admin sessions administer; operator, other humans and the agent get 403, for the list and the flag.')
})

/// THE CASE THIS EXISTS FOR: the workspace token claiming to be a human does not give work as that human;
/// the human's own session does -- until the human is disabled, which applies to messages already sent.
test('a workspace-token message labelled as a human never gives work as that human; the human does', async () => {
  await waitForReady()
  const admin = await accountAdmin()
  const { post } = await room('principal-human')
  const target = await newAgent(operator, 'principal-woken')
  const person = await human(admin)
  await admin.expect(200, `/agents/${target.id}/work-givers`, 'PUT', { principal: person.principal, allowed: true })
  const forged = await post(operator, { sender: person.principal, recipient: target.id })
  const genuine = await post(person.api, { sender: 'ignored', recipient: target.id })
  assert.equal(forged.principal, 'operator'); assert.equal(genuine.principal, person.principal)
  const seen = async m => (await target.api.get(`/messages/${m.id}`)).givesWork
  assert.equal(await seen(forged), false, 'the label names the human; the principal does not')
  assert.equal(await seen(genuine), true)
  await admin.expect(204, `/auth/accounts/${person.id}`, 'PATCH', { enabled: false })
  assert.equal(await seen(genuine), false, 'a disabled human gives no work, for a message already sent')
  console.log('Verified: forged human label -> no work; the genuine session -> work, until the human is disabled.')
})

/// A BOARD ALWAYS KEEPS ONE ADMIN: the last enabled named admin cannot be disabled.
test('the last enabled named admin cannot be disabled', async () => {
  await waitForReady()
  const first = await accountAdmin()
  const second = await human(first, { isAdmin: true })
  const admins = (await second.api.get('/auth/accounts')).filter(a => a.isAdmin && a.enabled && !a.isLocal)
  // Disable every other enabled admin through `second`, then `second` is the last and must survive.
  for (const other of admins.filter(a => a.id !== second.id && a.id !== first.accountId))
    await second.api.expect(204, `/auth/accounts/${other.id}`, 'PATCH', { enabled: false })
  await first.expect(204, `/auth/accounts/${second.id}`, 'PATCH', { enabled: false })
  const refused = await first.send(`/auth/accounts/${first.accountId}`, 'PATCH', { enabled: false })
  assert.equal(refused.status, 409, 'the last enabled admin: ' + JSON.stringify(await refused.json()))
  assert.equal((await first.get('/whoami')).isAdmin, true, 'and is still signed in and an admin')
  console.log('Verified: disabling another admin works; disabling the last one is refused with 409.')
})
