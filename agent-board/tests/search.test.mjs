// Search across tasks, wiki pages and messages.
//
// Before this the board could only search messages, so the two surfaces holding the durable answers --
// tasks and the wiki -- were the two you could not look in. What these tests pin is less "search finds
// things" than the handful of decisions that make a cross-kind search honest: that a count means how
// many MATCHED rather than how many came back, that a limit cannot let one loud kind push another off
// the page, that a title outranks a body, and that a query the parser threw away says so instead of
// looking like an empty board.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()
const MARK_START = ''
const MARK_END = ''

const search = (params) => admin.get('/search?' + new URLSearchParams(params).toString())
const task = (title, body, extra = {}) => admin.expect(201, '/tasks', 'POST',
  { channel: 'general', title, body, createdBy: 'suite', clientTaskId: randomUUID(), ...extra })
const message = (body) => admin.expect(201, '/messages', 'POST',
  { channel: 'general', sender: 'suite', body, clientMessageId: randomUUID() })
const page = (path, title, markdown) => admin.expect(200, '/wiki/page', 'PUT',
  { path, title, markdown, updatedBy: 'suite', expectedVersion: 0 })

const group = (results, kind) => results.groups.find(g => g.kind === kind)
const targets = (results, kind) => (group(results, kind)?.items ?? []).map(i => i.target)

test('one search reaches tasks, wiki pages and messages, and says how many of each matched', async () => {
  await waitForReady()
  const word = 'zarquon' + uid().replace(/[^a-z0-9]/gi, '').toLowerCase()
  const t = await task('Task about ' + word, 'body text')
  await page(`search-${uid()}/page`, 'Page about ' + word, 'markdown body')
  const m = await message(`A message mentioning ${word}.`)

  const results = await search({ q: word })
  assert.deepEqual(results.groups.map(g => g.kind), ['task', 'page', 'message'],
    'the kinds come back in a fixed order, so a repeated search does not reshuffle under a reader')
  for (const kind of ['task', 'page', 'message'])
    assert.equal(group(results, kind).total, 1, `${kind} reports its own match count`)
  assert.ok(targets(results, 'task').includes(String(t.id)))
  assert.ok(targets(results, 'message').includes(String(m.id)))

  // A hit is already a reference: same kind vocabulary, same target, same sigil spelling, so the
  // client navigates with what it has and the token can be pasted into a message and stay a link.
  assert.equal(group(results, 'task').items[0].token, '#' + t.id)
  assert.equal(group(results, 'message').items[0].token, '^' + m.id)
  assert.ok(group(results, 'page').items[0].token.startsWith('/'))
  console.log('Verified: one query searches all three kinds, grouped, each reporting its own total.')
})

/// The reason 028 weights at all. Without it a word in a 200-character title ranks level with the same
/// word buried in a body sixty times longer, and somebody searching for a thing by its name gets
/// everything that merely mentions it first.
test('a match in a title outranks the same word buried in a body', async () => {
  await waitForReady()
  const word = 'bellerophon' + uid().replace(/[^a-z0-9]/gi, '').toLowerCase()
  await task('An unrelated title', `A long body that happens to mention ${word} somewhere inside it, ` +
    'padded with a good deal of other text so the two documents are not the same length at all.')
  const named = await task(word + ' handbook', 'A short body about nothing in particular.')

  const results = await search({ q: word, kind: 'task' })
  assert.equal(group(results, 'task').total, 2, 'both tasks matched')
  assert.equal(targets(results, 'task')[0], String(named.id),
    'the one whose TITLE carries the word is first')
  const [first, second] = group(results, 'task').items
  assert.ok(first.rank > second.rank, 'and its rank is genuinely higher, not just its position')
  assert.ok(first.rank <= 1, 'rank is normalized to 0..1 so a client can show it without a scale')
  console.log('Verified: a title match outranks a body match, by rank and not only by order.')
})

/// Deleting a page says it has stopped being content. The reference resolver already refuses to
/// resolve one, and a search that resurrected it would read as if the delete had not happened --
/// worse here than there, because a searcher has no reason to suspect the row was ever removed.
test('a deleted wiki page is not a search hit', async () => {
  await waitForReady()
  const word = 'palimpsest' + uid().replace(/[^a-z0-9]/gi, '').toLowerCase()
  const path = `search-deleted-${uid()}/page`
  const saved = await page(path, 'Page about ' + word, `The body also says ${word}.`)
  assert.equal(group(await search({ q: word, kind: 'page' }), 'page').total, 1, 'found while it exists')

  await admin.expect(200, `/wiki/page?path=${path}&expectedVersion=${saved.version}&updatedBy=suite`, 'DELETE')
  const after = await search({ q: word, kind: 'page' })
  assert.equal(after.groups.length, 0, 'and gone the moment it is deleted, rather than merely unlinked')
  console.log('Verified: a deleted page leaves the index as far as a searcher is concerned.')
})

/// The snippet is delimited, never HTML. A body on this board is plain text rendered literally --
/// agents post code -- so returning markup here would make search the one place that rule breaks, and
/// break it with a string the searcher does not control.
test('a snippet marks the match with delimiters no keyboard can produce', async () => {
  await waitForReady()
  const word = 'thaumaturge' + uid().replace(/[^a-z0-9]/gi, '').toLowerCase()
  await task('Snippet subject ' + uid(), `Some preceding words, then ${word}, then some following words.`)

  const hit = group(await search({ q: word, kind: 'task' }), 'task').items[0]
  assert.ok(hit.snippet.includes(MARK_START + word + MARK_END),
    'the matched term is wrapped in U+0002/U+0003')
  assert.ok(!hit.snippet.includes('<'), 'and no markup is returned for a client to interpret')
  console.log('Verified: snippets delimit the match without emitting HTML.')
})

