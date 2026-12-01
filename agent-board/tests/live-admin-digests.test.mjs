// A digest schedule decides what the board publishes to its own wiki on a timer, so creating, changing and
// deleting one is administration. All three autocommitted on the admin flag read at authentication, so an
// administrator disabled, demoted, logged out or expired while one was queued could still finish it (#531,
// #561). Each test parks the write on a lock it really takes -- the channel row a create's foreign key
// checks, the schedule row an update or delete rewrites -- and the admin stops being one while it waits.
// Only a decision made at commit refuses it. Manual runs (POST /run) are #562 and deliberately not here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-digests-test-only-password'

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Digest authority fixture', email, password, isAdmin: true })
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

/// The background digest timer may also queue on a schedule row, so "something waited" is not enough: wait
/// until the request's own statement is the one lock-waiting.
const waiting = statement => until(`${statement} is waiting on a lock`, async () => Number(await sql(
  `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '${statement}%'`)) > 0, 10000, 25)

/// Parks `request` behind `lockSql` until `statement` waits, revokes, releases, and returns the status.
async function queuedBehind(lockSql, statement, revoke, request) {
  const held = await heldChange(lockSql)
  let pending
  try {
    pending = request()
    await waiting(statement)
    await revoke()
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

async function channel() {
  const name = 'live-digest-' + uid()
  await operator.expect(201, '/channels', 'POST', { name })
  return name
}
async function schedule() {
  const name = await channel()
  return operator.expect(201, '/digests', 'POST', { channel: name, pathTemplate: 'digests/' + name + '/{date}', requestSummary: false })
}

test('creating a digest schedule refuses an administrator revoked while the insert waited, and stores nothing', async () => {
  await waitForReady()
  for (const how of Object.keys(revocations)) {
    const { a, revoke } = await revocable(how), name = await channel()
    const status = await queuedBehind(`SELECT name FROM channels WHERE name='${name}' FOR UPDATE;`, 'INSERT INTO digest_schedules', revoke,
      () => a.api.status('/digests', 'POST', { channel: name, pathTemplate: 'digests/' + name + '/{date}', requestSummary: false }))
    assert.equal(status, 403, how)
    assert.equal(await sql(`SELECT count(*) FROM digest_schedules WHERE channel='${name}'`), '0', how + ' must roll the schedule back')
  }
  console.log('Verified: a digest schedule is created only on administrator authority live at commit (disable, demote, logout, expiry).')
})

test('changing or deleting a digest schedule refuses an administrator revoked while the row was locked, and leaves it as it was', async () => {
  for (const how of Object.keys(revocations)) {
    for (const [verb, statement, request] of [
      ['PATCH', 'UPDATE digest_schedules', (a, s) => a.api.status('/digests/' + s.id, 'PATCH', { everyHours: 1, enabled: false })],
      ['DELETE', 'DELETE FROM digest_schedules', (a, s) => a.api.status('/digests/' + s.id, 'DELETE')],
    ]) {
      const { a, revoke } = await revocable(how), s = await schedule()
      const before = await sql(`SELECT every_hours || ':' || enabled FROM digest_schedules WHERE id=${s.id}`)
      const status = await queuedBehind(`SELECT id FROM digest_schedules WHERE id=${s.id} FOR UPDATE;`, statement, revoke, () => request(a, s))
      assert.equal(status, 403, how + ' ' + verb)
      assert.equal(await sql(`SELECT every_hours || ':' || enabled FROM digest_schedules WHERE id=${s.id}`), before, how + ' ' + verb + ' must leave the schedule unchanged')
    }
  }
  console.log('Verified: digest schedules change or disappear only on administrator authority live at commit.')
})

test('live named and local administrators keep schedule create, conflict, change and delete', async () => {
  const live = await signedAdmin()
  for (const client of [live.api, operator]) {
    const name = await channel(), body = { channel: name, pathTemplate: 'digests/' + name + '/{date}', requestSummary: false }
    const s = await client.expect(201, '/digests', 'POST', body)
    await client.expect(409, '/digests', 'POST', body)
    await client.expect(400, '/digests', 'POST', { ...body, channel: 'no-such-channel-' + uid(), pathTemplate: 'digests/x/{date}' })
    const changed = await client.expect(200, '/digests/' + s.id, 'PATCH', { everyHours: 6, enabled: false })
    assert.deepEqual([changed.everyHours, changed.enabled], [6, false])
    await client.expect(204, '/digests/' + s.id, 'DELETE')
    await client.expect(404, '/digests/' + s.id, 'DELETE')
  }
  console.log('Verified: live named and local administrators keep digest create, 409, 400, change, delete and 404.')
})
