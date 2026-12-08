// An administrator may withdraw anyone's attachment; everyone else only their own. The override rested on the
// administrator flag read at authentication, and the withdrawal was one autocommitted UPDATE, so a named
// administrator disabled, demoted, logged out or expired while that UPDATE waited on the attachment's row still
// withdrew another actor's file (#531, #632). Each test parks the withdrawal on the attachment row it really
// locks, takes the authority away meanwhile, and requires the attachment to be left exactly as it was -- while a
// demoted administrator keeps the owner's right to withdraw its own upload.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, base, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-attachments-test-only-password'

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Attachment authority fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, actor: 'human:' + user.id, token: session.token,
    hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

async function upload(token) {
  const form = new FormData()
  form.append('file', new Blob(['withdrawal fixture ' + uid()]), 'fixture.txt')
  const response = await fetch(base + '/api/v1/attachments', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form })
  assert.equal(response.status, 201, await response.clone().text())
  return response.json()
}
const withdrawn = async id => sql(`SELECT coalesce(deleted_by, '') || ':' || (deleted_at IS NOT NULL) FROM attachments WHERE id='${id}'`)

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

/// Parks a withdrawal behind a lock on the attachment row, revokes meanwhile, releases, and returns the status.
async function behind(id, revoke, request) {
  const held = await heldChange(`SELECT id FROM attachments WHERE id='${id}' FOR UPDATE;`)
  let pending
  try {
    pending = request()
    await held.blocking()
    await (typeof revoke === 'function' ? revoke() : sql(revoke))
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

test("an administrator revoked while a withdrawal waits cannot withdraw another actor's attachment", async () => {
  await waitForReady()
  const owner = await newAgent(operator, 'attach-owner'), outcomes = {}
  for (const how of Object.keys(revocations)) {
    const a = await signedAdmin(), file = await upload(owner.token)
    if (how === 'expiry') await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    const change = revocations[how](a), before = await withdrawn(file.id)
    const status = await behind(file.id, change, () => a.api.status('/attachments/' + file.id, 'DELETE'))
    outcomes[how] = [status, (await withdrawn(file.id)) === before]
  }
  // A dead session is refused outright; a live but demoted one falls back to the owner rule, and owns nothing here.
  assert.deepEqual(outcomes, { disable: [403, true], demote: [404, true], logout: [403, true], expiry: [403, true] })
  console.log("Verified: disable, logout and expiry refuse and demotion falls back to the owner rule; another actor's attachment is untouched.")
})

test('a demoted administrator still withdraws its own upload, by the owner rule', async () => {
  const a = await signedAdmin(), file = await upload(a.token)
  const status = await behind(file.id, revocations.demote(a), () => a.api.status('/attachments/' + file.id, 'DELETE'))
  assert.equal(status, 204)
  assert.equal(await withdrawn(file.id), a.actor + ':true')
  console.log('Verified: a demoted administrator keeps the owner right to withdraw its own upload.')
})

test('live named and local administrators keep the override, owners keep theirs, and withdrawal stays idempotent', async () => {
  const owner = await newAgent(operator, 'attach-owner'), live = await signedAdmin()
  let file = await upload(owner.token)
  await live.api.expect(204, '/attachments/' + file.id, 'DELETE')
  assert.equal(await withdrawn(file.id), live.actor + ':true', 'the named administrator is recorded as the withdrawer')
  await live.api.expect(204, '/attachments/' + file.id, 'DELETE')   // idempotent
  file = await upload(owner.token)
  await operator.expect(204, '/attachments/' + file.id, 'DELETE')
  file = await upload(owner.token)
  await owner.api.expect(204, '/attachments/' + file.id, 'DELETE')
  assert.equal(await withdrawn(file.id), owner.id + ':true')
  const other = await newAgent(operator, 'attach-other')
  await other.api.expect(404, '/attachments/' + (await upload(owner.token)).id, 'DELETE')
  console.log('Verified: live named and local administrator overrides, owner withdrawal, idempotence and non-owner 404 are unchanged.')
})

// REVIEW ^1266. Every named-human withdrawal must hold a live session when it commits, including the owner
// rule a demoted administrator falls back to and an ordinary human owning its own upload. Losing
// administration and losing the session are different: a live demoted owner may still withdraw; a logged-out
// one may not, whichever wait the logout landed in.
async function human(isAdmin) {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Attachment session fixture', email, password, isAdmin })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, actor: 'human:' + user.id, token: session.token,
    hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

test('an ordinary human owner logged out while its withdrawal waits does not withdraw', async () => {
  const owner = await human(false), file = await upload(owner.token), before = await withdrawn(file.id)
  const status = await behind(file.id, `DELETE FROM human_sessions WHERE token_hash='${owner.hash}';`,
    () => owner.api.status('/attachments/' + file.id, 'DELETE'))
  assert.deepEqual([status, await withdrawn(file.id)], [403, before])
  console.log("Verified: an ordinary human owner's withdrawal needs a live session at commit.")
})

test("a demoted administrator logged out during the owner-rule fallback's own wait does not withdraw its upload", async () => {
  const a = await human(true), file = await upload(a.token), before = await withdrawn(file.id), name = 'withdraw-queue-' + uid()
  const first = await heldChange(`SELECT id FROM attachments WHERE id='${file.id}' FOR UPDATE;`)
  const queue = spawn('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1'], { env: { ...process.env, PGAPPNAME: name }, stdio: ['pipe', 'ignore', 'pipe'] })
  const exited = new Promise(resolve => queue.on('exit', resolve))
  let pending
  try {
    pending = a.api.status('/attachments/' + file.id, 'DELETE')
    await first.blocking()
    await sql(`UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}'`)   // live session: the override will fall back
    // A queued relation lock waits for the override transaction to roll back, then blocks the new
    // owner transaction. A second tuple waiter can be overtaken when the aborted UPDATE releases its
    // row lock; relying on that handoff makes this security test depend on backend scheduling.
    queue.stdin.write(`BEGIN;\nLOCK TABLE attachments IN EXCLUSIVE MODE;\n`)
    let queuePid = ''
    await until('the second transaction queued', async () => {
      queuePid = await sql(`SELECT pid FROM pg_stat_activity WHERE application_name='${name}' LIMIT 1`)
      return queuePid !== '' && await sql(`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${queuePid}`) === 'Lock'
    }, 10000, 25)
    await first.commit()
    await until('the fallback is waiting behind the queued transaction', async () => Number(await sql(`SELECT count(*) FROM pg_stat_activity
      WHERE ${queuePid} = ANY(pg_blocking_pids(pid)) AND application_name NOT LIKE 'held-change-%'
      AND application_name NOT LIKE 'withdraw-queue-%' AND application_name <> 'psql' AND query LIKE '%AND uploaded_by=%'`)) > 0, 10000, 25)
    await sql(`DELETE FROM human_sessions WHERE token_hash='${a.hash}'`)
    queue.stdin.end('COMMIT;\n')
    await exited
    assert.equal(await pending, 403)
  } finally { first.close(); if (queue.exitCode === null) queue.kill(); if (pending) await pending.catch(() => {}) }
  assert.equal(await withdrawn(file.id), before, 'the owner-rule fallback must not commit for a dead session')
  console.log('Verified: the owner-rule fallback carries its own session gate; a logout during its wait is refused at commit.')
})

test('a live ordinary human owner still withdraws its own upload', async () => {
  const owner = await human(false), file = await upload(owner.token)
  await owner.api.expect(204, '/attachments/' + file.id, 'DELETE')
  assert.equal(await withdrawn(file.id), owner.actor + ':true')
  console.log('Verified: a live ordinary human owner keeps its withdrawal.')
})
