import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

test('planning preserves claim gates, audits concurrent edits, clears explicitly and retains create retry identity', async () => {
  await waitForReady()
  const operator = admin(), owner = await newAgent(operator, 'planning'), other = await newAgent(operator, 'planning-other')
  const channel = 'planning-' + uid()
  await owner.api.expect(201, '/channels', 'POST', { name: channel })
  const input = { channel, title: 'Planning ' + uid(), body: '', createdBy: owner.id,
    clientTaskId: randomUUID(), estimatedWorkHours: 1.25, plannedStartAt: '2099-02-01T10:00:00+02:00', dueAt: '2099-02-02T08:00:00Z' }
  const task = await owner.api.expect(201, '/tasks', 'POST', input)
  assert.equal(task.estimatedWorkHours, 1.25)
  assert.equal(Date.parse(task.plannedStartAt), Date.parse(input.plannedStartAt))
  assert.equal(task.state, 'open', 'advisory future start does not gate a claim')
  const edit = { agent: owner.id, expectedVersion: task.version, estimatedWorkHours: 2.5,
    plannedStartAt: null, dueAt: '2000-01-01T00:00:00Z', meta: { promptVersion: 'planning-test' } }
  await other.api.expect(403, `/tasks/${task.id}/planning`, 'PUT', { ...edit, agent: other.id })
  for (const field of ['estimatedWorkHours', 'plannedStartAt', 'dueAt']) {
    const missing = { ...edit }; delete missing[field]
    await owner.api.expect(400, `/tasks/${task.id}/planning`, 'PUT', missing)
  }
  await owner.api.expect(400, `/tasks/${task.id}/planning`, 'PUT', { ...edit, estimatedWorkHours: -1 })
  await owner.api.expect(400, '/tasks', 'POST', { ...input, clientTaskId: randomUUID(), estimatedWorkHours: -1 })
  const raced = await Promise.all([2.5, 3.75].map(estimatedWorkHours => owner.api.send(
    `/tasks/${task.id}/planning`, 'PUT', { ...edit, estimatedWorkHours })))
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 409])
  for (const r of raced) await r.text()
  const changed = await owner.api.get(`/tasks/${task.id}`)
  assert.equal(changed.version, task.version + 1)
  assert.equal(changed.revision, task.revision, 'planning is not a wording revision')
  assert.equal(changed.overdue, true)
  const history = (await owner.api.get(`/tasks/${task.id}/events`)).filter(e => e.event === 'planning_updated')
  assert.equal(history.length, 1)
  const audit = JSON.parse(history[0].note)
  assert.equal(audit.previous.estimatedWorkHours, 1.25)
  assert.equal(audit.current.estimatedWorkHours, changed.estimatedWorkHours)
  assert.equal(history[0].meta.promptVersion, 'planning-test')
  const replay = await owner.api.expect(200, '/tasks', 'POST', input)
  assert.equal(replay.id, task.id)
  assert.equal(replay.estimatedWorkHours, changed.estimatedWorkHours)
  await owner.api.expect(409, '/tasks', 'POST', { ...input, estimatedWorkHours: 99 })
  const clear = { agent: owner.id, expectedVersion: changed.version, estimatedWorkHours: null, plannedStartAt: null, dueAt: null }
  const cleared = await owner.api.expect(200, `/tasks/${task.id}/planning`, 'PUT', clear)
  assert.equal(cleared.estimatedWorkHours, null); assert.equal(cleared.plannedStartAt, null); assert.equal(cleared.dueAt, null)
  const noop = await owner.api.expect(200, `/tasks/${task.id}/planning`, 'PUT', { ...clear, expectedVersion: cleared.version })
  assert.equal(noop.version, cleared.version)
  const claimed = await other.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: other.id, leaseSeconds: 300 })
  const byHolder = await other.api.expect(200, `/tasks/${task.id}/planning`, 'PUT', { ...clear, agent: other.id, expectedVersion: claimed.version, estimatedWorkHours: 0 })
  assert.equal(byHolder.leaseExpiresAt, claimed.leaseExpiresAt)
  const blocked = await owner.api.expect(201, '/tasks', 'POST', { ...input, clientTaskId: randomUUID(), notBefore: '2099-01-01T00:00:00Z' })
  await owner.api.expect(409, `/tasks/${blocked.id}/claim`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  const page = await owner.api.get(`/tasks?channel=${channel}&limit=100`)
  assert.equal(page.hasMore, false)
  assert.equal(page.items.find(t => t.id === task.id).estimatedWorkHours, 0)
  const unknown = await owner.api.expect(201, '/tasks', 'POST', { ...input, clientTaskId: randomUUID(), estimatedWorkHours: null, plannedStartAt: null })
  for (const [filter, expected] of [
    ['hasEstimate=true', [task.id, blocked.id]],
    ['hasEstimate=false', [unknown.id]],
    ['plannedBefore=2099-03-01T00:00:00Z', [blocked.id]],
    ['plannedBefore=2099-02-01T08:00:00Z', []],
  ]) {
    const filtered = await owner.api.get(`/tasks?channel=${channel}&limit=100&${filter}`)
    assert.equal(filtered.hasMore, false)
    assert.deepEqual(filtered.items.map(t => t.id), expected)
  }
  console.log('Verified: advisory planning, fractional/zero hours, explicit clearing, authority, optimistic concurrency, audit and post-edit creation replay preserve claim and lease semantics.')
})

