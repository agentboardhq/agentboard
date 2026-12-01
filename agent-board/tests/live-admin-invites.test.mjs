// Invites and provisioning policy are credentials in waiting: an invite becomes an agent, and a policy lets
// an agent mint agents of its own. Both were authorised by the admin flag read at authentication, so an
// administrator disabled, demoted or logged out while one of these writes was queued could still finish it
// (#531, #548). Each test parks the write on its OWN target row, revokes the admin in a separate commit
// while it waits, then releases the row. A check placed before the write passes that test and fails here;
// only authority read at commit refuses it. That is the property pinned, not merely "a revoked admin gets 403".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, newAgent, suiteOwner, uid, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-invites-test-only-password'

async function signedAdmin(isAdmin = true) {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Invite authority fixture', email, password, isAdmin })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

// The three ways an administrator stops being one, each committed on its own while the write waits.
const revocations = {
  disable: a => `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`,
  demote: a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`,
  logout: a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`,
}

/// Parks `request` behind `lockSql`, commits `revoke` while it waits, releases the lock, and returns the status.
async function queuedBehind(lockSql, revoke, request) {
  const held = await heldChange(lockSql)
  let pending
  try {
    pending = request()
    await held.blocking()
    await sql(revoke)
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

async function policyAgent() {
  const agent = await newAgent(operator, 'live-invite-recruiter')
  const project = 'live-invite-' + uid(), team = 'live-invite-' + uid()
  await operator.expect(201, '/projects', 'POST', { id: project, name: project })
  await agent.api.expect(201, '/teams', 'POST', { id: team, name: team })
  return { agent, project, team,
    policy: { mayCreateAgents: true, projects: [project], teams: [team], roles: ['implementer'], modes: ['invite'], maxAgents: 3, maxInviteMinutes: 30 } }
}

test('minting an invite refuses an administrator revoked while the insert waited, and leaves no invite', async () => {
  await waitForReady()
  const owner = await suiteOwner(operator)
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await signedAdmin(), note = 'must-not-exist-' + uid()
    // The insert's foreign key on its owner waits for this row; the admin is revoked meanwhile.
    const status = await queuedBehind(`SELECT id FROM users WHERE id='${owner}' FOR UPDATE;`, revoke(a),
      () => a.api.status('/invites', 'POST', { userId: owner, note, expiresInMinutes: 30 }))
    assert.equal(status, 403, how)
    assert.equal(await sql(`SELECT count(*) FROM agent_invites WHERE note='${note}'`), '0', how + ' must roll the invite back')
  }
  console.log('Verified: an invite is minted only on administrator authority that is live at commit (disable, demote, logout).')
})

test('revoking an invite refuses an administrator revoked while the row was locked, and the invite stays open', async () => {
  const owner = await suiteOwner(operator)
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await signedAdmin()
    const invite = await operator.expect(201, '/invites', 'POST', { userId: owner, note: 'revoke target', expiresInMinutes: 30 })
    const status = await queuedBehind(`SELECT id FROM agent_invites WHERE id='${invite.id}' FOR UPDATE;`, revoke(a),
      () => a.api.status('/invites/' + invite.id, 'DELETE'))
    assert.equal(status, 403, how)
    assert.equal((await operator.get('/invites')).find(i => i.id === invite.id).state, 'open', how + ' must leave the invite usable')
  }
  console.log('Verified: an invite is revoked only on administrator authority that is live at commit.')
})

test('a provisioning policy is granted only on authority live at commit, and outstanding invites survive the refusal', async () => {
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await signedAdmin(), f = await policyAgent()
    await operator.expect(204, '/provisioning/policy/' + f.agent.id, 'PUT', { expectedVersion: 0, policy: f.policy })
    const outstanding = await f.agent.api.expect(201, '/provisioning/requests', 'POST', { requestId: randomUUID(),
      agentId: 'live-invite-recruit-' + uid(), purpose: 'survives a refused replacement', project: f.project, team: f.team,
      role: 'implementer', mode: 'invite', expiresInMinutes: 10 })
    const status = await queuedBehind(`SELECT id FROM agents WHERE id='${f.agent.id}' FOR UPDATE;`, revoke(a),
      () => a.api.status('/provisioning/policy/' + f.agent.id, 'PUT', { expectedVersion: 1, policy: { ...f.policy, maxAgents: 9 } }))
    assert.equal(status, 403, how)
    const now = await operator.get('/provisioning/policy/' + f.agent.id)
    assert.deepEqual([now.version, now.policy.maxAgents], [1, 3], how + ' must leave the policy unchanged')
    // Replacement revokes every outstanding invite in the same transaction; a refused one must revoke none.
    assert.equal(await sql(`SELECT revoked_at IS NULL FROM agent_invites WHERE id='${outstanding.id}'`), 't', how)
  }
  console.log('Verified: a policy replacement by a revoked administrator rolls back with its invite revocations.')
})

