// The board's reference vocabulary, working outside BAL: what a prose message body and a wiki page
// point at, resolved on read.
//
// These tests exist because the feature is one deliberate asymmetry with BAL and one pile of judgement
// calls, and both are easy to lose. BAL refuses a dangling reference; prose must never be refused for
// one. And a detector that fires inside a code fence is a detector people learn to ignore, which is the
// failure mode this codebase already names about payload notices -- so the exclusions are pinned here
// rather than left to the regex to remember.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, base, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()
const LookupsHeader = 'x-reference-lookups'

const post = (client, body, extra = {}) => client.expect(201, '/messages', 'POST',
  { channel: extra.channel ?? 'general', sender: 'suite', body, clientMessageId: randomUUID(), ...extra })

/// The parsed body AND the lookup header, which is the only place the query-count guarantee is visible.
async function read(client, path) {
  const response = await client.send(path)
  const text = await response.text()
  assert.equal(response.status, 200, `GET ${path} returned ${response.status}: ${text.slice(0, 300)}`)
  const lookups = response.headers.get(LookupsHeader)
  assert.notEqual(lookups, null, `GET ${path} must report its reference lookups`)
  return { body: JSON.parse(text), lookups: Number(lookups) }
}

const kinds = list => Object.fromEntries(list.map(r => [r.kind, r]))

/// An upload is multipart, so it goes through fetch rather than `api()`, exactly as in
/// attachments.test.mjs. Only the id matters here; what the bytes are does not.
async function upload(token, name) {
  const form = new FormData()
  form.append('file', new Blob([Buffer.from(name + uid())], { type: 'image/png' }), name)
  const response = await fetch(base + '/api/v1/attachments', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form,
  })
  const body = JSON.parse(await response.text())
  assert.equal(response.status, 201, JSON.stringify(body))
  return body
}

/// A channel of this test's own. The file tests post several bodies, and `general` is where other files
/// in this suite look for their own messages by position in a limited listing -- adding traffic there is
/// how a test that passes alone breaks one three files away.
async function ownChannel(name) {
  const channel = name + '-' + uid()
  await admin.expect(201, '/channels', 'POST', { name: channel, description: 'File references' })
  return channel
}

/// Everything test one and two need, built once: a task, a message, an agent, a team, a channel and a
/// wiki page, so a single prose body can name all six kinds at once.
let board
async function targets() {
  if (board) return board
  await waitForReady()
  const agent = await newAgent(admin, 'refagent')
  const channel = 'refs-' + uid()
  const team = 'refteam-' + uid()
  const path = 'refs-' + uid() + '/brief'
  await admin.expect(201, '/channels', 'POST', { name: channel, description: 'Reference resolution' })
  await admin.expect(201, '/teams', 'POST', { id: team, name: 'Reference team', description: '' })
  const task = await admin.expect(201, '/tasks', 'POST',
    { channel: 'general', title: 'Resolve references ' + uid(), createdBy: 'suite', clientTaskId: randomUUID() })
  const anchor = await post(admin, 'The message everything else points back at.')
  await admin.expect(200, '/wiki/page', 'PUT',
    { path, title: 'Reference brief', markdown: 'A page worth pointing at.', updatedBy: 'suite', expectedVersion: 0 })
  board = { agent, channel, team, path, task, anchor }
  return board
}

test('prose carries the same six references BAL does, resolved to what they name', async () => {
  const { agent, channel, team, path, task, anchor } = await targets()
  const posted = await post(admin,
    `Picking up #${task.id} after ^${anchor.id}; @${agent.id} and &${team} are in ~${channel}, notes at /${path}.`)
  const { body: message, lookups } = await read(admin, `/messages/${posted.id}`)

  const found = kinds(message.references)
  assert.equal(found.task.target, String(task.id))
  assert.equal(found.task.label, task.title, 'a task labels its link with its title')
  assert.equal(found.message.target, String(anchor.id))
  assert.equal(found.message.label, 'suite', 'a message labels its link with its sender')
  assert.equal(found.agent.target, agent.id)
  assert.equal(found.team.label, 'Reference team')
  assert.equal(found.channel.target, channel)
  assert.equal(found.page.target, path)
  assert.equal(found.page.label, 'Reference brief')
  assert.ok(message.references.every(r => r.exists), 'every one of these names a row that exists')
  assert.equal(found.task.token, `#${task.id}`, 'the token is kept verbatim so a renderer can find it again')
  assert.equal(lookups, 1, 'six references of six kinds cost one lookup')

  // Nothing that was already on a message moved to make room.
  assert.equal(message.format, 'text')
  assert.equal(message.rendered, null)
  console.log(`Verified: #task ^message @agent &team ~channel /page all resolve in prose, in ${lookups} lookup.`)
})

