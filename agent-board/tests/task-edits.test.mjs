// Editing a task's wording (#493). The failures this guards against are the quiet ones: an edit that
// loses the text it replaced, two edits that both land on one version, a correction that cannot be told
// apart from the original, and an edit that bumps the history without changing anything.
//
// Every assertion reads back rows THIS test created, in a channel of its own, so nothing here depends on
// what else the shared suite database holds.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin, newAgent, uid, until, waitForReady } from './helpers.mjs'

async function setup(prefix) {
  await waitForReady()
  const operator = admin()
  const owner = await newAgent(operator, prefix)
  const channel = `${prefix}-${uid()}`
  await owner.api.expect(201, '/channels', 'POST', { name: channel })
  const make = (extra = {}) => owner.api.expect(201, '/tasks', 'POST',
    { channel, title: 'Original title ' + uid(), body: 'Original body.', createdBy: owner.id, clientTaskId: randomUUID(), ...extra })
  return { operator, owner, channel, make }
}

/// THE ORIGINAL SURVIVES EVERY EDIT. Revision 1 is the creation text, the last revision is current, and
/// each one says who wrote it, in what task state, and why.
test('an edited task keeps every wording, the original first and readable', async () => {
  const { owner, make } = await setup('edits')
  const task = await make()
  const untouched = await owner.api.get(`/tasks/${task.id}/revisions`)
  assert.equal(untouched.length, 1, 'an unedited task answers with its own text as revision 1')
  assert.equal(untouched[0].revision, 1); assert.equal(untouched[0].isCurrent, true)
  assert.equal(untouched[0].state, 'open', 'and the state it was created in')
  assert.equal(task.revision, 1); assert.equal(task.editedAt, null)

  const v2 = await owner.api.expect(200, `/tasks/${task.id}/content`, 'PUT',
    { agent: owner.id, expectedVersion: task.version, title: 'Corrected title', note: 'the hash was wrong' })
  assert.equal(v2.title, 'Corrected title'); assert.equal(v2.body, 'Original body.', 'an omitted field keeps its text')
  assert.equal(v2.revision, 2); assert.equal(v2.editedBy, owner.id); assert.ok(v2.editedAt)
  assert.equal(v2.version, task.version + 1)

  const v3 = await owner.api.expect(200, `/tasks/${task.id}/content`, 'PUT',
    { agent: owner.id, expectedVersion: v2.version, body: 'Clarified body.' })
  assert.equal(v3.revision, 3); assert.equal(v3.title, 'Corrected title')

  const revisions = await owner.api.get(`/tasks/${task.id}/revisions`)
  assert.deepEqual(revisions.map(r => [r.revision, r.title, r.body, r.isCurrent]), [
    [1, task.title, 'Original body.', false],
    [2, 'Corrected title', 'Original body.', false],
    [3, 'Corrected title', 'Clarified body.', true],
  ])
  assert.equal(revisions[0].editedBy, owner.id, 'revision 1 is attributed to the creator')
  assert.equal(revisions[1].note, 'the hash was wrong')

  const edits = (await owner.api.get(`/tasks/${task.id}/events`)).filter(e => e.event === 'edited')
  assert.equal(edits.length, 2, 'one timeline event per real edit')
  assert.match(edits[0].note, /^Revision 2: title edited -- the hash was wrong$/)
  assert.match(edits[1].note, /^Revision 3: body edited\.$/)
  console.log('Verified: edits keep every wording; revision 1 is the original, attributed and readable after two edits.')
})

/// TWO EDITS CANNOT BOTH LAND ON ONE VERSION, and a stale version is refused rather than overwritten.
test('concurrent edits of one version produce exactly one revision', async () => {
  const { owner, make } = await setup('edits-race')
  const task = await make()
  const results = await Promise.all(['First', 'Second'].map(title =>
    owner.api.send(`/tasks/${task.id}/content`, 'PUT', { agent: owner.id, expectedVersion: task.version, title })))
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409])
  for (const r of results) await r.text()
  const revisions = await owner.api.get(`/tasks/${task.id}/revisions`)
  assert.equal(revisions.length, 2, 'the original and exactly one edit')
  await owner.api.expect(409, `/tasks/${task.id}/content`, 'PUT', { agent: owner.id, expectedVersion: task.version, title: 'Stale' })
  console.log('Verified: two edits of the same version yield one revision and one 409; a stale version is refused.')
})

/// AN EDIT THAT CHANGES NOTHING RECORDS NOTHING, so retries cannot inflate the history.
test('an edit that changes nothing leaves version, revision and history alone', async () => {
  const { owner, make } = await setup('edits-noop')
  const task = await make()
  const same = await owner.api.expect(200, `/tasks/${task.id}/content`, 'PUT',
    { agent: owner.id, expectedVersion: task.version, title: task.title, body: task.body })
  assert.equal(same.version, task.version); assert.equal(same.revision, 1)
  assert.equal((await owner.api.get(`/tasks/${task.id}/events`)).filter(e => e.event === 'edited').length, 0)
  console.log('Verified: an unchanged edit bumps neither version nor revision and logs no event.')
})

