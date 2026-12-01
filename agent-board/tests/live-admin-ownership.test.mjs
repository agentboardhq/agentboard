// Ownership transfers decide two things: whether this caller may move the item (its owner, or an administrator),
// and whether the new owner is a live actor. Both were settled on answers that could change before the
// transfer committed: the administrator flag read at authentication, and an unlocked read of the target
// (#531, #614). Each test parks a transfer where it really waits and changes one of those answers meanwhile:
// the caller stops being an administrator while the resource row is locked, or the target is disabled after
// its liveness read. A transfer must then be refused with nothing written -- and an owner moving their own
// item must not depend on being an administrator at all.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-ownership-test-only-password'
const route = id => '/ownership/project?id=' + encodeURIComponent(id)
const change = (ownerId, expectedVersion) => ({ ownerId, expectedVersion, reason: 'ownership race test' })

async function account(isAdmin) {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Ownership fixture', email, password, isAdmin })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, actor: 'human:' + user.id, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

const revocations = {
  disable: a => `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`,
  demote: a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`,
  logout: a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`,
  expiry: a => async () => {
    await until('the session expired', async () =>
      await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) === 't', 10000, 50)
  },
}

/// The request is parked once some API backend touching these tables is lock-waiting.
const parked = () => until('the transfer is waiting on a lock', async () => Number(await sql(`
  SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND application_name NOT LIKE 'held-change-%'
    AND application_name <> 'psql' AND query ~ '(projects|board_actors|agents|human_accounts|item_ownership_events)'`)) > 0, 10000, 25)

async function across(heldSql, during, request) {
  const held = await heldChange(heldSql)
  let pending
  try {
    pending = request()
    await parked()
    await during()
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

async function project() {
  const id = 'own-race-' + uid()
  await operator.expect(201, '/projects', 'POST', { id, name: id })
  return id
}
const ownerOf = async id => await sql(`SELECT coalesce(owner_id,'') || ':' || ownership_version FROM projects WHERE id='${id}'`)

test('an administrator revoked while a transfer waits on the item cannot move an item it does not own', async () => {
  await waitForReady()
  const target = await newAgent(operator, 'own-target')
  for (const [how, revocation] of Object.entries(revocations)) {
    const a = await account(true), id = await project()
    if (how === 'expiry') await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    const change_ = revocation(a), before = await ownerOf(id)
    const status = await across(`SELECT id FROM projects WHERE id='${id}' FOR UPDATE;`,
      () => typeof change_ === 'function' ? change_() : sql(change_),
      () => a.api.status(route(id), 'PUT', change(target.id, 0)))
    assert.equal(status, 403, how)
    assert.equal(await ownerOf(id), before, how + ' must not move the item or its version')
    assert.equal(await sql(`SELECT count(*) FROM item_ownership_events e JOIN projects p ON p.ownership_key=e.resource_key WHERE p.id='${id}'`), '0')
  }
  console.log('Verified: an administrator transfer commits only on authority live at commit (disable, demote, logout, expiry).')
})

test('a target disabled after its liveness was read does not become the owner', async () => {
  const id = await project(), target = await newAgent(operator, 'own-target')
  // The transfer reads the target as live, then waits on the target's actor row through the owner foreign
  // key; the held transaction disables the agent before it lets go.
  const status = await across(`SELECT id FROM board_actors WHERE id='${target.id}' FOR UPDATE; UPDATE agents SET disabled_at=now() WHERE id='${target.id}';`,
    async () => {}, () => operator.status(route(id), 'PUT', change(target.id, 0)))
  assert.equal(status, 400)
  assert.equal(await ownerOf(id), ':0')
  console.log('Verified: the target is held live until the transfer commits, so a concurrent disable refuses it.')
})

test('owners move their own items without admin rights, and live administrators keep transfers', async () => {
  const owner = await account(false), live = await account(true), id = await project()
  const other = await newAgent(operator, 'own-next')
  await live.api.expect(200, route(id), 'PUT', change(owner.actor, 0))
  // The owner is no administrator at all: its own transfer must not depend on one.
  await owner.api.expect(200, route(id), 'PUT', change(other.id, 1))
  await operator.expect(200, route(id), 'PUT', change(live.actor, 2))
  await owner.api.expect(403, route(id), 'PUT', change(owner.actor, 3))
  assert.equal(await ownerOf(id), live.actor + ':3')
  console.log('Verified: owner self-transfer, live named and local administrator transfers, and non-owner refusal are unchanged.')
})


test('a disabled human target cannot become owner after the transfer waits', async () => {
  const id = await project(), target = await account(false)
  const status = await across(`SELECT id FROM board_actors WHERE id='${target.actor}' FOR UPDATE; UPDATE human_accounts SET enabled=false WHERE id='${target.user.id}';`,
    async () => {}, () => operator.status(route(id), 'PUT', change(target.actor, 0)))
  assert.equal(status, 400)
  assert.equal(await ownerOf(id), ':0')
  assert.equal(await sql(`SELECT count(*) FROM item_ownership_events e JOIN projects p ON p.ownership_key=e.resource_key WHERE p.id='${id}'`), '0')
  console.log('Verified: disabled human destinations are rejected without ownership or audit changes.')
})
