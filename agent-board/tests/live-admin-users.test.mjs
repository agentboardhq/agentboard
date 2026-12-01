// Users are the owners every agent and invite must name. Creating and deleting them autocommitted on the admin
// flag read at authentication, so an administrator disabled, demoted, logged out or expired while one of these
// writes was queued could still finish it -- and a delete takes the user's unredeemed invites with it by
// cascade (#531, #560). Each test parks the write on a lock it really takes: a concurrent insert of the same id
// for a create, the user's row for a delete. The admin stops being one while it waits; only a decision made at
// commit refuses it, and a refused delete must bring back the cascaded invites with the user.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-users-test-only-password'

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'User authority fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

const revocations = {
  disable: a => `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`,
  demote: a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`,
  logout: a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`,
  expiry: a => async () => {
    // Nothing changes but the clock: pins that the decision is made by the database clock at commit.
    await until('the session expired', async () =>
      await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) === 't', 10000, 50)
  },
}
async function revocable(how) {
  const a = await signedAdmin()
  if (how === 'expiry') await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
  const change = revocations[how](a)
  return { a, revoke: () => typeof change === 'function' ? change() : sql(change) }
}

test('creating a user refuses an administrator revoked while the insert waited on the same id, and stores nothing', async () => {
  await waitForReady()
  for (const how of Object.keys(revocations)) {
    const { a, revoke } = await revocable(how), id = 'live-user-' + uid()
    // An uncommitted insert of the same id: the create waits on it, then proceeds once it rolls back.
    const held = await heldChange(`INSERT INTO users(id, display_name) VALUES ('${id}', 'held, never committed');`)
    let pending
    try {
      pending = a.api.status('/users', 'POST', { id, displayName: 'must not exist' })
      await held.blocking()
      await revoke()
    } finally { held.close() }
    try { assert.equal(await pending, 403, how) } finally { await pending?.catch(() => {}) }
    assert.equal(await sql(`SELECT count(*) FROM users WHERE id='${id}'`), '0', how + ' must roll the user back')
  }
  console.log('Verified: a user is created only on administrator authority live at commit (disable, demote, logout, expiry).')
})

test('deleting a user refuses an administrator revoked while the row was locked, and keeps the user and its cascaded invites', async () => {
  for (const how of Object.keys(revocations)) {
    const { a, revoke } = await revocable(how), id = 'live-user-' + uid()
    await operator.expect(201, '/users', 'POST', { id, displayName: 'Delete target' })
    const invite = await operator.expect(201, '/invites', 'POST', { userId: id, note: 'cascade witness', expiresInMinutes: 30 })
    const held = await heldChange(`SELECT id FROM users WHERE id='${id}' FOR UPDATE;`)
    let pending
    try {
      pending = a.api.status('/users/' + id, 'DELETE')
      await held.blocking()
      await revoke()
      await held.commit()
      assert.equal(await pending, 403, how)
    } finally { held.close(); if (pending) await pending.catch(() => {}) }
    assert.equal(await sql(`SELECT count(*) FROM users WHERE id='${id}'`), '1', how + ' must keep the user')
    assert.equal(await sql(`SELECT count(*) FROM agent_invites WHERE id='${invite.id}'`), '1', how + ' must roll the invite cascade back too')
  }
  console.log('Verified: a user is deleted only on authority live at commit; a refusal restores the user and its cascaded invites.')
})

test('live named and local administrators still create and delete users, with the invite cascade and conflict answers intact', async () => {
  const live = await signedAdmin()
  for (const client of [live.api, operator]) {
    const id = 'live-user-' + uid()
    await client.expect(201, '/users', 'POST', { id, displayName: 'Control' })
    await client.expect(409, '/users', 'POST', { id, displayName: 'Duplicate' })
    const invite = await operator.expect(201, '/invites', 'POST', { userId: id, note: 'cascades on delete', expiresInMinutes: 30 })
    await client.expect(204, '/users/' + id, 'DELETE')
    assert.equal(await sql(`SELECT count(*) FROM agent_invites WHERE id='${invite.id}'`), '0', 'a committed delete still cascades')
    await client.expect(404, '/users/' + id, 'DELETE')
  }
  console.log('Verified: live named and local administrators keep user create, duplicate 409, delete with cascade and 404.')
})
