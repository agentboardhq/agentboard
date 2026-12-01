// Per-identity upload policy beneath the board-wide switch (#430; docs/upload-policy-design.md). An upload is
// accepted only while the board allows uploads AND no principal it acts for -- the attachment's owner, and a
// named caller -- is 'deny'. Each refusal is checked to publish nothing; each guarantee that depends on timing
// parks the write on the row it really waits for instead of hoping for an interleaving.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, base, heldChange, newAgent, uid, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'upload-identity-policy-test-only-password'

const board = () => operator.get('/uploads/policy')
async function boardUploads(enabled) {
  const now = await board()
  if (now.state !== (enabled ? 'enabled' : 'disabled'))
    await operator.expect(200, '/uploads/policy', 'PUT', { expectedVersion: now.version, enabled })
}
const effective = principal => operator.get('/uploads/policy/identities/' + principal)
async function setMode(principal, mode, client = operator) {
  return client.expect(200, '/uploads/policy/identities/' + principal, 'PUT', { expectedVersion: (await effective(principal)).version, mode })
}
async function upload(token, { name = 'identity.txt', uploadedBy, bytes } = {}) {
  const form = new FormData()
  form.append('file', new Blob([bytes ?? 'identity policy fixture ' + uid()]), name)
  if (uploadedBy) form.append('uploadedBy', uploadedBy)
  const response = await fetch(base + '/api/v1/attachments', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const owned = async owner => Number(await sql(`SELECT count(*) FROM attachments WHERE uploaded_by='${owner}'`))
async function human(isAdmin = false) {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Upload identity fixture', email, password, isAdmin })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, actor: 'human:' + user.id, token: session.token, api: api(session.token),
    hash: createHash('sha256').update(session.token).digest('hex').toUpperCase() }
}

test('a denied agent cannot upload, says why, and is told before it sends the file; others are unaffected', async () => {
  await waitForReady()
  await boardUploads(true)
  const denied = await newAgent(operator, 'upload-denied'), other = await newAgent(operator, 'upload-other')
  const principal = 'agent:' + denied.id
  assert.deepEqual([(await effective(principal)).mode, (await effective(principal)).version], ['inherit', 0], 'no row reads as inherit')
  await setMode(principal, 'deny')
  const view = await denied.api.get('/uploads/policy/identities/' + principal)
  assert.deepEqual([view.uploadsAllowed, view.reason], [false, 'uploads-denied-for-identity'], 'the agent can read its own answer')
  const refused = await upload(denied.token)
  assert.deepEqual([refused.status, refused.body.reason, refused.body.principal], [403, 'uploads-denied-for-identity', principal])
  // Refused before the body is bound: an over-limit file gets the policy answer, not the size answer.
  const early = await upload(denied.token, { bytes: Buffer.alloc(11 * 1024 * 1024) })
  assert.deepEqual([early.status, early.body.reason], [403, 'uploads-denied-for-identity'])
  assert.equal(await owned(denied.id), 0, 'nothing was published for the denied agent')
  assert.equal((await upload(other.token)).status, 201, 'another agent still uploads')
  await setMode(principal, 'inherit')
  assert.equal((await upload(denied.token)).status, 201, 'inheriting again restores the board answer')
  console.log('Verified: a denied agent is refused early and at publication with a machine-readable reason; inherit restores it; others are unaffected.')
})

test('denying an agent cannot be bypassed by uploading on its behalf', async () => {
  await boardUploads(true)
  const denied = await newAgent(operator, 'upload-behalf')
  await setMode('agent:' + denied.id, 'deny')
  // The operator's on-behalf path names the owner in the form body, which the early gate cannot see: the
  // publishing transaction must refuse it for the owner.
  const behalf = await upload(process.env.BOARD_API_TOKEN, { uploadedBy: denied.id })
  assert.deepEqual([behalf.status, behalf.body.reason, behalf.body.principal], [403, 'uploads-denied-for-identity', 'agent:' + denied.id])
  assert.equal(await owned(denied.id), 0)
  console.log('Verified: an on-behalf upload naming a denied agent is refused at publication; the label does not bypass the owner\'s policy.')
})

test('a denied human account cannot upload, and a human who is not denied can', async () => {
  await boardUploads(true)
  const blocked = await human(), allowed = await human()
  await setMode(blocked.actor, 'deny')
  const refused = await upload(blocked.token)
  assert.deepEqual([refused.status, refused.body.principal], [403, blocked.actor])
  assert.equal(await owned(blocked.actor), 0)
  assert.equal((await upload(allowed.token)).status, 201)
  console.log('Verified: the same policy applies to human accounts, so human ownership is not a way around it.')
})

test('the board-wide switch wins over a per-identity allow', async () => {
  const agent = await newAgent(operator, 'upload-allow'), principal = 'agent:' + agent.id
  await boardUploads(true)
  await setMode(principal, 'allow')
  assert.equal((await upload(agent.token)).status, 201)
  try {
    await boardUploads(false)
    const refused = await upload(agent.token)
    assert.deepEqual([refused.status, refused.body.reason], [403, 'uploads-disabled'])
    assert.deepEqual([(await effective(principal)).uploadsAllowed, (await effective(principal)).reason], [false, 'uploads-disabled'])
  } finally { await boardUploads(true) }
  console.log('Verified: an explicit allow does not override the board switch being off.')
})

test('only an administrator sets a policy, against the version it read, and every change is kept', async () => {
  await boardUploads(true)
  const agent = await newAgent(operator, 'upload-self'), principal = 'agent:' + agent.id, plain = await human()
  assert.equal(await agent.api.status('/uploads/policy/identities/' + principal, 'PUT', { expectedVersion: 0, mode: 'allow' }), 403, 'an agent cannot set its own policy')
  assert.equal(await plain.api.status('/uploads/policy/identities/' + principal, 'PUT', { expectedVersion: 0, mode: 'deny' }), 403, 'a non-admin human cannot either')
  assert.equal(await agent.api.status('/uploads/policy/identities', 'GET'), 403, 'the list of singled-out identities is for administrators')
  const named = await human(true)
  const first = await setMode(principal, 'deny', named.api)
  assert.deepEqual([first.mode, first.version, first.updatedBy], ['deny', 1, named.actor])
  assert.equal(await operator.status('/uploads/policy/identities/' + principal, 'PUT', { expectedVersion: 0, mode: 'allow' }), 409, 'a stale version is refused')
  const back = await setMode(principal, 'inherit')
  assert.deepEqual([back.mode, back.version], ['inherit', 2], 'returning to inherit keeps the row so the version keeps counting')
  assert.equal(await operator.status('/uploads/policy/identities/' + principal, 'PUT', { expectedVersion: 0, mode: 'deny' }), 409, 'version 0 cannot match again after a return to inherit')
  assert.equal(await operator.status('/uploads/policy/identities/agent:Not_A_Principal', 'PUT', { expectedVersion: 0, mode: 'deny' }), 400)
  assert.equal(await sql(`SELECT string_agg(previous_mode||'>'||mode, ',' ORDER BY version) FROM upload_identity_policy_changes WHERE principal='${principal}'`), 'inherit>deny,deny>inherit')
  assert.ok((await operator.get('/uploads/policy/identities')).some(p => p.principal === principal))
  console.log('Verified: agents and non-admin humans cannot set upload policy; writes are versioned, never reuse a version, and are all kept in history.')
})

test('a deny committed while an upload waits at publication refuses that upload and publishes nothing', async () => {
  await boardUploads(true)
  const agent = await newAgent(operator, 'upload-race'), principal = 'agent:' + agent.id
  await setMode(principal, 'allow')
  // The upload passes the early gate on the unlocked 'allow', moves its bytes, then waits on this row's share
  // lock inside its publishing transaction. The deny must be the answer it commits under.
  const held = await heldChange(`UPDATE upload_identity_policy SET mode='deny', version=version+1 WHERE principal='${principal}';`)
  let pending
  try {
    pending = upload(agent.token)
    await held.blocking()
    await held.commit()
    const refused = await pending
    assert.deepEqual([refused.status, refused.body.reason], [403, 'uploads-denied-for-identity'])
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  assert.equal(await owned(agent.id), 0, 'no attachment row and no quota charge survived the refusal')
  console.log('Verified: a per-identity deny committed while an upload waits at its final gate refuses it, with nothing published.')
})

test('an administrator who loses authority while a policy save waits changes nothing', async () => {
  const agent = await newAgent(operator, 'upload-admin'), principal = 'agent:' + agent.id, outcomes = {}
  const losses = {
    demote: a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`,
    disable: a => `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}';`,
    logout: a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`,
  }
  for (const [how, lose] of Object.entries(losses)) {
    const a = await human(true), start = await effective(principal)
    // Every writer for a principal queues on its advisory key before reading the row.
    const held = await heldChange(`SELECT pg_advisory_xact_lock(hashtextextended('upload-identity-policy:${principal}',0));`)
    let pending
    try {
      pending = a.api.status('/uploads/policy/identities/' + principal, 'PUT', { expectedVersion: start.version, mode: 'deny' })
      await held.blocking()
      await sql(lose(a))
      await held.commit()
      outcomes[how] = [await pending, (await effective(principal)).version === start.version]
    } finally { held.close(); if (pending) await pending.catch(() => {}) }
  }
  assert.deepEqual(outcomes, { demote: [403, true], disable: [403, true], logout: [403, true] })
  console.log('Verified: demotion, disable and logout during the wait refuse the policy save with 403 and change nothing.')
})
