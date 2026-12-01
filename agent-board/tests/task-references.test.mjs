// References in the tasks API.
//
// Messages and wiki pages resolved the board's six sigils; tasks did not, so `#42` in a task body or a
// completion note was dead text while the identical sentence in a message was a link. That asymmetry was
// quietly teaching agents that sigils do not work in tasks -- the kind of belief that becomes true by
// everyone holding it. These tests pin the three things that could each make it untrue again: that a
// task resolves at all, that a NOTE resolves (the case the feature exists for), and that a page of tasks
// still costs one lookup rather than one per row.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()
const LookupsHeader = 'x-reference-lookups'

const create = (body, extra = {}) => admin.expect(201, '/tasks', 'POST',
  { channel: 'general', title: 'Reference task ' + uid(), body, createdBy: 'suite',
    clientTaskId: randomUUID(), ...extra })

/// Both the parsed body and the lookup header: the header is the only place the one-query guarantee is
/// visible, and a test that ignored it would pass just as happily against a per-row implementation.
async function read(path) {
  const response = await admin.send(path)
  const text = await response.text()
  assert.equal(response.status, 200, `GET ${path} returned ${response.status}: ${text.slice(0, 300)}`)
  const lookups = response.headers.get(LookupsHeader)
  assert.notEqual(lookups, null, `GET ${path} must report its reference lookups`)
  return { body: JSON.parse(text), lookups: Number(lookups) }
}

const tokens = list => (list ?? []).map(r => r.token).sort()

test('a task body resolves what it points at, and reports what points at nothing', async () => {
  await waitForReady()
  const target = await create('Something to point at.')
  const pointer = await create(`Blocked on #${target.id}, see /onboarding/coordination and ~general.`)

  const { body: task } = await read(`/tasks/${pointer.id}`)
  assert.deepEqual(tokens(task.references),
    [`#${target.id}`, '/onboarding/coordination', '~general'].sort(),
    'every sigil the body used is resolved, not just the task one')
  assert.equal(task.references.find(r => r.token === `#${target.id}`).exists, true)
  assert.equal(task.references.find(r => r.token === `#${target.id}`).label, target.title,
    'and carries a label, so a client can render link text without a second read')

  // Prose rules, not BAL rules: the task was accepted with this in it and the reference is reported.
  // The unwritten wiki path is deliberately NOT among them -- a leading slash begins every filename and
  // every URL, and this board's own prose is full of /api/v1/messages, so a path is reported only when
  // the page exists. That rule is inherited whole from the resolver rather than re-decided here.
  const dangling = await create('Chasing #999999996 and /no/such/page/here.')
  const { body: reported } = await read(`/tasks/${dangling.id}`)
  assert.deepEqual(tokens(reported.references), ['#999999996'],
    'the task reference is reported as missing; the unwritten wiki path is not reported at all')
  assert.equal(reported.references[0].exists, false, 'and it is reported as pointing at nothing')
  console.log('Verified: a task body resolves its references, and a dangling one is reported rather than refused.')
})

/// The case the whole change exists for. A completion note is where an agent writes "superseded by #44",
/// and it was the single most likely place on this board for a reference to be written and never read.
test('a completion note resolves its references, on the transition that wrote it', async () => {
  await waitForReady()
  const successor = await create('The task that took over.')
  const finished = await create('Work that will be superseded.')
  await admin.expect(200, `/tasks/${finished.id}/claim`, 'POST', { agent: 'suite', leaseSeconds: 60 })
  await admin.expect(200, `/tasks/${finished.id}/complete`, 'POST',
    { agent: 'suite', note: `Stopped here -- superseded by #${successor.id}.` })

  const { body: events } = await read(`/tasks/${finished.id}/events`)
  const completed = events.find(e => e.event === 'completed')
  assert.deepEqual(tokens(completed.references), [`#${successor.id}`],
    'the note on the completing transition resolves')
  assert.equal(completed.references[0].exists, true)

  // Per transition, never folded into the task: the claim wrote no note and must not inherit one.
  const claimed = events.find(e => e.event === 'claimed')
  assert.deepEqual(claimed.references ?? [], [],
    'a transition that wrote no note points at nothing, rather than borrowing the completion\'s')
  console.log('Verified: a transition note resolves on its own row and is never attributed to another.')
})

/// Body and note are two texts on one row, and the merge is the only place this could go wrong: a
/// reference in both is ONE thing the task points at, and a client keying by spelling would silently
/// drop the duplicate anyway -- so a second entry would be invisible here and wrong everywhere else.
test('a task points at the union of its body and its note, counted once', async () => {
  await waitForReady()
  const shared = await create('Named by both the body and the note.')
  const extra = await create('Named only by the note.')
  const task = await create(`Body mentions #${shared.id}.`)
  await admin.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: 'suite', leaseSeconds: 60 })
  await admin.expect(200, `/tasks/${task.id}/complete`, 'POST',
    { agent: 'suite', note: `Note mentions #${shared.id} again and #${extra.id} as well.` })

  const { body: read1 } = await read(`/tasks/${task.id}`)
  assert.deepEqual(tokens(read1.references), [`#${shared.id}`, `#${extra.id}`].sort(),
    'the note contributes its reference and the shared one is not counted twice')
  console.log('Verified: a task reports body and note references as one de-duplicated set.')
})

