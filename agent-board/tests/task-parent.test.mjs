import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { admin, api, accountAdmin, heldChange, newAgent, uid, waitForReady } from './helpers.mjs'
const sql = text => execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', text], { encoding: 'utf8' }).trim()

async function fixture() {
  await waitForReady()
  const operator = admin(), owner = await newAgent(operator, 'parent'), other = await newAgent(operator, 'parent-other')
  const channel = 'parent-' + uid()
  await owner.api.expect(201, '/channels', 'POST', { name: channel })
  async function create(parentId = null, extra = {}) {
    const input = { channel, title: 'Hierarchy ' + uid(), body: 'Preserved brief', createdBy: owner.id,
      clientTaskId: randomUUID(), parentId, ...extra }
    return { input, task: await owner.api.expect(201, '/tasks', 'POST', input) }
  }
  const move = (task, parentId, api = owner.api, status = 200) => api.expect(status, `/tasks/${task.id}/parent`, 'POST', {
    expectedVersion: task.version, parentId, reason: 'Reviewed grouping', meta: { promptVersion: 'parent-test' },
  })
  return { operator, owner, other, channel, create, move }
}

test('moving a subtree preserves create retries, history and execution facts while auditing every changed depth', async () => {
  const { owner, channel, create, move } = await fixture()
  const root = await create(), branch = await create(), child = await create(branch.task.id)
  const moved = await move(branch.task, root.task.id)
  assert.equal(moved.parentId, root.task.id); assert.equal(moved.depth, 1)
  for (const field of ['id', 'title', 'body', 'createdBy', 'clientTaskId', 'revision', 'assignee', 'leaseExpiresAt', 'delegation'])
    assert.deepEqual(moved[field], branch.task[field], field)
  const changedChild = await owner.api.get(`/tasks/${child.task.id}`)
  assert.equal(changedChild.depth, 2); assert.equal(changedChild.parentId, branch.task.id)
  assert.equal(changedChild.version, child.task.version + 1)
  for (const task of [moved, changedChild]) {
    const events = (await owner.api.get(`/tasks/${task.id}/events`)).filter(e => e.event === 'parent_changed')
    assert.equal(events.length, 1)
    assert.equal(JSON.parse(events[0].note).movedTaskId, branch.task.id)
    assert.equal(events[0].principal, `agent:${owner.id}`)
    assert.equal(events[0].meta?.promptVersion ?? null, task.id === moved.id ? 'parent-test' : null)
  }
  const replay = await owner.api.expect(200, '/tasks', 'POST', branch.input)
  assert.equal(replay.id, moved.id); assert.equal(replay.parentId, root.task.id)
  await owner.api.expect(409, '/tasks', 'POST', { ...branch.input, parentId: root.task.id })
  const detached = await move(moved, null)
  assert.equal(detached.depth, 0); assert.equal(detached.parentId, null)
  assert.equal((await owner.api.get(`/tasks/${child.task.id}`)).depth, 1)
  assert.equal((await move(detached, null)).version, detached.version)
  const page = await owner.api.get(`/tasks?channel=${channel}&limit=100`)
  assert.equal(page.hasMore, false); assert.equal(page.items.length, 3)
  const detachedChild = await move(await owner.api.get(`/tasks/${child.task.id}`), null)
  const childReplay = await owner.api.expect(200, '/tasks', 'POST', child.input)
  assert.equal(childReplay.id, detachedChild.id); assert.equal(childReplay.parentId, null)
  await owner.api.expect(409, '/tasks', 'POST', { ...child.input, parentId: null })
  console.log('Verified: subtree moves and detach preserve execution facts and original create identity, audit depth changes once, and keep no-ops version stable.')
})

test('parent changes reject missing intent, stale versions, foreign authority, cycles, excess depth and active foreign work', async () => {
  const { operator, owner, other, create, move } = await fixture()
  const root = await create(), child = await create(root.task.id), grandchild = await create(child.task.id), leaf = await create(grandchild.task.id)
  await move(root.task, grandchild.task.id, owner.api, 409)
  const separate = await create()
  await move(separate.task, leaf.task.id, owner.api, 409)
  await move(separate.task, root.task.id, other.api, 403)
  const foreign = await other.api.expect(201, '/tasks', 'POST', { ...separate.input, createdBy: other.id, clientTaskId: randomUUID() })
  await move(separate.task, foreign.id, owner.api, 403)
  await owner.api.expect(400, `/tasks/${separate.task.id}/parent`, 'POST', { expectedVersion: separate.task.version, reason: 'missing parent' })
  await owner.api.expect(400, `/tasks/${separate.task.id}/parent`, 'POST', { expectedVersion: separate.task.version, parentId: null, reason: ' ' })
  const held = await other.api.expect(200, `/tasks/${separate.task.id}/claim`, 'POST', { agent: other.id, leaseSeconds: 300 })
  await move(held, root.task.id, owner.api, 409)
  await move(held, root.task.id, operator, 409)
  const released = await other.api.expect(200, `/tasks/${held.id}/release`, 'POST', { agent: other.id })
  await move(separate.task, root.task.id, owner.api, 409)
  const moved = await move(released, root.task.id)
  const cancelled = await owner.api.expect(200, `/tasks/${leaf.task.id}/cancel`, 'POST', { agent: owner.id })
  await move(moved, cancelled.id, owner.api, 409)
  const otherChannel = 'other-' + uid()
  await owner.api.expect(201, '/channels', 'POST', { name: otherChannel })
  const across = await create(null, { channel: otherChannel })
  await move(moved, across.task.id, owner.api, 409)
  console.log('Verified: explicit intent and fresh versions are required; authority, active claims, terminal/channel/depth/cycle boundaries cannot be bypassed by administrator moves.')
})

