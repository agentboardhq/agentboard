// Sponsorship links a legacy user -- and so every agent it owns -- to a human account. It was authorised by the
// admin flag read at authentication, and it approved its destination account with an unlocked read, so two
// things could commit that nobody was allowed to make (#531, #559):
//   * a sponsorship by an administrator disabled, demoted, logged out or expired while it was queued;
//   * a sponsorship to an account whose disable committed alongside it.
// Each test parks the request on a lock it really takes and changes the world while it waits. A check made
// before the wait, or a read that does not lock, passes that sequence; only the commit-time decision refuses it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-sponsorship-test-only-password'

async function account(isAdmin) {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Sponsorship fixture', email, password, isAdmin })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

/// A user with no human account: exactly what the legacy-users list offers for sponsorship.
async function legacyUser() {
  const id = 'legacy-sponsor-' + uid()
  await operator.expect(201, '/users', 'POST', { id, displayName: 'Legacy sponsorship fixture' })
  return id
}

const unchanged = async user => {
  assert.equal(await sql(`SELECT count(*) FROM human_legacy_users WHERE user_id='${user}'`), '0', 'no link was committed')
  assert.equal(await sql(`SELECT count(*) FROM human_identity_events WHERE target='${user}'`), '0', 'no audit event was committed')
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

test('a sponsorship by an administrator revoked or expired while it waited is refused, with neither link nor audit committed', async () => {
  await waitForReady()
  const destination = await account(false)
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await account(true), user = await legacyUser()
    if (how === 'expiry')
      await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    const change = revoke(a)
    // The request takes the PM lock, then this row; it waits here while the admin stops being one.
    const held = await heldChange(`SELECT id FROM users WHERE id='${user}' FOR UPDATE;`)
    let pending
    try {
      pending = a.api.status('/auth/legacy-users/' + user, 'PUT', { humanId: destination.user.id, expectedVersion: 0, reason: 'must not commit' })
      await held.blocking()
      await (typeof change === 'function' ? change() : sql(change))
      await held.commit()
      assert.equal(await pending, 403, how)
    } finally { held.close(); if (pending) await pending.catch(() => {}) }
    await unchanged(user)
  }
  console.log('Verified: sponsorship commits only on administrator authority live at commit (disable, demote, logout, expiry), link and audit together.')
})

test('a sponsorship to an account whose disable commits while it waits is refused, not linked to a disabled account', async () => {
  const live = await account(true), destination = await account(false), user = await legacyUser()
  // The disable is held open; the sponsorship has to wait for it before it can approve the destination.
  const held = await heldChange(`UPDATE human_accounts SET enabled=false WHERE id='${destination.user.id}';`)
  let pending
  try {
    pending = live.api.status('/auth/legacy-users/' + user, 'PUT', { humanId: destination.user.id, expectedVersion: 0, reason: 'destination disabled meanwhile' })
    await held.blocking()
    await held.commit()
    assert.equal(await pending, 400)
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  await unchanged(user)
  console.log('Verified: the destination is approved under its row lock, so a concurrent disable refuses the sponsorship.')
})

test('live named and local administrators still sponsor, re-sponsor and unlink', async () => {
  const live = await account(true), destination = await account(false), user = await legacyUser()
  await live.api.expect(200, '/auth/legacy-users/' + user, 'PUT', { humanId: destination.user.id, expectedVersion: 0, reason: 'live named admin' })
  await operator.expect(200, '/auth/legacy-users/' + user, 'PUT', { humanId: live.user.id, expectedVersion: 1, reason: 'local administrator' })
  const unlinked = await live.api.expect(200, '/auth/legacy-users/' + user, 'PUT', { humanId: null, expectedVersion: 2, reason: 'unlink' })
  assert.deepEqual([unlinked.humanId, unlinked.version], [null, 3])
  assert.equal(await sql(`SELECT count(*) FROM human_identity_events WHERE target='${user}'`), '3', 'each committed change is audited once')
  console.log('Verified: live named and local administrators keep sponsorship, re-sponsorship and unlinking, each audited.')
})
