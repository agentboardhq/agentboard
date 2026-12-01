// A manual digest run writes wiki pages and files summary tasks, each through its own store in its own
// transaction, while the run's own transaction only holds the run lock and advances the watermark. Checking
// authority once, at the start or in that outer transaction, cannot stop an effect that already committed
// elsewhere (#531, #562). So each test parks the run inside ONE of those independently committing writes --
// the page save, the summary-task create, the watermark update -- revokes the administrator while it waits,
// and pins what the run promises: the parked write does not commit, nothing after it happens, the watermark
// does not move, and anything committed earlier was authorized when it committed (documented partial
// completion). The last tests pin that a schedule deleted mid-run no longer turns a finished run into a 500,
// and that live administrators keep manual runs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-digest-runs-test-only-password'

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Digest run authority fixture', email, password, isAdmin: true })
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

/// The digest timer can also queue on these rows and locks, so "something waited" is not enough: wait until
/// a backend running the run's own statement is the one lock-waiting.
const waiting = statement => until(`${statement} is waiting on a lock`, async () => Number(await sql(
  `SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '${statement.replaceAll("'", "''")}%'`)) > 0, 10000, 25)

/// Parks `request` behind `lockSql` until `statement` waits, runs `during`, releases, and returns the response.
async function parked(lockSql, statement, during, request) {
  const held = await heldChange(lockSql)
  let pending
  try {
    pending = request()
    await waiting(statement)
    await during()
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

/// A channel with one message and a DISABLED schedule over it, so the background timer never takes the run.
/// The schedule is disabled before the message exists: even a timer run that won the race finds nothing new.
async function digest({ requestSummary = false } = {}) {
  const channel = 'live-run-' + uid()
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const schedule = await operator.expect(201, '/digests', 'POST', { channel, pathTemplate: 'digests/' + channel + '/{date}', requestSummary })
  await operator.expect(200, '/digests/' + schedule.id, 'PATCH', { enabled: false })
  const say = async () => operator.expect(201, '/messages', 'POST', { channel, sender: 'digest-fixture', body: 'digest ' + uid(),
    clientMessageId: randomUUID(), kind: 'message', format: 'text' })
  const message = await say()
  const path = 'digests/' + channel + '/' + message.createdAt.slice(0, 10)
  const state = async () => ({
    watermark: await sql(`SELECT watermark FROM digest_schedules WHERE id=${schedule.id}`),
    version: await sql(`SELECT coalesce((SELECT version FROM wiki_pages WHERE path='${path}'), 0)`),
    summaries: await sql(`SELECT count(*) FROM tasks WHERE created_by='digest' AND title LIKE 'Summarise ${channel} for %'`),
  })
  return { channel, schedule, path, say, state }
}

test('a manual run whose administrator is revoked while a page save waits writes no page and moves no watermark', async () => {
  await waitForReady()
  for (const how of Object.keys(revocations)) {
    const d = await digest()
    await operator.expect(200, '/digests/' + d.schedule.id + '/run', 'POST')   // the page exists, at version 1
    await d.say()
    const before = await d.state()
    const { a, revoke } = await revocable(how)
    const response = await parked(`SELECT path FROM wiki_pages WHERE path='${d.path}' FOR UPDATE;`, 'UPDATE wiki_pages SET', revoke,
      () => a.api.send('/digests/' + d.schedule.id + '/run', 'POST'))
    assert.equal(response.status, 403, how)
    assert.match((await response.json()).title, /watermark was not advanced/, how)
    assert.deepEqual(await d.state(), before, how + ': page version, revisions and watermark are untouched')
  }
  console.log('Verified: a page save made by a revoked or expired administrator does not commit, and the run stops there.')
})

test('a summary task is filed only on authority live at its commit; the page before it stands, the watermark does not move', async () => {
  for (const how of ['demote', 'expiry']) {
    const d = await digest({ requestSummary: true })
    const { a, revoke } = await revocable(how)
    // Task creation serialises on 826403; holding it parks the run inside the summary create, after the
    // page save has already committed.
    const response = await parked('SELECT pg_advisory_xact_lock(826403);', 'SELECT pg_advisory_xact_lock(826403)', revoke,
      () => a.api.send('/digests/' + d.schedule.id + '/run', 'POST'))
    assert.equal(response.status, 403, how)
    assert.deepEqual(await d.state(), { watermark: '0', version: '1', summaries: '0' },
      how + ': the page committed while authorized stays; the refused task and the watermark do not')
  }
  console.log('Verified: partial completion is bounded by authority: no summary task and no watermark move after a revocation.')
})

test('a manual run revoked while the watermark update waits keeps its authorized pages and does not advance', async () => {
  const d = await digest(), { a, revoke } = await revocable('logout')
  const response = await parked(`SELECT id FROM digest_schedules WHERE id=${d.schedule.id} FOR UPDATE;`, 'UPDATE digest_schedules', revoke,
    () => a.api.send('/digests/' + d.schedule.id + '/run', 'POST'))
  assert.equal(response.status, 403)
  assert.deepEqual(await d.state(), { watermark: '0', version: '1', summaries: '0' })
  // The next authorized run regenerates the day in full and only then advances.
  const rerun = await operator.expect(200, '/digests/' + d.schedule.id + '/run', 'POST')
  assert.ok(Number(rerun.watermark) > 0)
  console.log('Verified: the outer transaction refuses to advance the watermark; an authorized rerun completes the day.')
})

test('a schedule deleted while a run waits to finish reports the deletion instead of failing after its pages committed', async () => {
  const d = await digest()
  const response = await parked(`DELETE FROM digest_schedules WHERE id=${d.schedule.id};`, 'UPDATE digest_schedules', async () => {},
    () => operator.send('/digests/' + d.schedule.id + '/run', 'POST'))
  assert.equal(response.status, 200)
  const result = await response.json()
  assert.equal(result.nextRunAt, null)
  assert.match(result.message, /deleted during this run/)
  assert.equal((await d.state()).version, '1', 'the page written while the schedule existed stands')
  console.log('Verified: deletion during a run is reported with the committed pages, not turned into a 500.')
})

test('live named and local administrators keep manual runs, summaries and idle runs', async () => {
  const live = await signedAdmin()
  for (const client of [live.api, operator]) {
    const d = await digest({ requestSummary: true })
    const ran = await client.expect(200, '/digests/' + d.schedule.id + '/run', 'POST')
    assert.equal(ran.ran, true)
    assert.deepEqual(await d.state(), { watermark: String(ran.watermark), version: '1', summaries: '1' })
    const idle = await client.expect(200, '/digests/' + d.schedule.id + '/run', 'POST')
    assert.equal(idle.ran, false)
  }
  console.log('Verified: live named and local administrators still run digests, file summaries and get idle results.')
})