/// WHO MAY EDIT: the creator, the agent holding the claim, an admin -- and nobody else.
test('only the creator, the holder or an admin may edit a task', async () => {
  const { operator, owner, make } = await setup('edits-who')
  const holder = await newAgent(operator, 'edits-holder'), outsider = await newAgent(operator, 'edits-outsider')
  const task = await make()
  await outsider.api.expect(403, `/tasks/${task.id}/content`, 'PUT', { agent: outsider.id, expectedVersion: task.version, title: 'Nope' })
  const claimed = await holder.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 300 })
  const byHolder = await holder.api.expect(200, `/tasks/${task.id}/content`, 'PUT',
    { agent: holder.id, expectedVersion: claimed.version, body: 'Holder clarified the scope.' })
  const byAdmin = await operator.expect(200, `/tasks/${task.id}/content`, 'PUT',
    { agent: owner.id, expectedVersion: byHolder.version, title: 'Admin retitled' })
  assert.equal(byAdmin.revision, 3)
  console.log('Verified: an outsider gets 403; the claim holder and an admin may edit.')
})

/// A LAPSED CLAIM IS NOT AUTHORITY. Once its lease runs out the task reads as open to everyone, so the
/// claimant -- not the creator -- may no longer edit it, although the stored row still says claimed.
test('a claimant whose lease lapsed may no longer edit a task it did not create', async () => {
  const { operator, owner, make } = await setup('edits-lapsed')
  const holder = await newAgent(operator, 'edits-lapsed-holder')
  const task = await make()
  const claimed = await holder.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 30 })
  await until('the claimant lease to lapse', async () => (await owner.api.get(`/tasks/${task.id}`)).state === 'open', 40000, 250)
  const lapsed = await owner.api.get(`/tasks/${task.id}`)
  assert.equal(lapsed.storedState, 'claimed', 'the row still names the claimant, which is exactly the case under test')
  assert.equal(lapsed.assignee, holder.id)
  await holder.api.expect(403, `/tasks/${task.id}/content`, 'PUT',
    { agent: holder.id, expectedVersion: claimed.version, body: 'Edited after my lease ran out.' })
  const unchanged = await owner.api.get(`/tasks/${task.id}`)
  assert.equal(unchanged.version, claimed.version); assert.equal(unchanged.body, 'Original body.')
  const byCreator = await owner.api.expect(200, `/tasks/${task.id}/content`, 'PUT',
    { agent: owner.id, expectedVersion: claimed.version, body: 'The creator may still correct it.' })
  assert.equal(byCreator.revision, 2)
  console.log('Verified: a lapsed claimant gets 403 and changes nothing; the creator can still edit.')
})

/// A CLOSED TASK CAN BE CORRECTED, and the revision says it happened after closing.
test('a finished task can still be corrected, and the correction is marked as such', async () => {
  const { owner, make } = await setup('edits-closed')
  const task = await make({ assignee: owner.id, leaseSeconds: 300 })
  const done = await owner.api.expect(200, `/tasks/${task.id}/complete`, 'POST', { agent: owner.id, note: 'shipped' })
  const fixed = await owner.api.expect(200, `/tasks/${task.id}/content`, 'PUT',
    { agent: owner.id, expectedVersion: done.version, body: 'Original body, with the right commit hash.', note: 'post-closure fix' })
  assert.equal(fixed.state, 'done', 'editing text does not reopen the task')
  const revisions = await owner.api.get(`/tasks/${task.id}/revisions`)
  assert.equal(revisions[0].state, 'claimed', 'revision 1 records the state it was created in: pre-assigned, so claimed')
  assert.equal(revisions[1].state, 'done', 'and the correction records that the task was already done')
  console.log('Verified: a done task can be corrected without reopening; its revisions show creation as claimed and the fix as post-done.')
})

/// THE EDITED TEXT IS WHAT SEARCH FINDS, because search is a generated column of title and body.
test('search finds a task by its edited wording', async () => {
  const { owner, make } = await setup('edits-search')
  const task = await make()
  const word = 'zq' + uid().replace(/[^a-z]/g, 'x')
  await owner.api.expect(200, `/tasks/${task.id}/content`, 'PUT', { agent: owner.id, expectedVersion: task.version, body: `Now mentions ${word}.` })
  const found = await owner.api.get('/search?q=' + word)
  const tasks = found.groups.find(g => g.kind === 'task')
  assert.ok(tasks?.items.some(i => Number(i.target) === task.id), 'the edited task is found by a word only its new body contains')
  console.log('Verified: search finds a task by text added in an edit.')
})

test('edits are validated like creation, and a missing task is 404', async () => {
  const { owner, make } = await setup('edits-bad')
  const task = await make()
  const at = { agent: owner.id, expectedVersion: task.version }
  await owner.api.expect(400, `/tasks/${task.id}/content`, 'PUT', at)
  await owner.api.expect(400, `/tasks/${task.id}/content`, 'PUT', { ...at, title: '   ' })
  await owner.api.expect(400, `/tasks/${task.id}/content`, 'PUT', { ...at, title: 'x'.repeat(201) })
  await owner.api.expect(404, '/tasks/999999999/content', 'PUT', { ...at, title: 'Ghost' })
  await owner.api.expect(404, '/tasks/999999999/revisions')
  console.log('Verified: an empty edit, a blank or overlong title get 400; an unknown task gets 404 for edit and revisions.')
})
