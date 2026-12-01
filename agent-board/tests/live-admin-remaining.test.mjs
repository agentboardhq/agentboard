// The two administrator widenings the #531 reconciliation on main found still decided by the flag read at
// authentication: acking another agent's consumer cursor, and creating a task already assigned to somebody
// else. Each test parks a named administrator's write on a row it really waits for, takes the administration
// away meanwhile, and requires the write to be refused with nothing stored -- and checks that live named
// administrators, the local operator token and an agent on its own cursor keep what they had.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-remaining-test-only-password'

async function admin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Remaining widening fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, actor: 'human:' + user.id, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}
// Every way an administrator stops being one while a write waits. Expiry is the clock, so it is armed before
// the wait and awaited during it: a session that is merely set to expire later has not expired yet.
const losses = {
  demoted: async a => () => sql(`UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}'`),
  disabled: async a => () => sql(`UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'`),
  'logged out': async a => () => sql(`DELETE FROM human_sessions WHERE token_hash='${a.hash}'`),
  expired: async a => {
    await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    return () => until('the session expired', async () =>
      await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) === 't', 10000, 50)
  },
}
async function across(lock, during, request) {
  const held = await heldChange(lock)
  let pending
  try { pending = request(); await held.blocking(); await during(); await held.commit(); return await pending }
  finally { held.close(); if (pending) await pending.catch(() => {}) }
}

test('an administrator who loses administration while acking another agent\'s cursor moves nothing', async () => {
  await waitForReady()
  const owner = await newAgent(operator, 'cursor-owner'), outcomes = {}
  for (const [how, arm] of Object.entries(losses)) {
    const name = owner.id + ':remaining-' + uid(), a = await admin()
    await owner.api.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 10 })
    const during = await arm(a)
    // The upsert waits on the existing cursor row; force makes this the rewind an ex-admin must not get.
    const status = await across(`SELECT * FROM consumers WHERE name='${name}' FOR UPDATE;`, during,
      () => a.api.status(`/consumers/${name}/ack`, 'POST', { cursor: 3, force: true }))
    outcomes[how] = [status, (await operator.get(`/consumers/${name}`)).cursor]
  }
  assert.deepEqual(outcomes, Object.fromEntries(Object.keys(losses).map(k => [k, [403, 10]])))
  console.log('Verified: demoted, disabled, logged-out and expired administrators cannot ack or rewind another agent\'s cursor after the row wait; it stays where it was.')
})

test('live administrators, the operator token and an agent on its own cursor still ack', async () => {
  const owner = await newAgent(operator, 'cursor-live'), a = await admin(), name = owner.id + ':live-' + uid()
  assert.equal((await owner.api.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 10 })).cursor, 10)
  assert.equal((await a.api.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 20 })).cursor, 20)
  assert.equal((await operator.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 5, force: true })).cursor, 5)
  const other = await newAgent(operator, 'cursor-other')
  assert.equal(await other.api.status(`/consumers/${name}/ack`, 'POST', { cursor: 30 }), 403, 'an agent still cannot touch another agent\'s cursor')
  console.log('Verified: a live named administrator, the local operator token and the owning agent keep their cursor writes; another agent still cannot.')
})

// Inserting a task takes a key-share lock on its channel row, so holding that row parks a create after
// authentication and before its commit-time authority check.
const parkOn = channel => `SELECT name FROM channels WHERE name='${channel}' FOR UPDATE;`

test('an administrator who loses administration while pre-assigning to a name no agent holds creates nothing', async () => {
  const channel = 'remaining-' + uid(), outcomes = {}
  await operator.expect(201, '/channels', 'POST', { name: channel })
  // The #492 heir case: no agent holds the name, so the work-giver gate has no agent to lock or ask, and
  // nothing held the administrator's account while the create waited.
  for (const [how, arm] of Object.entries(losses)) {
    const a = await admin(), clientTaskId = randomUUID(), during = await arm(a)
    const status = await across(parkOn(channel), during,
      () => a.api.status('/tasks', 'POST', { channel, title: 'Pre-assigned', body: '', clientTaskId, createdBy: a.actor, assignee: 'future-' + uid() }))
    outcomes[how] = [status, await sql(`SELECT count(*) FROM tasks WHERE client_task_id='${clientTaskId}'`)]
  }
  assert.deepEqual(outcomes, Object.fromEntries(Object.keys(losses).map(k => [k, [403, '0']])))
  console.log('Verified: a demoted, disabled, logged-out or expired administrator cannot plant claimed work under a name no agent holds yet; no task is stored.')
})

test('pre-assigning to an existing agent is decided under the account lock, so a demotion lands after it', async () => {
  const channel = 'remaining-agent-' + uid()
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const target = await newAgent(operator, 'preassign-target'), a = await admin(), clientTaskId = randomUUID()
  await (await accountAdmin()).expect(200, `/agents/${target.id}/work-givers`, 'PUT', { principal: a.actor, allowed: true })
  // The work-giver gate holds the administrator's account row FOR SHARE before the create waits, so a
  // demotion queued meanwhile must wait for the create: it cannot land in between and be ignored. Started,
  // not awaited -- awaiting it would wait on the very request it is queued behind.
  const held = await heldChange(parkOn(channel))
  let pending, demotion
  try {
    pending = a.api.status('/tasks', 'POST', { channel, title: 'Pre-assigned', body: '', clientTaskId, createdBy: a.actor, assignee: target.id })
    await held.blocking()
    demotion = sql(`UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}'`)
    await held.commit()
    assert.equal(await pending, 201, 'decided while still an administrator, under the lock the demotion waited for')
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  await demotion
  assert.equal(await sql(`SELECT count(*) FROM tasks WHERE client_task_id='${clientTaskId}'`), '1')
  assert.equal(await sql(`SELECT is_admin FROM human_accounts WHERE id='${a.user.id}'`), 'f')
  console.log('Verified: a pre-assignment to an existing agent and a concurrent demotion serialize on the account lock; neither is lost or reordered.')
})

test('live administrators and the operator still pre-assign, and anyone may still assign to themselves', async () => {
  const channel = 'remaining-live-' + uid()
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const a = await admin(), self = await newAgent(operator, 'preassign-self')
  const create = (client, createdBy, assignee) => client.expect(201, '/tasks', 'POST', { channel, title: 'Live', body: '', clientTaskId: randomUUID(), createdBy, assignee })
  assert.equal((await create(a.api, a.actor, 'future-' + uid())).state, 'claimed')
  assert.equal((await create(operator, 'operator-fixture', 'future-' + uid())).state, 'claimed')
  assert.equal((await create(self.api, self.id, self.id)).assignee, self.id)
  // A demoted administrator assigning to itself has the ordinary right, so the retry keeps it.
  const demoted = await admin()
  await sql(`UPDATE human_accounts SET is_admin=false WHERE id='${demoted.user.id}'`)
  assert.equal((await create(demoted.api, demoted.actor, demoted.actor)).assignee, demoted.actor)
  console.log('Verified: live named administrators and the operator keep pre-assignment, and self-assignment survives losing administration.')
})