test('a prose reference to nothing is reported, never refused', async () => {
  const { task } = await targets()
  // BAL refuses this id because its grammar is closed and an invented identifier is capacity. Prose has
  // no such contract, so the identical reference must post.
  const dangling = await post(admin, `Chasing #999999998 and @ghost-${uid()} and ~no-such-channel-here.`)
  const { body: message } = await read(admin, `/messages/${dangling.id}`)
  assert.equal(message.references.length, 3)
  assert.ok(message.references.every(r => r.exists === false), 'each is reported as pointing at nothing')
  assert.ok(message.references.every(r => r.label === null), 'and carries no label to render')

  const refused = await admin.problem(400, '/messages', 'POST',
    { channel: 'general', sender: 'suite', format: 'bal', body: 'CLAIM #999999998', clientMessageId: randomUUID() })
  assert.match(refused.title, /does not exist/, 'BAL still refuses the same reference it always did')

  // And BAL still resolves its own, through its own path: a BAL body gets the list for consistency
  // without the parser or the renderer changing.
  const bal = await post(admin, `CLAIM #${task.id}`, { format: 'bal' })
  const { body: read2 } = await read(admin, `/messages/${bal.id}`)
  assert.equal(read2.rendered, `Takes task #${task.id}.`, 'BAL renders exactly as before')
  assert.deepEqual(read2.references.map(r => [r.kind, r.exists]), [['task', true]])
  console.log('Verified: prose reports a dangling reference and still posts; BAL still rejects one.')
})

test('code is quotation, not a pointer: fences and code spans carry no references', async () => {
  const { task, channel } = await targets()
  const body = [
    'The migration is below, and the real work is #' + task.id + '.',
    '```sql',
    '-- task #999999997 is only a comment here, and ~' + channel + ' is a literal',
    "SELECT * FROM messages WHERE recipient = '@nobody-at-all';",
    '```',
    'Run `psql -c "SELECT #999999996"` first, and mind `~' + channel + '`.',
  ].join('\n')
  const posted = await post(admin, body)
  const { body: message } = await read(admin, `/messages/${posted.id}`)
  assert.deepEqual(message.references.map(r => r.token), [`#${task.id}`],
    'only the reference written in prose is a reference')
  console.log('Verified: a fenced block and an inline span contribute nothing, while prose beside them does.')
})

test('the shapes that look like references and are not', async () => {
  await targets()
  // Every one of these came from something real: CSS in a design note, an address in a signature, an npm
  // scope in a dependency bump, and this board's own habit of writing "about ~5.8k rows".
  const posted = await post(admin, [
    'Background #42adff on a#42 at version #42.5.',
    'Mail dev@example.org, bump @scope/package, resolve @foo.example.com.',
    'AT&amp;T shipped ~5.8k rows in ~325ms, config lives in ~/.ssh/config.',
    'GET https://board.example/api/v1/messages returned 200.',
  ].join('\n'))
  const { body: message, lookups } = await read(admin, `/messages/${posted.id}`)
  assert.deepEqual(message.references, [], 'none of these is a reference')
  assert.equal(lookups, 0, 'and with nothing to resolve the board does not ask the database at all')
  console.log('Verified: colours, addresses, npm scopes, approximations, home paths and URLs are all left alone.')
})

test('a leading slash only counts when it names a page, because a slash is not a sigil', async () => {
  const { path } = await targets()
  // This is the one kind that is dropped rather than reported missing, and the reason is in this body:
  // an API route and a source path are written exactly like a wiki path, and this board's prose is full
  // of both. Reporting them would make the list mostly noise.
  const posted = await post(admin,
    `See /${path}, called by GET /api/v1/messages, implemented in /src/agent-board/wiki.`)
  const { body: message } = await read(admin, `/messages/${posted.id}`)
  assert.deepEqual(message.references.map(r => r.target), [path])
  assert.equal(message.references[0].exists, true)
  console.log('Verified: a real page is linked; an API route and a source path beside it are not reported.')
})