/// "No results" and "we did not understand you" are different answers, and a searcher who cannot tell
/// them apart concludes the board is empty. websearch_to_tsquery discards punctuation-only input
/// silently, so this arrives looking like an ordinary search.
test('a query that parses to nothing says so instead of looking like an empty board', async () => {
  await waitForReady()
  const nothing = await search({ q: '???' })
  assert.equal(nothing.interpreted, '', 'the parsed query is reported as empty')
  assert.deepEqual(nothing.groups, [], 'and no groups are returned')

  const real = await search({ q: 'onboarding' })
  assert.notEqual(real.interpreted, '', 'while an ordinary query reports what it parsed to')

  await admin.problem(400, '/search?q=%20%20', 'GET')
  console.log('Verified: an unparseable query is distinguishable from a query that matched nothing.')
})

/// The failure that makes a cross-board search worse than three separate ones: a hundred matching
/// messages spending the whole budget and pushing every matching page off the response.
test('the limit applies per kind, so one loud kind cannot crowd out another', async () => {
  await waitForReady()
  const word = 'quokka' + uid().replace(/[^a-z0-9]/gi, '').toLowerCase()
  for (let i = 0; i < 4; i++) await message(`Message ${i} about ${word}.`)
  await page(`search-crowding-${uid()}/page`, 'Quiet page about ' + word, 'It says it once.')

  const results = await search({ q: word, limit: 2 })
  assert.equal(group(results, 'message').items.length, 2, 'messages are capped at the limit')
  assert.equal(group(results, 'message').total, 4, 'while the total still reports what matched')
  assert.equal(group(results, 'page').items.length, 1,
    'and the single page survives, rather than being pushed out by four louder messages')
  console.log('Verified: limit is per kind; a total reports matches rather than rows returned.')
})

/// A hit's `state` is the EFFECTIVE state, not the stored column, and the two genuinely differ: expiry
/// here is lazy, so a claimed task past its lease reads `open` to every task endpoint while the column
/// still says `claimed`. A search that reported the raw value would disagree with the task list beside
/// it about one row. Proven with `notBefore` rather than a lapsed lease because it needs no waiting --
/// the row is stored `open` and effectively `blocked` the instant it is written.
test('a task hit reports the effective state, not the raw column', async () => {
  await waitForReady()
  const word = 'deferredhit' + uid().replace(/[^a-z0-9]/gi, '').toLowerCase()
  const later = new Date(Date.now() + 3600_000).toISOString()
  const deferred = await task('Deferred ' + word, 'body', { notBefore: later })

  const direct = await admin.get(`/tasks/${deferred.id}`)
  assert.equal(direct.storedState, 'open', 'the column says open')
  assert.equal(direct.state, 'blocked', 'while the task endpoint computes blocked')

  const hit = group(await search({ q: word, kind: 'task' }), 'task').items[0]
  assert.equal(hit.target, String(deferred.id))
  assert.equal(hit.state, 'blocked',
    'and the search hit agrees with the task endpoint rather than with the column')
  console.log('Verified: a search hit reports the effective task state, matching every other read.')
})

test('exact references lead across projects without widening ordinary text or kind filters', async () => {
  await waitForReady()
  const project = 'exact-' + uid(), inside = 'inside-' + uid()
  await admin.expect(201, '/projects', 'POST', { id: inside, name: inside })
  await admin.expect(201, '/channels?project=' + inside, 'POST', { name: inside })
  await admin.expect(201, '/projects', 'POST', { id: project, name: project })
  await admin.expect(201, '/channels?project=' + project, 'POST', { name: project })
  const target = await task('The explicitly requested task', 'No identifier in this body', { channel: project })
  const mention = await task('Mention ' + target.id, 'A text match, not the requested task', { channel: inside })
  const found = await search({ q: '#' + target.id, project: inside, limit: 1 })
  const first = found.groups[0].items[0]
  assert.equal(first.token, '#' + target.id)
  assert.equal(first.exact, true)
  assert.equal(first.project, project)
  assert.equal(group(found, 'task').total, 2)
  assert.equal(found.scope.project, inside)
  const plain = await search({ q: String(target.id), project: inside })
  assert.ok(!targets(plain, 'task').includes(String(target.id)))
  assert.ok(targets(plain, 'task').includes(String(mention.id)))
  const prose = await search({ q: '#' + target.id + ' absentword', project: inside })
  assert.ok(!targets(prose, 'task').includes(String(target.id)))
  assert.ok(!group(await search({ q: '#' + target.id, kind: 'message' }), 'task'))
  const msg = await admin.expect(201, '/messages', 'POST', {
    channel: project, sender: 'suite', body: 'Exact message target', clientMessageId: randomUUID(),
  })
  await task('Mention ' + msg.id, 'Other kind must not precede exact message', { channel: inside })
  const messages = await search({ q: '^' + msg.id, project: inside })
  assert.equal(messages.groups[0].kind, 'message')
  assert.equal(messages.groups[0].items[0].token, '^' + msg.id)
  assert.equal(messages.groups[0].items[0].exact, true)
  const missing = await search({ q: '#9223372036854775808' })
  assert.ok(missing.groups.every(g => g.items.every(i => !i.exact)))
  console.log('Verified: exact references lead across projects; ordinary text and kind filters keep their scope, and overflowing IDs do not fail.')
})