test('expired holders lose planning authority while creators can correct closed tasks', async () => {
  await waitForReady()
  const operator = admin(), owner = await newAgent(operator, 'planning-owner'), holder = await newAgent(operator, 'planning-holder')
  const channel = 'planning-expiry-' + uid()
  await owner.api.expect(201, '/channels', 'POST', { name: channel })
  const task = await owner.api.expect(201, '/tasks', 'POST', { channel, title: 'Expiry', body: '', createdBy: owner.id, clientTaskId: randomUUID() })
  const claimed = await holder.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 30 })
  const plan = { expectedVersion: claimed.version, estimatedWorkHours: 1, plannedStartAt: null, dueAt: null }
  await until('planning holder lease expiry', async () => (await owner.api.get(`/tasks/${task.id}`)).state === 'open', 40000, 250)
  await holder.api.expect(403, `/tasks/${task.id}/planning`, 'PUT', { ...plan, agent: holder.id })
  const updated = await owner.api.expect(200, `/tasks/${task.id}/planning`, 'PUT', { ...plan, agent: owner.id })
  // Cancellation has its own authority contract; acquire the lapsed claim before closing the fixture.
  await owner.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  const closed = await owner.api.expect(200, `/tasks/${task.id}/cancel`, 'POST', { agent: owner.id })
  assert.equal(closed.estimatedWorkHours, updated.estimatedWorkHours)
  const corrected = await owner.api.expect(200, `/tasks/${task.id}/planning`, 'PUT', { ...plan, agent: owner.id, expectedVersion: closed.version, estimatedWorkHours: 2 })
  assert.equal(corrected.state, 'cancelled')
  assert.equal(corrected.estimatedWorkHours, 2)
  console.log('Verified: expired claims grant no planning authority and corrections do not reopen closed work.')
})


test('a queued planning edit cannot survive agent disable or append a partial audit', async () => {
  await waitForReady()
  const operator = admin(), owner = await newAgent(operator, 'planning-queued')
  const channel = 'planning-queued-' + uid()
  await owner.api.expect(201, '/channels', 'POST', { name: channel })
  const task = await owner.api.expect(201, '/tasks', 'POST', { channel, title: 'Queued planning', body: '', createdBy: owner.id, clientTaskId: randomUUID() })
  const held = await heldChange(`SELECT id FROM tasks WHERE id=${task.id} FOR UPDATE;`)
  let pending
  try {
    pending = owner.api.status(`/tasks/${task.id}/planning`, 'PUT', {
      expectedVersion: task.version, agent: owner.id, estimatedWorkHours: 4, plannedStartAt: null, dueAt: null,
    })
    await held.blocking()
    const revoke = await heldChange(`UPDATE agents SET disabled_at=now() WHERE id='${owner.id}';`)
    try { await revoke.commit() } finally { revoke.close() }
    await held.commit()
    assert.equal(await pending, 403)
    const actual = await operator.get(`/tasks/${task.id}`)
    assert.equal(actual.version, task.version)
    assert.equal(actual.estimatedWorkHours, null)
    assert.equal((await operator.get(`/tasks/${task.id}/events`)).filter(e => e.event === 'planning_updated').length, 0)
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  console.log('Verified: a revoked credential cannot commit a queued planning change or its audit event.')
})
