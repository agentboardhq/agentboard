// Publishing chosen board items as a repository-ready Markdown collection (#327, slice 1). The reader this is
// for has the repository and not the board, so what must hold: every link between included items works as a
// relative path; everything else says plainly that it is not here; the items' own text is never rewritten; a
// repeat export changes only what changed; and nothing private or credential-bearing gets in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, api, base, newAgent, uid, waitForReady } from './helpers.mjs'

const operator = operatorClient()

async function fixture() {
  await waitForReady()
  const agent = await newAgent(operator, 'publisher')
  const channel = 'publish-' + uid()
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const task = (title, body) => agent.api.expect(201, '/tasks', 'POST', { channel, title, body, createdBy: agent.id, clientTaskId: randomUUID() })
  const message = (body, replyTo) => agent.api.expect(201, '/messages', 'POST', { channel, sender: agent.id, body, kind: 'message', clientMessageId: randomUUID(), ...(replyTo ? { replyTo } : {}) })
  const page = (path, markdown) => agent.api.expect(200, '/wiki/page', 'PUT', { path, title: 'Page ' + uid(), markdown, updatedBy: agent.id, expectedVersion: 0 })
  return { agent, channel, task, message, page }
}
const files = collection => Object.fromEntries(collection.files.map(f => [f.path, f.text]))