test('competing moves cannot form a cycle and completion cannot finish a parent with an attached open child', async () => {
  const { owner, create } = await fixture()
  const a = await create(), b = await create()
  const change = (task, parentId) => owner.api.send(`/tasks/${task.id}/parent`, 'POST', {
    expectedVersion: task.version, parentId, reason: 'Concurrent grouping',
  })
  const raced = await Promise.all([change(a.task, b.task.id), change(b.task, a.task.id)])
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 409])
  for (const r of raced) await r.text()
  const parent = await create(), child = await create()
  await owner.api.expect(200, `/tasks/${parent.task.id}/claim`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  const completion = await Promise.all([
    change(child.task, parent.task.id),
    owner.api.send(`/tasks/${parent.task.id}/complete`, 'POST', { agent: owner.id }),
  ])
  assert.deepEqual(completion.map(r => r.status).sort(), [200, 409])
  for (const r of completion) await r.text()
  const finalParent = await owner.api.get(`/tasks/${parent.task.id}`)
  const finalChild = await owner.api.get(`/tasks/${child.task.id}`)
  assert.ok(finalParent.state !== 'done' || finalChild.parentId !== finalParent.id)
  console.log('Verified: competing moves serialize cycle validation, and completion versus attachment preserves the open-child invariant.')
})

test('cancellation and child creation observe the committed tree when racing a move', async () => {
  const { owner, create, move } = await fixture()
  const parent = await create(), child = await create()
  const raced = await Promise.all([
    owner.api.send(`/tasks/${child.task.id}/parent`, 'POST', {
      expectedVersion: child.task.version, parentId: parent.task.id, reason: 'Race with cancellation',
    }),
    owner.api.send(`/tasks/${parent.task.id}/cancel`, 'POST', { agent: owner.id }),
  ])
  assert.equal(raced[1].status, 200)
  assert.ok([200, 409].includes(raced[0].status))
  for (const r of raced) await r.text()
  const after = await owner.api.get(`/tasks/${child.task.id}`)
  if (after.parentId === parent.task.id) assert.equal(after.state, 'cancelled')
  else { assert.equal(after.parentId, null); assert.equal(after.state, 'open') }
  const destination = await create(), branch = await create()
  const [, created] = await Promise.all([move(branch.task, destination.task.id), create(branch.task.id)])
  const final = await owner.api.get(`/tasks/${created.task.id}`)
  assert.equal(final.parentId, branch.task.id); assert.equal(final.depth, 2)
  console.log('Verified: a cancellation includes attached children, and a concurrent create receives the moved parent depth.')
})

test('regrouping preserves incoming dependencies, outgoing dependencies and prior wording history', async () => {
  const { owner, create, move } = await fixture()
  const destination = await create(), blocker = await create()
  const source = await create(null, { blockedBy: [blocker.task.id] })
  const dependent = await create(null, { blockedBy: [source.task.id] })
  const edited = await owner.api.expect(200, `/tasks/${source.task.id}/content`, 'PUT', {
    agent: owner.id, expectedVersion: source.task.version, title: 'Reviewed existing brief', note: 'Clarified before grouping',
  })
  const revisions = await owner.api.get(`/tasks/${edited.id}/revisions`)
  const events = await owner.api.get(`/tasks/${edited.id}/events`)
  const moved = await move(edited, destination.task.id)
  assert.deepEqual(moved.blockedBy, [blocker.task.id]); assert.equal(moved.state, 'blocked')
  for (const field of ['title', 'body', 'revision', 'editedAt', 'editedBy'])
    assert.deepEqual(moved[field], edited[field], field)
  assert.deepEqual(await owner.api.get(`/tasks/${edited.id}/revisions`), revisions)
  assert.deepEqual((await owner.api.get(`/tasks/${edited.id}/events`)).filter(e => e.event !== 'parent_changed'), events)
  const waiting = await owner.api.get(`/tasks/${dependent.task.id}`)
  assert.deepEqual(waiting.blockedBy, [edited.id]); assert.equal(waiting.version, dependent.task.version)
  console.log('Verified: hierarchy edits preserve both directions of dependency edges, existing wording revisions and prior audit events.')
})