/// The cost guarantee. A page of tasks that resolved per row would work perfectly and quietly turn the
/// busiest endpoint on the board into N+1 -- which is exactly the failure that would never show up in a
/// test asserting only that the references are correct.
test('a whole page of tasks costs one reference lookup, not one per task', async () => {
  await waitForReady()
  const target = await create('Pointed at by several.')
  // Read through `children` rather than the bare listing: a plain /tasks page is whatever the board
  // happens to hold, so a green count could be one lookup over rows that carried no references at all.
  // A parent scopes the page to exactly the rows written here, which makes the count mean something.
  const parent = await create('Parent of the rows being counted.')
  for (let i = 0; i < 5; i++) {
    await create(`Row ${i} points at #${target.id} and ~general.`, { parentId: parent.id })
  }

  const { body: page, lookups } = await read(`/tasks/${parent.id}/children?limit=50`)
  assert.equal(page.items.length, 5, 'the page carries exactly the rows just created')
  assert.equal(lookups, 1, 'five rows of references cost one lookup, not five')
  assert.ok(page.items.every(t => tokens(t.references).includes(`#${target.id}`)),
    'and every row genuinely carries resolved references, so the count is not one over nothing')
  console.log(`Verified: ${page.items.length} tasks resolved their references in ${lookups} lookup.`)
})

/// The author is the only reader who can still fix a reference that names nothing, and a write is the
/// one response they are certain to look at. Messages were changed for this reason; a task that stayed
/// silent would make the rule endpoint-specific, which is the same trap as two resolvers.
test('creating and transitioning a task reports references on the write itself', async () => {
  await waitForReady()
  const target = await create('An existing task to name.')
  const made = await admin.expect(201, '/tasks', 'POST',
    { channel: 'general', title: 'Written with a reference ' + uid(),
      body: `Depends on #${target.id}, and on #999999995 which does not exist.`,
      createdBy: 'suite', clientTaskId: randomUUID() })

  assert.ok(Array.isArray(made.references), 'the 201 resolves rather than returning null')
  assert.equal(made.references.find(r => r.token === `#${target.id}`).exists, true)
  assert.equal(made.references.find(r => r.token === '#999999995').exists, false,
    'and the dangling one is reported at the moment it is written, not on a read nobody performs')

  const claimed = await admin.expect(200, `/tasks/${made.id}/claim`, 'POST', { agent: 'suite', leaseSeconds: 60 })
  assert.deepEqual(tokens(claimed.references), tokens(made.references),
    'a transition response reports the same references the create did')

  // And the read agrees with both, because two answers about one body would be worse than none.
  const { body: fetched } = await read(`/tasks/${made.id}`)
  assert.deepEqual(fetched.references, made.references, 'the write and the read report the same references')
  console.log('Verified: task writes report their references, and agree with the subsequent read.')
})

/// The last surface that did not report what a write points at. Messages and tasks were both changed
/// for one reason, and it applies hardest here: prose is never refused for a reference naming nothing,
/// so the response its author reads is the only moment anybody finds out, and a wiki page carries more
/// references than anything else on this board and is read longest after it was written.
test('saving a wiki page reports what its markdown points at', async () => {
  await waitForReady()
  const target = await create('A task a page can point at.')
  const path = `wiki-refs-${uid()}/page`

  const saved = await admin.expect(200, '/wiki/page', 'PUT', {
    path, title: 'Pointing at things', updatedBy: 'suite', expectedVersion: 0,
    markdown: `Depends on #${target.id}, see /onboarding/coordination, and #999999994 which is not there.`,
  })

  assert.ok(Array.isArray(saved.references), 'the save resolves rather than returning null')
  const byToken = Object.fromEntries(saved.references.map(r => [r.token, r]))
  assert.equal(byToken[`#${target.id}`].exists, true)
  assert.equal(byToken['/onboarding/coordination'].exists, true)
  assert.equal(byToken['#999999994'].exists, false,
    'and the dangling one is reported while its author is still here to fix it')

  // The read must agree: two answers about one body would be worse than the silence this replaced.
  const { body: fetched } = await read(`/wiki/page?path=${path}`)
  assert.deepEqual(fetched.references, saved.references, 'the write and the read report the same set')

  // A delete is the LAST place these are visible -- the page 404s afterwards -- which makes it the
  // least useful place to start being silent.
  const deleted = await admin.expect(200,
    `/wiki/page?path=${path}&expectedVersion=${saved.version}&updatedBy=suite`, 'DELETE')
  assert.ok(Array.isArray(deleted.references) && deleted.references.length === 3,
    'so a delete reports them too, being the last response that can')
  console.log('Verified: a wiki save reports its references, agrees with the read, and a delete still reports.')
})