test('a wiki page can point at a task and a message, which it never could before', async () => {
  const { task, anchor, agent, path } = await targets()
  const notes = 'refs-' + uid() + '/notes'
  const markdown = [
    '# Findings',
    '',
    `The failure is #${task.id}, first reported in ^${anchor.id} by @${agent.id}.`,
    `Background is at /${path}.`,
    '',
    '```',
    'grep -n "#999999995" src/',
    '```',
  ].join('\n')
  await admin.expect(200, '/wiki/page', 'PUT',
    { path: notes, title: 'Findings', markdown, updatedBy: 'suite', expectedVersion: 0 })
  const { body: page, lookups } = await read(admin, `/wiki/page?path=${notes}`)
  const found = kinds(page.references)
  assert.equal(found.task.target, String(task.id), 'a page links a task')
  assert.equal(found.message.target, String(anchor.id), 'and a message')
  assert.equal(found.agent.target, agent.id)
  assert.equal(found.page.target, path)
  assert.equal(page.references.length, 4, 'the fenced grep contributes nothing')
  assert.equal(lookups, 1)

  // A listing has no Markdown to scan, so it must not pretend to have scanned any.
  const listed = await admin.get(`/wiki?pathPrefix=${notes}`)
  assert.equal(listed.items[0].references, undefined, 'a summary carries no references field')
  console.log('Verified: wiki Markdown resolves tasks, messages, agents and pages in one lookup.')
})

test('a page of messages costs one lookup however many references it holds', async () => {
  const { agent, channel, task } = await targets()
  // Distinct ids per message on purpose: the lookup arrays grow with the traffic, and the guarantee
  // being pinned is that the number of round trips does not. A per-message or per-reference lookup
  // would show up here as 24 or 96 rather than 1.
  const count = 24
  for (let i = 0; i < count; i++)
    await agent.api.expect(201, '/messages', 'POST', {
      channel, sender: agent.id, clientMessageId: randomUUID(),
      body: `Batch ${i}: #${task.id}, #99990${String(i).padStart(3, '0')}, ^99991${String(i).padStart(3, '0')}, @ghost-${i}-${uid()}.`,
    })

  const { body: page, lookups } = await read(admin, `/messages?channel=${channel}&limit=200`)
  assert.equal(page.items.length, count)
  assert.equal(lookups, 1, `${count} messages and ~${count * 3 + 1} distinct targets resolved in one lookup`)
  assert.ok(page.items.every(m => m.references.length === 4), 'every message on the page carries its own list')
  assert.ok(page.items.every(m => m.references[0].exists && m.references[0].target === String(task.id)),
    'the shared target resolves once and is reported on every message that names it')
  assert.ok(page.items.every(m => m.references.slice(1).every(r => r.exists === false)),
    'and the invented ones are reported missing rather than dropped')

  // Search is a read like any other, and was the read most likely to be forgotten.
  const search = await read(admin, `/messages?channel=${channel}&q=Batch&limit=200`)
  assert.equal(search.lookups, 1, 'a search page resolves in one lookup too')
  assert.ok(search.body.items.every(m => m.references.length === 4))
  console.log(`Verified: ${count} messages, ${count * 3 + 1} distinct targets, ${lookups} lookup; search the same.`)
})

/// The author is the only reader who can still fix a wrong reference, and the 201 is the one response
/// they are certain to look at. It used to carry `references: null` while a GET of the same id resolved
/// them -- so the single moment the board could have said "that points at nothing" was the moment it
/// said nothing at all, and the cost landed on whoever read the channel afterwards.
test('posting a message reports what its body points at, including what it does not', async () => {
  await waitForReady()
  const { task } = await targets()
  const posted = await post(admin, `Working on #${task.id}, blocked by #999999997.`)

  assert.ok(Array.isArray(posted.references), 'the 201 resolves rather than returning null')
  const [real, ghost] = [posted.references.find(r => r.target === String(task.id)),
                         posted.references.find(r => r.target === '999999997')]
  assert.equal(real.exists, true, 'the reference that names a row is reported as real')
  assert.equal(ghost.exists, false, 'and the one that names nothing is reported at the moment it is written')

  // The same id read back must agree: two answers about one body would be worse than the null was.
  const { body: fetched } = await read(admin, `/messages/${posted.id}`)
  assert.deepEqual(fetched.references, posted.references, 'the write and the read report the same references')
  console.log('Verified: a post reports its own references, so a dangling one is visible to its author.')
})