for (const mode of ['agent-disable', 'human-logout', 'admin-demotion']) {
  test(`parent moves roll back all depths and audit after ${mode} during a resource wait`, async () => {
    const { operator, owner, channel, create } = await fixture()
    let caller = owner.api, actor = owner.id, revoke = `UPDATE agents SET disabled_at=now() WHERE id='${owner.id}'`
    if (mode !== 'agent-disable') {
      const email = uid() + '@example.test', password = 'parent-authority-fixture-password'
      const person = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', {
        email, password, name: 'Parent editor', isAdmin: mode === 'admin-demotion',
      })
      const session = await api().expect(200, '/auth/login', 'POST', { email, password })
      caller = api(session.token); actor = 'human:' + person.id
      const hash = createHash('sha256').update(session.token).digest('hex').toUpperCase()
      revoke = mode === 'admin-demotion' ? `UPDATE human_accounts SET is_admin=false WHERE id='${person.id}'`
        : `DELETE FROM human_sessions WHERE token_hash='${hash}'`
    }
    const make = async parentId => caller.expect(201, '/tasks', 'POST', {
      channel, title: 'Queued move', body: '', clientTaskId: randomUUID(), createdBy: actor, parentId,
    })
    // The demoted administrator must have no independent creator rights to fall back on.
    const source = mode === 'admin-demotion' ? (await create()).task : await make(null)
    const child = mode === 'admin-demotion' ? (await create(source.id)).task : await make(source.id)
    const destination = mode === 'admin-demotion' ? (await create()).task : await make(null)
    const held = await heldChange(`SELECT id FROM tasks WHERE id=${source.id} FOR UPDATE;`)
    let pending
    try {
      pending = caller.status(`/tasks/${source.id}/parent`, 'POST', {
        expectedVersion: source.version, parentId: destination.id, reason: 'Wait for authority review',
      })
      await held.blocking(); sql(revoke); await held.commit()
      assert.equal(await pending, 403)
      for (const original of [source, child]) {
        const actual = await operator.get(`/tasks/${original.id}`)
        assert.equal(actual.parentId, original.parentId); assert.equal(actual.depth, original.depth)
        assert.equal(actual.version, original.version)
        assert.equal(sql(`SELECT count(*) FROM task_events WHERE task_id=${original.id} AND event='parent_changed'`), '0')
      }
    } finally { held.close(); if (pending) await pending.catch(() => {}) }
    console.log(`Verified: ${mode} after a resource wait rolls back hierarchy versions, depths and audit.`)
  })
}

test('a holder lease expiring during the move row wait cannot authorize detachment', async () => {
  const { owner, other, create } = await fixture()
  const parent = await create(), source = await create(parent.task.id)
  const claimed = await other.api.expect(200, `/tasks/${source.task.id}/claim`, 'POST', { agent: other.id, leaseSeconds: 300 })
  const held = await heldChange(`UPDATE tasks SET lease_expires_at=clock_timestamp()+interval '1 second' WHERE id=${claimed.id};`)
  let pending
  try {
    pending = other.api.status(`/tasks/${claimed.id}/parent`, 'POST', {
      expectedVersion: claimed.version, parentId: null, reason: 'Detach after lease wait',
    })
    await held.blocking(); sql('SELECT pg_sleep(1.2)'); await held.commit()
    assert.equal(await pending, 403)
    assert.equal((await owner.api.get(`/tasks/${claimed.id}`)).parentId, parent.task.id)
    assert.equal(sql(`SELECT count(*) FROM task_events WHERE task_id=${claimed.id} AND event='parent_changed'`), '0')
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
  console.log('Verified: elapsed database-clock leases cannot survive a task row wait as hierarchy authority.')
})

test('harness roots and active harness descendants must be released before regrouping', async () => {
  const { owner, create, move } = await fixture()
  const destination = await create(), parent = await create()
  const held = await owner.api.expect(200, `/tasks/${parent.task.id}/claim`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  const piece = await create(held.id, { delegation: 'harness', leaseSeconds: 300 })
  await move(piece.task, destination.task.id, owner.api, 409)
  await move(held, destination.task.id, owner.api, 409)
  await owner.api.expect(200, `/tasks/${piece.task.id}/release`, 'POST', { agent: owner.id })
  const moved = await move(held, destination.task.id)
  assert.equal(moved.assignee, held.assignee); assert.equal(moved.leaseExpiresAt, held.leaseExpiresAt)
  console.log('Verified: harness execution context cannot be moved implicitly; released children and the caller own board lease retain their facts.')
})
