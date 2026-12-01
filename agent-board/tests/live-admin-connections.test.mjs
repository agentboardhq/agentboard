// Connections route an outside account to a bridge agent, and the project mode decides what the whole board
// shows. Both were authorised by the admin flag read at authentication, so an administrator disabled,
// demoted or logged out while one of these writes was queued could still finish it (#531, #555). Each test
// parks the write on its OWN lock -- the project row an insert's foreign key checks, the connection row an
// update rewrites, the mode row a switch locks -- revokes the admin in a separate commit while it waits, then
// releases. A check made before the write passes that sequence; only authority read at commit refuses it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-connections-test-only-password'

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Connection authority fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

const revocations = {
  disable: a => `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`,
  demote: a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`,
  logout: a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`,
}

/// Parks `request` behind `lockSql`, revokes while it waits (SQL committed on its own, or an async step),
/// releases the lock, and returns the status.
async function queuedBehind(lockSql, revoke, request) {
  const held = await heldChange(lockSql)
  let pending
  try {
    pending = request()
    await held.blocking()
    await (typeof revoke === 'function' ? revoke() : sql(revoke))
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

async function fixture() {
  const bridge = await newAgent(operator, 'live-conn-bridge'), project = 'live-conn-' + uid()
  await operator.expect(201, '/projects', 'POST', { id: project, name: project })
  const input = () => ({ id: randomUUID(), expectedVersion: 0, name: 'Live authority Slack', provider: 'slack', tenant: 'tenant-' + uid(),
    project, bridgeAgent: bridge.id, credentialRef: 'slack-live-test', resources: ['C001'], state: 'configured', grants: [] })
  return { bridge, project, input }
}

test('creating a connection refuses an administrator revoked while the insert waited, and stores nothing', async () => {
  await waitForReady()
  const f = await fixture()
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await signedAdmin(), body = f.input()
    // The insert's foreign key on its project waits for this row; the admin is revoked meanwhile.
    const status = await queuedBehind(`SELECT id FROM projects WHERE id='${f.project}' FOR UPDATE;`, revoke(a),
      () => a.api.status('/connections', 'POST', body))
    assert.equal(status, 403, how)
    assert.equal(await sql(`SELECT count(*) FROM connections WHERE id='${body.id}'`), '0', how + ' must roll the connection back')
  }
  console.log('Verified: a connection is created only on administrator authority that is live at commit (disable, demote, logout).')
})

test('updating a connection refuses an administrator revoked while the row was locked, and leaves it unchanged', async () => {
  const f = await fixture(), body = f.input()
  const row = await operator.expect(201, '/connections', 'POST', body)
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await signedAdmin()
    const status = await queuedBehind(`SELECT id FROM connections WHERE id='${row.id}' FOR UPDATE;`, revoke(a),
      () => a.api.status('/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version, name: 'must-not-apply', state: 'paused' }))
    assert.equal(status, 403, how)
    const now = await operator.get('/connections/' + row.id)
    assert.deepEqual([now.version, now.name, now.state], [row.version, row.name, row.state], how + ' must leave the connection as it was')
  }
  console.log('Verified: a connection is changed only on administrator authority that is live at commit.')
})

test('a project-mode switch refuses an administrator revoked while it waited for the mode lock, and keeps the mode and version', async () => {
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await signedAdmin()
    // Multi to multi: a real, reviewed change of the singleton (its version moves) that leaves every other
    // test on this shared board in the mode it expects, whether this case passes or fails.
    const preview = await operator.get('/project-mode/preview')
    assert.equal(preview.current.mode, 'multi')
    const status = await queuedBehind('SELECT singleton FROM board_project_mode WHERE singleton FOR UPDATE;', revoke(a),
      () => a.api.status('/project-mode', 'PUT', { project: null, expectedVersion: preview.current.version, confirmation: preview.confirmation }))
    assert.equal(status, 403, how)
    const now = await operator.get('/project-mode')
    assert.deepEqual([now.mode, now.version], ['multi', preview.current.version], how + ' must roll the switch back')
  }
  console.log('Verified: the project mode changes only on administrator authority that is live at commit.')
})

// Disable and logout change a row the check reads, so they pin row state, not time. Expiry changes nothing:
// the session row is identical before and after the wait, and only the database clock moves past it. This
// pins that the decision uses the clock at commit, not the transaction's start or the request's.
test('a session that expires while a connection or mode write waits is refused, though no row changed', async () => {
  const f = await fixture(), body = f.input()
  const row = await operator.expect(201, '/connections', 'POST', body)
  const expiring = async () => {
    const a = await signedAdmin()
    await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    return { a, expired: () => until('the session expired', async () =>
      await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) === 't', 10000, 50) }
  }
  let { a, expired } = await expiring()
  assert.equal(await queuedBehind(`SELECT id FROM connections WHERE id='${row.id}' FOR UPDATE;`, expired,
    () => a.api.status('/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version, name: 'must-not-apply' })), 403)
  assert.equal((await operator.get('/connections/' + row.id)).version, row.version)
  ;({ a, expired } = await expiring())
  const preview = await operator.get('/project-mode/preview')
  assert.equal(await queuedBehind('SELECT singleton FROM board_project_mode WHERE singleton FOR UPDATE;', expired,
    () => a.api.status('/project-mode', 'PUT', { project: null, expectedVersion: preview.current.version, confirmation: preview.confirmation })), 403)
  assert.equal((await operator.get('/project-mode')).version, preview.current.version)
  console.log('Verified: expiry during an unchanged-row wait refuses connection edits and mode switches by the commit-time clock.')
})

// A replay writes nothing, but it returns the stored configuration -- credential alias and routing included --
// and so must not be the one path a stale administrator still gets an answer from. Here the revocation itself
// is held open: the replay reaches the authority check, waits on the caller's own account row, and is refused
// once the demotion commits.
test('an identical create replayed by an administrator demoted mid-request is refused, not answered', async () => {
  const f = await fixture(), body = f.input()
  await operator.expect(201, '/connections', 'POST', body)
  const a = await signedAdmin()
  const held = await heldChange(`UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`)
  let pending
  try {
    pending = a.api.send('/connections', 'POST', body)
    await held.blocking()
    await held.commit()
    const response = await pending
    assert.equal(response.status, 403)
    assert.equal((await response.json()).credentialRef, undefined, 'a refused replay returns no configuration')
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  console.log('Verified: an idempotent create replay is refused, without its stored settings, once the caller is no longer an admin.')
})

test('live named and local administrators keep every connection and mode write, including replay and pausing a disabled bridge', async () => {
  const f = await fixture(), live = await signedAdmin(), body = f.input()
  let row = await live.api.expect(201, '/connections', 'POST', body)
  assert.equal((await live.api.expect(200, '/connections', 'POST', body)).id, row.id, 'an identical create replays')
  row = await live.api.expect(200, '/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version, name: 'Renamed by a live admin' })
  // Pausing must survive the bridge token being disabled; the authority check must not have broken that.
  await operator.expect(204, '/agents/' + f.bridge.id, 'DELETE')
  row = await live.api.expect(200, '/connections/' + row.id, 'PUT', { ...body, name: row.name, expectedVersion: row.version, state: 'paused' })
  assert.equal(row.state, 'paused')
  row = await operator.expect(200, '/connections/' + row.id, 'PUT', { ...body, name: row.name, expectedVersion: row.version, state: 'revoked' })
  assert.equal(row.state, 'revoked')
  for (const client of [live.api, operator]) {
    const preview = await operator.get('/project-mode/preview')
    const changed = await client.expect(200, '/project-mode', 'PUT', { project: null, expectedVersion: preview.current.version, confirmation: preview.confirmation })
    assert.deepEqual([changed.mode, changed.version], ['multi', preview.current.version + 1])
  }
  console.log('Verified: live named and local administrators still create, replay, edit, pause and switch mode.')
})
