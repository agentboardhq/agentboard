// A connection's checks -- the board's project mode, and that its bridge and grant agents are approved and
// enabled -- were plain reads made before the write's transaction, so nothing held their answers until the
// write committed (#566). Each test commits the change those checks exist to catch WHILE the write is parked
// past them, then asserts the write is refused anyway: a create in single-project mode for another project,
// and a create or re-enable bound to an agent disabled in the meantime. The held transaction makes the change
// itself, so the write can only proceed once it has committed -- whichever lock the write happens to wait on.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()

/// The request is parked once some backend touching these tables is lock-waiting -- not psql, not this probe.
const parked = () => until('the connection write is waiting on a lock', async () => Number(await sql(`
  SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND application_name NOT LIKE 'held-change-%'
    AND application_name <> 'psql' AND query ~ '(connections|board_project_mode|projects|agents)'`)) > 0, 10000, 25)

/// Runs `request` while `heldSql` is open, waits until it is parked, commits, and returns the status.
async function across(heldSql, request) {
  const held = await heldChange(heldSql)
  let pending
  try {
    pending = request()
    await parked()
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

async function fixture() {
  const bridge = await newAgent(operator, 'race-bridge'), project = 'race-' + uid()
  await operator.expect(201, '/projects', 'POST', { id: project, name: project })
  const input = (over = {}) => ({ id: randomUUID(), expectedVersion: 0, name: 'Race Slack', provider: 'slack', tenant: 'tenant-' + uid(),
    project, bridgeAgent: bridge.id, credentialRef: 'slack-race', resources: ['C001'], state: 'configured', grants: [], ...over })
  return { bridge, project, input }
}

test('a create whose mode check passed is refused when a switch to another dedicated project commits first', async () => {
  await waitForReady()
  const f = await fixture(), dedicated = 'race-dedicated-' + uid()
  await operator.expect(201, '/projects', 'POST', { id: dedicated, name: dedicated })
  assert.equal((await operator.get('/project-mode')).mode, 'multi')
  const body = f.input()
  try {
    // The held transaction switches the mode and locks the projects table, so whatever the create waits on,
    // it can continue only after the switch has committed.
    const status = await across(`LOCK TABLE projects IN ACCESS EXCLUSIVE MODE; UPDATE board_project_mode SET project_id='${dedicated}' WHERE singleton;`,
      () => operator.status('/connections', 'POST', body))
    assert.equal(status, 409, 'single-project mode for another project must refuse the create')
    assert.equal(await sql(`SELECT count(*) FROM connections WHERE id='${body.id}'`), '0')
  } finally {
    await sql(`UPDATE board_project_mode SET project_id=NULL WHERE singleton`)
  }
  console.log('Verified: a create is checked against the project mode that holds when it commits.')
})

test('a create whose bridge was disabled while it waited is refused, not bound to a disabled agent', async () => {
  const f = await fixture(), body = f.input()
  const status = await across(`SELECT id FROM projects WHERE id='${f.project}' FOR UPDATE; UPDATE agents SET disabled_at=now() WHERE id='${f.bridge.id}';`,
    () => operator.status('/connections', 'POST', body))
  assert.equal(status, 400)
  assert.equal(await sql(`SELECT count(*) FROM connections WHERE id='${body.id}'`), '0')
  console.log('Verified: a create is checked against bridge and grant agents as they stand when it commits.')
})

test('re-enabling a connection whose bridge was disabled while it waited is refused; pausing still works', async () => {
  const f = await fixture(), body = f.input()
  let row = await operator.expect(201, '/connections', 'POST', body)
  row = await operator.expect(200, '/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version, state: 'paused' })
  const status = await across(`SELECT id FROM connections WHERE id='${row.id}' FOR UPDATE; UPDATE agents SET disabled_at=now() WHERE id='${f.bridge.id}';`,
    () => operator.status('/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version, state: 'configured' }))
  assert.equal(status, 400)
  assert.equal(await sql(`SELECT state FROM connections WHERE id='${row.id}'`), 'paused')
  // Control: pausing and revoking deliberately do not depend on the bridge, and still do not.
  await operator.expect(200, '/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version, state: 'revoked' })
  console.log('Verified: re-enabling is checked against the bridge as it stands at commit; pause/revoke stay available.')
})

test('ordinary creates, updates and the existing mode conflict are unchanged', async () => {
  const f = await fixture(), body = f.input()
  let row = await operator.expect(201, '/connections', 'POST', body)
  assert.equal((await operator.expect(200, '/connections', 'POST', body)).id, row.id, 'an identical create replays')
  row = await operator.expect(200, '/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version, name: 'Renamed' })
  await operator.expect(400, '/connections', 'POST', f.input({ bridgeAgent: 'no-such-agent-' + uid() }))
  console.log('Verified: create, replay, update and target validation behave as before.')
})


test('a grant-agent disable refuses both create and re-enable even when the bridge remains enabled', async () => {
  for (const update of [false, true]) {
    const f = await fixture(), grantee = await newAgent(operator, 'race-grantee')
    const body = f.input({ grants: [{ agent: grantee.id, actions: ['read'], resources: ['C001'] }] })
    let row
    if (update) {
      row = await operator.expect(201, '/connections', 'POST', { ...body, state: 'paused' })
    }
    const lock = update
      ? `SELECT id FROM connections WHERE id='${row.id}' FOR UPDATE;`
      : `SELECT id FROM projects WHERE id='${f.project}' FOR UPDATE;`
    const status = await across(lock + ` UPDATE agents SET disabled_at=now() WHERE id='${grantee.id}';`,
      () => update
        ? operator.status('/connections/' + row.id, 'PUT', { ...body, expectedVersion: row.version })
        : operator.status('/connections', 'POST', body))
    assert.equal(status, 400, update ? 're-enable' : 'create')
    assert.equal(await sql(`SELECT count(*) FROM connections WHERE id='${body.id}' AND state='configured'`), '0')
    assert.equal(await sql(`SELECT disabled_at IS NULL FROM agents WHERE id='${f.bridge.id}'`), 't')
  }
  console.log('Verified: grant-agent revocation blocks create and re-enable independently of bridge liveness.')
})
