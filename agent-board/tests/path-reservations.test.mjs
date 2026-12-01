// Reservations serialize claims across different task rows, not just claimants of one row.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, ids, newAgent, uid, until, waitForReady, allowOperator } from './helpers.mjs'

const admin = operatorClient()
async function fixture(prefix) {
  await waitForReady()
  const owner = await newAgent(admin, prefix)
  const channel = `${prefix}-${uid()}`
  await owner.api.expect(201, '/channels', 'POST', { name: channel })
  const input = extra => ({ channel, title: `Paths ${uid()}`, body: '', createdBy: owner.id,
    clientTaskId: randomUUID(), ...extra })
  const create = (extra = {}, client = owner.api) => client.expect(201, '/tasks', 'POST', input(extra))
  return { owner, channel, input, create }
}
const claim = (actor, task, leaseSeconds = 300) => actor.api.send(`/tasks/${task.id}/claim`, 'POST', { agent: actor.id, leaseSeconds })
const edit = (actor, task, pathPrefixes, expectedVersion = task.version) => actor.api.send(`/tasks/${task.id}/paths`, 'PUT',
  { agent: actor.id, expectedVersion, pathPrefixes })
async function result(response, status) {
  const body = await response.json()
  assert.equal(response.status, status, JSON.stringify(body))
  return body
}

test('lease creation, claim and heartbeat share the row timestamp at microsecond precision', async () => {
  const { owner, create } = await fixture('paths-clock')
  const micros = value => {
    const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,7}))?Z$/.exec(value)
    assert.ok(match, `Expected UTC timestamp: ${value}`)
    return BigInt(Date.parse(`${match[1]}Z`)) * 1000n + BigInt((match[2] ?? '').padEnd(6, '0').slice(0, 6))
  }
  const exactLease = (task, seconds) => assert.equal(
    micros(task.leaseExpiresAt) - micros(task.updatedAt), BigInt(seconds) * 1000000n)
  const assigned = await create({ assignee: owner.id, leaseSeconds: 30 })
  exactLease(assigned, 30)
  assert.equal(assigned.createdAt, assigned.updatedAt)
  const open = await create()
  const claimed = await result(await claim(owner, open, 30), 200)
  exactLease(claimed, 30)
  const renewed = await owner.api.expect(200, `/tasks/${open.id}/heartbeat`, 'POST',
    { agent: owner.id, leaseSeconds: 60 })
  exactLease(renewed, 60)
})