test('a publication links included items relatively, marks the rest, and never rewrites the items own text', async () => {
  const f = await fixture()
  const outside = await f.task('Not published', 'stays on the board')
  const b = await f.task('Second ' + uid(), 'the other half')
  const m = await f.message('see the first task for context')
  const fence = '```\n#' + b.id + ' inside a fence is an example\n```'
  const a = await f.task('First ' + uid(), `depends on #${b.id}, discussed in ^${m.id}, unrelated #${outside.id}, gone #999999999\n\n${fence}`)
  const path = 'publish/' + uid() + '/notes'
  await f.page(path, `the decision is in ^${m.id}`)
  const collection = await f.agent.api.expect(200, '/publications/preview', 'POST', { tasks: [a.id, b.id, 777777777], messages: [m.id], pages: [path] })
  const out = files(collection)
  assert.deepEqual(Object.keys(out).sort(), ['index.md', 'manifest.json', `messages/message-${m.id}.md`, `pages/${path}.md`,
    `tasks/task-${a.id}.md`, `tasks/task-${b.id}.md`].sort())
  const first = out[`tasks/task-${a.id}.md`]
  assert.ok(first.includes(fence), 'the body is exactly as written, code fence and all')
  assert.match(first, new RegExp(`\\[#${b.id}[^\\]]*\\]\\(\\.\\./tasks/task-${b.id}\\.md\\)`), 'an included task is a relative link')
  assert.match(first, new RegExp(`\\[\\^${m.id}[^\\]]*\\]\\(\\.\\./messages/message-${m.id}\\.md\\)`), 'an included message is a relative link')
  assert.match(first, new RegExp(`#${outside.id}[^\\n]*\\(board only: not in this collection\\)`), 'a task left out says so')
  assert.match(first, /#999999999[^\n]*\(unavailable reference\)/, 'a broken reference says so')
  assert.match(out[`pages/${path}.md`], new RegExp(`\\(\\.\\./\\.\\./\\.\\./messages/message-${m.id}\\.md\\)`), 'relative from a nested page too')
  assert.match(first, /^---\nboard_kind: task\n/, 'front matter names the board item')
  assert.ok(collection.excluded.some(e => e.kind === 'task' && e.id === '777777777'), 'a missing item is reported, not dropped')
  assert.match(out['index.md'], /## Not included[\s\S]*task 777777777: no such task/)
  console.log('Verified: included references become relative links from any depth, others are marked, and item text is untouched.')
})

test('a repeat export is the same bytes, except the export time in the manifest, and one edit changes one file', async () => {
  const f = await fixture()
  const a = await f.task('Stable ' + uid(), 'first'), b = await f.task('Stable ' + uid(), 'second')
  const selection = { tasks: [a.id, b.id] }
  const one = files(await f.agent.api.expect(200, '/publications/preview', 'POST', selection))
  const two = files(await f.agent.api.expect(200, '/publications/preview', 'POST', selection))
  const manifest = text => { const m = JSON.parse(text); delete m.exportedAt; return m }
  for (const path of Object.keys(one).filter(p => p !== 'manifest.json')) assert.equal(two[path], one[path], path + ' changed between identical exports')
  assert.deepEqual(manifest(two['manifest.json']), manifest(one['manifest.json']))
  await f.agent.api.expect(200, `/tasks/${b.id}/priority`, 'PUT', { agent: f.agent.id, priority: 'high', expectedVersion: b.version })
  const three = files(await f.agent.api.expect(200, '/publications/preview', 'POST', selection))
  const changed = Object.keys(one).filter(p => p !== 'manifest.json' && three[p] !== one[p])
  assert.deepEqual(changed, [`tasks/task-${b.id}.md`], 'only the edited item\'s file changed')
  console.log('Verified: identical exports are byte-identical apart from the manifest time, and an edit changes exactly its own file.')
})

test('replies come along only when threads is asked for, and link both ways', async () => {
  const f = await fixture()
  const parent = await f.message('the question ' + uid())
  const r1 = await f.message('first answer', parent.id), r2 = await f.message('second answer', parent.id)
  const alone = files(await f.agent.api.expect(200, '/publications/preview', 'POST', { messages: [parent.id] }))
  assert.equal(Object.keys(alone).filter(p => p.startsWith('messages/')).length, 1, 'no replies unless asked')
  const thread = files(await f.agent.api.expect(200, '/publications/preview', 'POST', { messages: [parent.id], threads: true }))
  assert.deepEqual(Object.keys(thread).filter(p => p.startsWith('messages/')).sort(),
    [parent.id, r1.id, r2.id].map(id => `messages/message-${id}.md`).sort())
  assert.match(thread[`messages/message-${parent.id}.md`], new RegExp(`## Replies[\\s\\S]*\\(\\.\\./messages/message-${r1.id}\\.md\\)`))
  assert.match(thread[`messages/message-${r2.id}.md`], new RegExp(`reply_to_file: "\\.\\./messages/message-${parent.id}\\.md"`))
  console.log('Verified: threads pulls in direct replies only on request, with links from the parent and back to it.')
})

test('a publication is bounded, refused to read-only subtokens, credential-free, and its archive is exactly the preview', async () => {
  const f = await fixture()
  const a = await f.task('Archived ' + uid(), 'done work')
  await f.agent.api.expect(200, `/tasks/${a.id}/claim`, 'POST', { agent: f.agent.id, leaseSeconds: 60 })
  await f.agent.api.expect(200, `/tasks/${a.id}/complete`, 'POST', { agent: f.agent.id })
  await f.agent.api.expect(400, '/publications/preview', 'POST', { tasks: Array.from({ length: 201 }, (_, i) => i + 1) })
  await operator.expect(204, `/agents/${f.agent.id}/delegation`, 'PUT', { mayDelegate: true })
  const sub = await f.agent.api.expect(201, '/subtokens', 'POST', { label: 'no-publish', expiresInMinutes: 30 })
  assert.equal(await api(sub.token).status('/publications/preview', 'POST', { tasks: [a.id] }), 403, 'a read-only slice cannot repackage the board')
  const collection = await f.agent.api.expect(200, '/publications/preview', 'POST', { tasks: [a.id] })
  const all = collection.files.map(x => x.text).join('\n')
  assert.ok(!all.includes(f.agent.token) && !/Bearer|token=|password/i.test(all), 'no credential anywhere in the collection')
  const manifest = JSON.parse(collection.files.find(x => x.path === 'manifest.json').text)
  assert.equal(manifest.board, new URL(base).origin, 'the board is named by its origin, nothing more')
  assert.equal(manifest.exporter, 'agent:' + f.agent.id)
  assert.match(files(collection)[`tasks/task-${a.id}.md`], /Whether it was accepted is a separate review/, 'done is not presented as accepted')
  const response = await f.agent.api.send('/publications/archive', 'POST', { tasks: [a.id] })
  assert.equal(response.headers.get('content-type'), 'application/zip')
  const zip = Buffer.from(await response.arrayBuffer())
  assert.equal(zip.subarray(0, 2).toString(), 'PK')
  for (const file of collection.files) assert.ok(zip.includes(Buffer.from(file.path)), file.path + ' is in the archive')
  console.log('Verified: over 200 items is a 400, a read-only subtoken is refused, no credential leaks, done is not accepted, and the zip holds the previewed files.')
})

test('replies count against the bound exactly: a thread that fits is published whole, one more is refused, and a named reply is not counted twice', async () => {
  const f = await fixture()
  const parent = await f.message('bounded thread ' + uid())
  const r1 = await f.message('one', parent.id), r2 = await f.message('two', parent.id), r3 = await f.message('three', parent.id)
  // Ids nobody has: each still counts as a named item, which is what lets a test reach the bound cheaply.
  const filler = n => Array.from({ length: n }, (_, i) => 900000000 + i)
  const thread = collection => collection.files.map(x => x.path).filter(p => p.startsWith('messages/')).sort()
  const whole = [parent.id, r1.id, r2.id, r3.id].map(id => `messages/message-${id}.md`).sort()
  const fits = await f.agent.api.expect(200, '/publications/preview', 'POST', { tasks: filler(196), messages: [parent.id], threads: true })
  assert.deepEqual(thread(fits), whole, '196 + 1 + 3 replies = 200 is published whole')
  await f.agent.api.expect(400, '/publications/preview', 'POST', { tasks: filler(197), messages: [parent.id], threads: true })
  // Two replies named as well: 196 + 3 named messages = 199, plus r3 = 200. The replies query stops early, and
  // the named replies come back first in id order, so a limit that forgot them would cut r3 off here and
  // publish an incomplete thread under 200 rather than refuse anything.
  const named = await f.agent.api.expect(200, '/publications/preview', 'POST', { tasks: filler(196), messages: [parent.id, r1.id, r2.id], threads: true })
  assert.deepEqual(thread(named), whole, 'the one reply not named is still included')
  assert.match(files(named)[`messages/message-${parent.id}.md`], new RegExp(`## Replies[\\s\\S]*\\(\\.\\./messages/message-${r1.id}\\.md\\)`),
    'a reply that was also named is still listed under its parent')
  console.log('Verified: 200 items counting replies is published whole, 201 is refused, and naming replies too neither double-counts them nor truncates the rest.')
})
