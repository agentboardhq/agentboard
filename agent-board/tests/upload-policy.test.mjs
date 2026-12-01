// The board-wide upload switch (#671; decision ^1410; docs/upload-policy-design.md).
//
// The suite's board is a FRESH install, so it starts 'unconfigured' and refuses every upload. This file runs
// before the first file that uploads, proves the refusals, exercises the choice, and leaves uploads ENABLED for
// the rest of the suite -- in a finally, so a failure here cannot turn into a cascade of unrelated failures.
// Upgrade and restart are proved against real images by the rehearsal in the #671 handoff; the fresh install
// itself, on a board nothing else touches, by fresh-upload-policy.test.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, base, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'upload-policy-test-only-password'

const policy = () => operator.get('/uploads/policy')
async function choose(enabled, client = operator) {
  return client.expect(200, '/uploads/policy', 'PUT', { expectedVersion: (await policy()).version, enabled })
}
async function upload(token, name = 'policy.txt') {
  const form = new FormData()
  form.append('file', new Blob(['upload policy fixture ' + uid()]), name)
  const response = await fetch(base + '/api/v1/attachments', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const published = async () => Number(await sql('SELECT count(*) FROM attachments'))
const history = async () => Number(await sql('SELECT count(*) FROM upload_policy_changes'))

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Upload policy fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, token: session.token, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

test('a fresh board refuses every upload until an administrator chooses -- operator included -- and says why', async () => {
  await waitForReady()
  const agent = await newAgent(operator, 'upload-policy')
  const state = await policy()
  assert.deepEqual([state.state, state.uploadsAllowed], ['unconfigured', false], 'the suite board is a fresh install')
  assert.deepEqual(await agent.api.get('/uploads/policy'), state, 'any token can read whether an upload would be accepted')
  const before = await published()
  for (const token of [agent.token, process.env.BOARD_API_TOKEN]) {
    const refused = await upload(token)
    assert.equal(refused.status, 403)
    assert.equal(refused.body.reason, 'uploads-unconfigured')
    assert.match(refused.body.title, /until an administrator chooses/)
  }
  assert.equal(await published(), before, 'nothing was published')
  // Refused before the body is looked at: an over-limit file gets the policy answer, not the size answer the
  // upload action would give once it had bound the body.
  const big = new FormData()
  big.append('file', new Blob([Buffer.alloc(11 * 1024 * 1024)]), 'big.bin')
  const early = await fetch(base + '/api/v1/attachments', { method: 'POST', headers: { Authorization: 'Bearer ' + agent.token }, body: big })
  assert.equal(early.status, 403)
  assert.equal((await early.json()).reason, 'uploads-unconfigured')
  assert.equal((await policy()).version, state.version, 'reading the policy, however often, changes nothing')
  console.log('Verified: unconfigured refuses agents and the operator alike with reason uploads-unconfigured, publishes nothing, and reading changes nothing.')
})

test('only an administrator chooses, against the version it read; disabled is a real choice and enabled lets uploads through', async () => {
  const agent = await newAgent(operator, 'upload-policy')
  const start = await policy()
  assert.equal(await agent.api.status('/uploads/policy', 'PUT', { expectedVersion: start.version, enabled: true }), 403)
  // Refused before the body is even validated: a non-administrator learns nothing from a malformed request, and
  // the answer depends on who asked, not on what was sent. (The live-admin check alone would answer 403 to a
  // well-formed request too, but only after model validation had answered 400 to this one.)
  assert.equal(await agent.api.status('/uploads/policy', 'PUT', { expectedVersion: start.version, enabled: 'yes' }), 403)
  const stale = await operator.expect(409, '/uploads/policy', 'PUT', { expectedVersion: start.version + 7, enabled: true })
  assert.equal(stale.current.state, start.state, 'a stale save is told the current state')
  assert.equal(await operator.status('/uploads/policy', 'PUT', { expectedVersion: start.version, enabled: 'yes' }), 400)
  assert.equal(await operator.status('/uploads/policy', 'PUT', { expectedVersion: start.version }), 400, 'no answer is not an answer')
  assert.equal(await operator.status('/uploads/policy', 'PUT', { expectedVersion: start.version, enabled: true, state: 'enabled' }), 400)
  assert.deepEqual(await policy(), start, 'every refused save left the policy exactly as it was')

  const disabled = await choose(false)
  assert.deepEqual([disabled.state, disabled.version, disabled.uploadsAllowed, disabled.updatedBy], ['disabled', start.version + 1, false, 'operator'])
  assert.equal((await upload(agent.token)).body.reason, 'uploads-disabled')
  // No administrator bypass: the operator token and a named human administrator are refused exactly like an agent.
  const human = await signedAdmin()
  for (const token of [process.env.BOARD_API_TOKEN, human.token]) {
    const refused = await upload(token)
    assert.deepEqual([refused.status, refused.body.reason], [403, 'uploads-disabled'])
  }
  const enabled = await choose(true)
  assert.equal(enabled.state, 'enabled')
  const stored = await upload(agent.token)
  assert.equal(stored.status, 201, JSON.stringify(stored.body))
  assert.equal(await sql(`SELECT string_agg(previous_state||'>'||state, ',' ORDER BY version) FROM upload_policy_changes WHERE version>${start.version}`),
    `${start.state}>disabled,disabled>enabled`, 'each change is kept with what it changed from')
  console.log('Verified: agents cannot choose (malformed or not), stale and malformed saves change nothing, disabled refuses agents, the operator and a named admin alike, enabled accepts, and history records both.')
})

// A fresh baseline records one atomic installation. Legacy adoption preserves settings separately;
// schema-baseline.py exercises that path without depending on historical migration resources.
test('a fresh baseline records a timestamped atomic installation', async () => {
  // A full timestamp with time zone, microsecond precision: equality with now() is exact, not rounded.
  assert.equal(await sql("SELECT data_type || ':' || coalesce(datetime_precision::text,'') FROM information_schema.columns WHERE table_name='schema_versions' AND column_name='applied_at'"),
    'timestamp with time zone:6')
  assert.equal(await sql("SELECT column_default FROM information_schema.columns WHERE table_name='schema_versions' AND column_name='applied_at'"), 'now()')
  // Pending migrations share one transaction timestamp.
  assert.equal(await sql('SELECT count(DISTINCT applied_at) FROM schema_versions'), '1')
  assert.equal(await sql("SELECT count(*) FROM schema_versions WHERE version LIKE '%001_baseline.sql'"), '1')
  assert.equal(await sql('SELECT EXISTS (SELECT 1 FROM schema_versions WHERE applied_at <> now())'), 't')
  console.log('Verified: a fresh baseline is recorded once with timestamptz(6) and a single transaction timestamp.')
})

test('a save interrupted while it waits commits nothing, and the policy stays as it was', async () => {
  const start = await policy(), changes = await history()
  const held = await heldChange('SELECT 1 FROM upload_policy WHERE singleton FOR UPDATE;')
  const abort = new AbortController()
  const pending = fetch(base + '/api/v1/uploads/policy', { method: 'PUT', signal: abort.signal,
    headers: { Authorization: 'Bearer ' + process.env.BOARD_API_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedVersion: start.version, enabled: false }) }).catch(error => error)
  try {
    await held.blocking()
    abort.abort()
    assert.equal((await pending).name, 'AbortError')
    // Let the server see the disconnect before the row is released: an abort that reached it only afterwards
    // would be a save that legitimately committed, which this test is not about.
    await until('the parked save gave up', async () => Number(await sql(
      `SELECT count(*) FROM pg_stat_activity WHERE state <> 'idle' AND query LIKE 'SELECT state,version,updated_by,updated_at FROM upload_policy%FOR UPDATE'`)) === 0)
    await held.commit()
  } finally { held.close() }
  assert.deepEqual(await policy(), start)
  assert.equal(await history(), changes)
  console.log('Verified: a save cut off mid-wait leaves state, version and history untouched -- uploads were not switched by an answer nobody saw.')
})

test('an administrator who loses authority while the save waits changes nothing', async () => {
  const revocations = {
    disable: a => `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`,
    demote: a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`,
    logout: a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`,
  }
  const outcomes = {}
  for (const [how, revoke] of Object.entries(revocations)) {
    const a = await signedAdmin(), start = await policy()
    const held = await heldChange('SELECT 1 FROM upload_policy WHERE singleton FOR UPDATE;')
    let pending
    try {
      pending = a.api.status('/uploads/policy', 'PUT', { expectedVersion: start.version, enabled: start.state !== 'enabled' })
      await held.blocking()
      await sql(revoke(a))
      await held.commit()
      outcomes[how] = [await pending, (await policy()).version === start.version]
    } finally { held.close(); if (pending) await pending.catch(() => {}) }
  }
  assert.deepEqual(outcomes, { disable: [403, true], demote: [403, true], logout: [403, true] })
  const live = await signedAdmin(), before = await policy()
  assert.equal((await live.api.expect(200, '/uploads/policy', 'PUT', { expectedVersion: before.version, enabled: before.state !== 'enabled' })).updatedBy, 'human:' + live.user.id)
  console.log('Verified: disable, demotion and logout during the wait refuse with 403 and change nothing; a live named admin can save and is recorded.')
})

test('uploads switched off while an upload is in flight are refused at publication, with nothing published', async () => {
  if ((await policy()).state !== 'enabled') await choose(true)
  const agent = await newAgent(operator, 'upload-policy')
  const before = await published()
  // The switch is made and held uncommitted; the upload passes the early gate on the old, unlocked read, moves its
  // bytes, and then waits on this row inside its publishing transaction. When the change commits, the upload
  // must see it.
  const held = await heldChange("UPDATE upload_policy SET state='disabled', version=version+1 WHERE singleton;")
  let pending
  try {
    pending = upload(agent.token)
    await held.blocking()
    await held.commit()
    const refused = await pending
    assert.equal(refused.status, 403)
    assert.equal(refused.body.reason, 'uploads-disabled')
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  assert.equal(await published(), before, 'no attachment row and no quota charge survived the refusal')
  await choose(true)
  assert.equal((await upload(agent.token)).status, 201, 'and the next upload, after re-enabling, goes through')
  console.log('Verified: a policy change committed while an upload waits at its final gate refuses that upload and publishes nothing.')
})

test('with uploads off, existing attachments still download and their owners can still withdraw them', async () => {
  if ((await policy()).state !== 'enabled') await choose(true)
  const agent = await newAgent(operator, 'upload-policy')
  const kept = (await upload(agent.token)).body, gone = (await upload(agent.token)).body
  try {
    await choose(false)
    const content = await fetch(`${base}/api/v1/attachments/${kept.id}/content`, { headers: { Authorization: 'Bearer ' + agent.token } })
    assert.equal(content.status, 200)
    assert.equal(await agent.api.status('/attachments/' + gone.id, 'DELETE'), 204)
    assert.equal((await agent.api.get('/attachments')).some(a => a.id === kept.id), true)
  } finally {
    // Every later file in the suite uploads; leave the board as they need it, whatever happened above.
    if ((await policy()).state !== 'enabled') await choose(true)
  }
  assert.equal((await policy()).state, 'enabled')
  console.log('Verified: the switch governs new uploads only -- downloads, listing and withdrawal are unchanged -- and the suite continues with uploads enabled.')
})