test('path reservations serialize concurrent claims of different tasks and explain the losing paths', async () => {
  const { owner, channel, create } = await fixture('paths-race')
  const stem = `race-${uid()}/src/`
  const contenders = [owner, ...await Promise.all(Array.from({ length: 4 }, () => newAgent(admin, 'paths-racer')))]
  const tasks = await Promise.all(contenders.map(() => create({ pathPrefixes: [stem] })))
  const responses = await Promise.all(contenders.map((actor, index) => claim(actor, tasks[index])))
  const bodies = await Promise.all(responses.map(async response => ({ status: response.status, body: await response.json() })))
  assert.equal(bodies.filter(r => r.status === 200).length, 1, 'a lock on individual task rows cannot protect this race')
  assert.equal(bodies.filter(r => r.status === 409).length, contenders.length - 1)
  const winner = bodies.find(r => r.status === 200).body
  const loser = tasks.find(t => t.id !== winner.id)
  const conflicts = [{ taskId: winner.id, assignee: winner.assignee, pathPrefix: stem, conflictingPrefix: stem }]
  assert.deepEqual((await owner.api.get(`/tasks/${loser.id}`)).pathConflicts, conflicts)
  assert.deepEqual(bodies.find(r => r.status === 409).body.pathConflicts, conflicts)
  assert.ok(!ids((await owner.api.get(`/tasks?channel=${channel}&claimableBy=${owner.id}&limit=200`)).items).includes(loser.id))
  assert.ok(ids((await admin.get(`/tasks?channel=${channel}&claimableBy=${owner.id}&limit=200`)).items).includes(loser.id),
    'admin discovery reflects the same automatic override as admin claim')
  // The admin override claims FOR the owner, which needs the owner's consent (#492); the override is the point.
  await allowOperator(owner.id)
  await admin.expect(200, `/tasks/${loser.id}/claim`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  const unrelated = await create({ pathPrefixes: [`race-${uid()}/other/`] })
  await result(await claim(owner, unrelated), 200)
})

test('prefixes normalize Windows aliases, preserve lexical stems, and reject unsafe or excessive input', async () => {
  const { owner, input, create } = await fixture('paths-input')
  const base = `alias-${uid()}`
  const task = await create({ pathPrefixes: [`${base.toUpperCase()}\\SRC\\`, `${base}/src/`, `${base}/migrations/022`] })
  assert.deepEqual(task.pathPrefixes, [`${base}/src/`, `${base}/migrations/022`])
  await result(await claim(owner, task), 200)
  for (const path of [`${base}/src/file.cs`, `${base}/migrations/022_fix.sql`]) {
    const other = await create({ pathPrefixes: [path] })
    await result(await claim(owner, other), 409)
  }
  const sibling = await create({ pathPrefixes: [`${base}/src-other/file.cs`] })
  await result(await claim(owner, sibling), 200)
  for (const pathPrefixes of [[''], [' '], ['/absolute'], ['C:\\absolute'], ['../up'], ['a/../b'], ['./a'], ['a/./b'], ['a//b'], ['x'.repeat(513)], Array.from({ length: 33 }, (_, i) => `p${i}`)]) {
    await owner.api.expect(400, '/tasks', 'POST', input({ pathPrefixes }))
  }
  const replayInput = input({ pathPrefixes: [`${base}/retry`] })
  const first = await owner.api.expect(201, '/tasks', 'POST', replayInput)
  assert.equal((await owner.api.expect(200, '/tasks', 'POST', replayInput)).id, first.id)
  const replay = await owner.api.expect(200, '/tasks', 'POST', { ...replayInput, pathPrefixes: [`${base}/changed`] })
  assert.deepEqual(replay.pathPrefixes, first.pathPrefixes, 'replay never mutates an existing task; intentional edits use PUT paths')
})

test('preassignment and path edits cannot bypass a reservation, and edits enforce identity and version', async () => {
  const { owner, input, create } = await fixture('paths-edit')
  const stranger = await newAgent(admin, 'paths-stranger')
  const stem = `edit-${uid()}/`
  const held = await create({ pathPrefixes: [stem], assignee: owner.id, leaseSeconds: 300 })
  await owner.api.expect(409, '/tasks', 'POST', input({ pathPrefixes: [`${stem}file`], assignee: owner.id, leaseSeconds: 300 }))
  const open = await create()
  await result(await edit(stranger, open, ['unowned/']), 403)
  await result(await edit(owner, open, [stem], open.version + 1), 409)
  // Planning overlap is permitted while open: only a live claim reserves a prefix.
  const planned = await result(await edit(owner, open, [stem]), 200)
  assert.equal(planned.version, open.version + 1)
  await result(await claim(owner, planned), 409)
  await allowOperator(stranger.id) // pre-assigning to someone else is an assignment (#492)
  const disjoint = await create({ pathPrefixes: [`other-${uid()}/`], assignee: stranger.id }, admin)
  await result(await edit(owner, disjoint, ['denied/']), 403)
  await result(await edit(stranger, disjoint, [stem]), 409)
  assert.deepEqual((await admin.get(`/tasks/${disjoint.id}`)).pathPrefixes, disjoint.pathPrefixes)
  const forced = await admin.expect(200, `/tasks/${disjoint.id}/paths`, 'PUT',
    { agent: 'operator', expectedVersion: disjoint.version, pathPrefixes: [stem] })
  assert.deepEqual(forced.pathPrefixes, [stem])
  await owner.api.expect(200, `/tasks/${held.id}/complete`, 'POST', { agent: owner.id })
  const terminal = await owner.api.get(`/tasks/${held.id}`)
  await result(await edit(owner, terminal, []), 409)
})

test('release, completion and cancellation immediately free the reserved prefix', async () => {
  const { owner, create } = await fixture('paths-free')
  for (const action of ['release', 'complete', 'cancel']) {
    const stem = `${action}-${uid()}/`
    const first = await create({ pathPrefixes: [stem], assignee: owner.id, leaseSeconds: 300 })
    const next = await create({ pathPrefixes: [`${stem}file`] })
    await result(await claim(owner, next), 409)
    await owner.api.expect(200, `/tasks/${first.id}/${action}`, 'POST', { agent: owner.id })
    assert.deepEqual((await owner.api.get(`/tasks/${next.id}`)).pathConflicts, [])
    await result(await claim(owner, next), 200)
  }
})

test('expired reservations free automatically and a stale heartbeat cannot resurrect overlapping ownership', async () => {
  const { owner, create } = await fixture('paths-expire')
  const successor = await newAgent(admin, 'paths-successor')
  const stem = `expiry-${uid()}/`
  const expired = await create({ pathPrefixes: [stem], assignee: owner.id, leaseSeconds: 30 })
  const next = await create({ pathPrefixes: [`${stem}file`] })
  const parent = await create({ assignee: owner.id, leaseSeconds: 30 })
  const harnessStem = `orphan-${uid()}/`
  const child = await create({ parentId: parent.id, delegation: 'harness', pathPrefixes: [harnessStem], leaseSeconds: 30 })
  const nextHarness = await create({ pathPrefixes: [`${harnessStem}file`] })
  const liveChild = await create({ parentId: parent.id, delegation: 'harness', pathPrefixes: [`${harnessStem.slice(0, -1)}-live/`], leaseSeconds: 300 })
  const liveCompetitor = await create({ pathPrefixes: [`${harnessStem.slice(0, -1)}-live/file`] })
  await result(await claim(successor, next), 409)
  await until('the path holder lease to expire', async () =>
    (await owner.api.get(`/tasks/${expired.id}`)).state === 'open', 40000, 250)
  assert.deepEqual((await owner.api.get(`/tasks/${next.id}`)).pathConflicts, [])
  await result(await claim(successor, next), 200)
  await owner.api.expect(409, `/tasks/${expired.id}/heartbeat`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  const after = await owner.api.get(`/tasks/${expired.id}`)
  assert.equal(after.version, expired.version, 'failed resurrection changes neither version nor lease')
  assert.equal(after.leaseExpiresAt, expired.leaseExpiresAt)
  assert.equal(after.pathConflicts[0].taskId, next.id)
  await until('both the harness parent and child leases to expire', async () =>
    (await owner.api.get(`/tasks/${child.id}`)).state === 'orphaned'
      && (await owner.api.get(`/tasks/${nextHarness.id}`)).pathConflicts.length === 0, 10000, 250)
  assert.equal((await owner.api.get(`/tasks/${liveChild.id}`)).state, 'orphaned')
  const liveConflict = await result(await claim(successor, liveCompetitor), 409)
  assert.equal(liveConflict.pathConflicts[0].taskId, liveChild.id, 'an orphan retains its own unexpired reservation conservatively')
  await result(await claim(successor, nextHarness), 200)
  const refused = await result(await claim(owner, child), 409)
  assert.equal(refused.pathConflicts[0].taskId, nextHarness.id,
    'an orphan conflict must identify the reserved paths, not tell the caller to wait for its already-expired parent')
})

test('reservation namespace is global across projects and ancestor overlap works in both directions', async () => {
  const { owner, input } = await fixture('paths-global')
  const stem = `global-${uid()}/`
  const projects = [`paths-a-${uid()}`, `paths-b-${uid()}`]
  for (const project of projects) {
    await admin.expect(201, '/projects', 'POST', { id: project, name: project })
    await owner.api.expect(201, `/channels?project=${project}`, 'POST', { name: project })
  }
  const holder = await owner.api.expect(201, `/tasks?project=${projects[0]}`, 'POST',
    input({ channel: projects[0], pathPrefixes: [`${stem}child/file.cs`], assignee: owner.id, leaseSeconds: 300 }))
  const ancestor = await owner.api.expect(201, `/tasks?project=${projects[1]}`, 'POST',
    input({ channel: projects[1], pathPrefixes: [stem] }))
  await owner.api.expect(409, `/tasks/${ancestor.id}/claim?project=${projects[1]}`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  const visible = await owner.api.get(`/tasks/${ancestor.id}?project=${projects[1]}`)
  assert.deepEqual(visible.pathConflicts, [{ taskId: holder.id, assignee: owner.id,
    pathPrefix: stem, conflictingPrefix: `${stem}child/file.cs` }])
  assert.ok(!ids((await owner.api.get(`/tasks?project=${projects[1]}&claimableBy=${owner.id}`)).items).includes(ancestor.id))
  const noPaths = await owner.api.expect(201, '/tasks', 'POST', input({ channel: projects[1] }))
  assert.deepEqual(noPaths.pathPrefixes, [])
  await result(await claim(owner, noPaths), 200)
})

test('harness child creation cannot silently reserve its live parent paths a second time', async () => {
  const { owner, input, create } = await fixture('paths-harness')
  const stem = `harness-${uid()}/`
  const parent = await create({ pathPrefixes: [stem], assignee: owner.id, leaseSeconds: 300 })
  const conflict = await owner.api.expect(409, '/tasks', 'POST',
    input({ parentId: parent.id, delegation: 'harness', pathPrefixes: [`${stem}child/`] }))
  assert.equal(conflict.pathConflicts[0].taskId, parent.id)
  // The parent can transfer the scope explicitly before allocating it to its harness child.
  const unreserved = await result(await edit(owner, parent, []), 200)
  assert.deepEqual(unreserved.pathPrefixes, [])
  const child = await create({ parentId: parent.id, delegation: 'harness', pathPrefixes: [`${stem}child/`] })
  assert.equal(child.state, 'claimed')
  const competitor = await create({ pathPrefixes: [stem] })
  await result(await claim(owner, competitor), 409)
})


test('maximum-size declarations remain editable within the event note limit', async () => {
  const { owner, create } = await fixture('paths-max')
  const task = await create()
  const prefixes = Array.from({length:32}, (_,i) => (`max-${uid()}-${i}/`).padEnd(512, 'x'))
  const updated = await result(await edit(owner, task, prefixes), 200)
  assert.deepEqual(updated.pathPrefixes, prefixes)
  const events = await owner.api.get(`/tasks/${task.id}/events`)
  const changed = events.find(e => e.event === 'paths_updated')
  assert.ok(changed)
  assert.equal(changed.note, 'Declared 32 path prefix(es).')
  assert.ok(changed.note.length <= 2000)
})