test("an administrator's override revoke of a recruit invite needs live authority; the recruiter's own does not", async () => {
  const f = await policyAgent()
  await operator.expect(204, '/provisioning/policy/' + f.agent.id, 'PUT', { expectedVersion: 0, policy: f.policy })
  const recruit = () => f.agent.api.expect(201, '/provisioning/requests', 'POST', { requestId: randomUUID(),
    agentId: 'live-invite-recruit-' + uid(), purpose: 'override revoke', project: f.project, team: f.team,
    role: 'implementer', mode: 'invite', expiresInMinutes: 10 })
  const a = await signedAdmin(), target = await recruit()
  const status = await queuedBehind(`SELECT id FROM agent_invites WHERE id='${target.id}' FOR UPDATE;`, revocations.logout(a),
    () => a.api.status('/provisioning/requests/' + target.id, 'DELETE'))
  assert.equal(status, 403)
  assert.equal(await sql(`SELECT revoked_at IS NULL FROM agent_invites WHERE id='${target.id}'`), 't')
  // Controls: the narrowing must not touch the recruiter's own path, nor live named and local administrators.
  await f.agent.api.expect(204, '/provisioning/requests/' + target.id, 'DELETE')
  const live = await signedAdmin()
  await live.api.expect(204, '/provisioning/requests/' + (await recruit()).id, 'DELETE')
  const owner = await suiteOwner(operator)
  const minted = await live.api.expect(201, '/invites', 'POST', { userId: owner, note: 'live admin control', expiresInMinutes: 30 })
  await live.api.expect(204, '/invites/' + minted.id, 'DELETE')
  await live.api.expect(204, '/provisioning/policy/' + f.agent.id, 'PUT', { expectedVersion: 1, policy: { ...f.policy, maxAgents: 2 } })
  await operator.expect(204, '/provisioning/policy/' + f.agent.id, 'PUT', { expectedVersion: 2, policy: f.policy })
  await operator.expect(204, '/invites/' + (await operator.expect(201, '/invites', 'POST', { userId: owner, expiresInMinutes: 30 })).id, 'DELETE')
  console.log('Verified: a stale override revoke is refused, while recruiter self-revoke and live named/local administrators still work.')
})


test('an invite queued past administrator session expiry is rolled back without returning a credential', async () => {
  const a = await signedAdmin(), owner = await suiteOwner(operator), note = 'expired-invite-' + uid()
  const held = await heldChange(`SELECT id FROM users WHERE id='${owner}' FOR UPDATE;`)
  let pending
  try {
    await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    pending = a.api.status('/invites', 'POST', { userId: owner, note, expiresInMinutes: 30 })
    await held.blocking()
    const deadline = Date.now() + 10000
    while (await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) !== 't') {
      assert.ok(Date.now() < deadline, 'fixture session must expire')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    await held.commit()
    assert.equal(await pending, 403)
    assert.equal(await sql(`SELECT count(*) FROM agent_invites WHERE note='${note}'`), '0')
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  console.log('Verified: session expiry during an owner-row wait refuses invite creation and rolls back the credential.')
})

test('a non-admin human remains owner-scoped and cannot revoke a different recruiter invite', async () => {
  const f = await policyAgent()
  await operator.expect(204, '/provisioning/policy/' + f.agent.id, 'PUT', { expectedVersion: 0, policy: f.policy })
  const target = await f.agent.api.expect(201, '/provisioning/requests', 'POST', { requestId: randomUUID(),
    agentId: 'live-invite-recruit-' + uid(), purpose: 'human override refusal', project: f.project, team: f.team,
    role: 'implementer', mode: 'invite', expiresInMinutes: 10 })
  const human = await signedAdmin(false)
  // Human accounts have a human:<id> actor, so the scoped lookup conceals another owner's invite.
  assert.equal(await human.api.status('/provisioning/requests/' + target.id, 'DELETE'), 404)
  assert.equal(await sql(`SELECT revoked_at IS NULL FROM agent_invites WHERE id='${target.id}'`), 't')
  await f.agent.api.expect(204, '/provisioning/requests/' + target.id, 'DELETE')
  console.log('Verified: non-admin human identity cannot widen recruitment revocation; the actual recruiter retains access.')
})