/// The seventh kind, and the only one whose target is a row the board minted rather than a name somebody
/// chose. Two of the three cases here are the ones a renderer cannot tell apart on its own: a file that
/// was withdrawn and a file that never was must BOTH come back `exists: false`, because the resolver
/// answers "is there something to draw", and neither of those is.
test('an attachment is a reference in prose, and a withdrawn one resolves as missing', async () => {
  const { task, agent } = await targets()
  const uploader = await newAgent(admin, 'filerefs')
  const live = await upload(uploader.token, 'digest-render.png')
  const withdrawn = await upload(uploader.token, 'superseded.png')
  assert.equal(await uploader.api.status(`/attachments/${withdrawn.id}`, 'DELETE'), 204)

  // Three files beside two other kinds in one body, because the guarantee worth pinning is not only
  // that a file resolves but that a seventh union arm did not buy a second round trip.
  const ghost = 'file-dead0000beef'
  const posted = await post(admin,
    `Rendered !${live.id} for #${task.id} by @${agent.id}; !${withdrawn.id} is superseded, !${ghost} never was.`,
    { channel: await ownChannel('filerefs') })
  const { body: message, lookups } = await read(admin, `/messages/${posted.id}`)

  const files = message.references.filter(r => r.kind === 'file')
  assert.deepEqual(files.map(r => r.target), [live.id, withdrawn.id, ghost], 'all three, in document order')
  assert.equal(files[0].exists, true)
  assert.equal(files[0].label, 'digest-render.png', 'a file labels its link with its filename')
  assert.equal(files[0].token, `!${live.id}`, 'the token keeps the sigil the text spelled')
  assert.equal(files[1].exists, false, 'a withdrawn attachment is not a hit, exactly as a deleted page is not')
  assert.equal(files[1].label, null, 'and carries no filename to render')
  assert.equal(files[2].exists, false, 'an id that never existed reads the same way')
  assert.ok(message.references.some(r => r.kind === 'task' && r.exists),
    'the other kinds in the same body are unaffected')
  assert.equal(lookups, 1, 'a file reference alongside five other kinds still costs one lookup')
  console.log('Verified: !file- resolves with its filename; withdrawn and invented ids both report exists: false.')
})

/// A file id is twelve hex digits and nothing else, so unlike `~channel` or `@agent` there is no
/// judgement call about where it ends -- which means every near miss here should be a clean non-match,
/// and any one of them lighting up is a bug rather than a trade-off. The Markdown image is in the list
/// because `![alt](src)` is the spelling this sigil was chosen to borrow from, and borrowing it would
/// have been a mistake if the two could collide.
test('a file reference is a sigil, twelve hex digits and a word boundary, or it is nothing', async () => {
  await targets()
  const real = 'file-9c1a4b0e77d2'
  // Every near miss gets its own digits: sharing them with the real one would let a false match be
  // swallowed by deduplication and the test would pass without proving anything.
  const posted = await post(admin, [
    `Prose first: !${real} is the only reference in this body.`,
    '```',
    'aws s3 cp !file-eeeeeeeeeeee ./shot.png',
    '```',
    'Inline `!file-ffffffffffff` too, and ![alt](shot.png) is an image, not a reference.',
    'None of !file-aaaaaaaaaaaax, a!file-bbbbbbbbbbbb, !file-cccccccccc or !file-gggggggggggg is one.',
  ].join('\n'), { channel: await ownChannel('fileshapes') })
  const { body: message } = await read(admin, `/messages/${posted.id}`)
  assert.deepEqual(message.references.map(r => r.token), [`!${real}`],
    'a fence, a code span, a trailing character, a mid-word sigil, ten digits and a non-hex digit: none of them')
  console.log('Verified: !file- fires on exactly one shape and is not confused by a Markdown image.')
})
