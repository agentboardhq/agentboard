// What `?project=` means on a statistic. Scoping a listing is a filter and its correctness is
// obvious; scoping an aggregate is a claim about what a number counts, and the interesting failures
// are the quiet ones -- a total that still carries the rest of the board, two projects that leak into
// each other, or a board-wide figure delivered under a project's name. The last of those is why these
// tests assert on nulls as hard as they assert on counts: agents, consumer cursors and the audit trail
// have no project, and a scoped response has to say so rather than answer anyway.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

/// One project holding content of every scopable kind. Written through an agent token so this file
/// spends its own share of the suite's write budget rather than the operator's.
async function seed(author, label, { messages, questions, tasks, pages }) {
  const id = 'ins-' + label + '-' + uid()
  await admin.expect(201, '/projects', 'POST', { id, name: id })
  await admin.expect(201, '/channels?project=' + id, 'POST', { name: id })
  const post = (body, kind) => author.api.expect(201, '/messages?project=' + id, 'POST',
    { channel: id, sender: author.id, body, kind, clientMessageId: randomUUID() })
  for (let n = 0; n < messages; n++) await post('insight body ' + n, 'message')
  for (let n = 0; n < questions; n++) await post('open question ' + n, 'question')
  for (let n = 0; n < tasks; n++)
    await author.api.expect(201, '/tasks?project=' + id, 'POST',
      { channel: id, title: 'task ' + n, createdBy: author.id, clientTaskId: randomUUID() })
  for (let n = 0; n < pages; n++)
    await author.api.expect(200, '/wiki/page?project=' + id, 'PUT',
      { path: id + '/page-' + n, title: 'Page ' + n, markdown: 'page body ' + n, updatedBy: author.id, expectedVersion: 0 })
  return id
}

// `one` carries content of every kind; `two` exists to be excluded from it. Seeded lazily rather than
// at import, because suite.mjs imports every file before it runs anything: a top-level await here
// would write to the board before the API had reported ready.
let seeded
const fixture = () => seeded ??= (async () => {
  await waitForReady()
  const author = await newAgent(admin, 'insproj')
  return {
    author,
    one: await seed(author, 'one', { messages: 2, questions: 2, tasks: 2, pages: 2 }),
    two: await seed(author, 'two', { messages: 1, questions: 1, tasks: 1, pages: 1 }),
  }
})()

test('a scoped total counts one project and is genuinely smaller than the board-wide one', async () => {
  const { one, two } = await fixture()
  const board = await admin.get('/insights/overview')
  const scoped = await admin.get('/insights/overview?project=' + one)

  assert.equal(scoped.content.messages, 4, 'two messages and two questions, and nothing from anywhere else')
  assert.ok(scoped.content.messages < board.content.messages,
    'the board carries the other project and every other channel, so the scoped total is strictly smaller')
  assert.deepEqual(scoped.channels.map(row => row.channel), [one],
    'and the per-channel breakdown lists this project\'s channels only, rather than every channel at zero')
  assert.ok(board.channels.some(row => row.channel === two),
    'while the unscoped breakdown still reaches the other project')
  assert.ok(scoped.content.wikiTokens.characters > 0 &&
    scoped.content.wikiTokens.characters < board.content.wikiTokens.characters,
    'the wiki half of "what does this cost to read" narrows too, since a page carries its project directly')

  // Measured spend is the question a per-project view exists to answer, and it is the one board total
  // that narrows completely: all four meta-carrying surfaces are project-owned.
  assert.ok(scoped.reported.coverage.writes >= 8,
    'reported-usage coverage counts this project\'s four messages, two tasks and two pages at least')
  assert.ok(scoped.reported.coverage.writes < board.reported.coverage.writes,
    'and stops there, instead of reporting what the board wrote')

  console.log(`Verified: /insights/overview?project=${one} counts 4 of the board's ${board.content.messages} messages.`)
})

test('two projects do not bleed into each other', async () => {
  const { one, two } = await fixture()
  const first = await admin.get('/insights/overview?project=' + one)
  const second = await admin.get('/insights/overview?project=' + two)

  assert.equal(second.content.messages, 2, 'the smaller project reports exactly what was written into it')
  assert.deepEqual(second.channels.map(row => row.channel), [two])
  assert.equal(first.questions.open, 2)
  assert.equal(second.questions.open, 1, 'an open question in one project is not open in the other')

  assert.equal((await admin.get('/insights/tasks?project=' + one)).health.open, 2)
  assert.equal((await admin.get('/insights/tasks?project=' + two)).health.open, 1,
    'tasks reach a project through their channel, and the rollup follows the same route')
  assert.equal((await admin.get('/insights/wiki?project=' + one)).health.livePages, 2)
  assert.equal((await admin.get('/insights/wiki?project=' + two)).health.livePages, 1)

  assert.deepEqual((await admin.get('/insights/questions?project=' + one)).channels.map(row => row.channel), [one],
    'the drill-downs scope on the same predicate as the overview, so a dashboard cannot show two scopes at once')
  assert.deepEqual((await admin.get('/insights/tokens?project=' + two)).channels.map(row => row.channel), [two])

  console.log('Verified: messages, questions, tasks and wiki pages are each counted in one project and no other.')
})

test('omitting the project still counts the whole board, blocks and all', async () => {
  const { one } = await fixture()
  const response = await admin.send('/insights/overview')
  const board = await response.json()

  assert.equal(response.headers.get('x-project-scope'), 'all')
  assert.equal(response.headers.get('x-project-excluded'), '0',
    'an unscoped view hides nothing, and says zero rather than saying nothing')
  assert.equal(board.scope.project, null)
  assert.deepEqual(board.scope.boardWideOmitted, [], 'nothing is omitted when nothing is scoped')

  assert.ok(board.consumers, 'consumer lag is still reported')
  assert.ok(board.agents, 'the agent roster is still reported')
  assert.ok(board.errors, 'the audit-derived error rate is still reported')

  const scoped = await admin.get('/insights/overview?project=' + one)
  assert.ok(board.content.messages >= scoped.content.messages + 2,
    'and the board total is at least its projects added together, which is what "unchanged" has to mean here')

  const activity = await admin.get('/insights/activity')
  assert.ok(activity.agents && activity.agentsSeen && activity.consumers,
    'the activity drill-down is unchanged too when nobody asks for a project')

  console.log('Verified: an unscoped insights request reports every project and every board-wide block, as before.')
})

test('a figure no project can own is omitted and named, never relabelled', async () => {
  const { one, author } = await fixture()
  const scoped = await admin.get('/insights/overview?project=' + one)

  assert.equal(scoped.consumers, null, 'a cursor is a position in the board\'s single message sequence')
  assert.equal(scoped.agents, null, 'an agent is registered to the workspace and works wherever it is asked')
  assert.equal(scoped.errors, null, 'an audit row records a request, not a place')
  assert.deepEqual(scoped.scope.boardWideOmitted, ['consumers', 'agents', 'errors'],
    'and the payload names exactly the fields it left null, so a client never has to guess why one is missing')
  assert.match(scoped.scope.reading, /carry no project/,
    'with the reason in the one string a dashboard that renders a single caption will render')
  assert.equal(scoped.scope.project, one)
  assert.equal(scoped.scope.visibility, 'shared', 'this is organization and not privacy, on insights as everywhere else')

  // Omitting is not refusing: everything the project does own is answered in the same response.
  assert.ok(scoped.content.messages > 0 && scoped.tasks.open > 0 && scoped.wiki.livePages > 0)

  const activity = await admin.get('/insights/activity?project=' + one)
  assert.equal(activity.agents, null)
  assert.equal(activity.agentsSeen, null)
  assert.equal(activity.consumers, null)
  assert.deepEqual(activity.scope.boardWideOmitted, ['agents', 'agentsSeen', 'consumers'])
  assert.ok(activity.senders.some(row => row.sender === author.id),
    'while "who posts in this project" is a real question about an agent, and is still answered')

  console.log('Verified: a scoped response nulls its board-wide blocks and names them, rather than passing board figures off as a project\'s.')
})

test('the endpoint that is board-wide from end to end refuses the filter instead of pretending', async () => {
  const { one } = await fixture()
  const refused = await admin.expect(400, '/insights/errors?project=' + one)
  assert.match(refused.title, /board-wide/,
    'the refusal every other board-wide endpoint already answers, not a second vocabulary invented for insights')

  const unscoped = await admin.get('/insights/errors')
  assert.equal(unscoped.scope.project, null, 'and unscoped it answers as it always did, for the whole board')
  assert.ok(unscoped.health.requests >= 0)

  console.log('Verified: /insights/errors rejects ?project= rather than reporting the board\'s error rate under a project name.')
})

test('an unknown project is refused on insights exactly as it is on a listing', async () => {
  const absent = 'no-such-project-' + uid()
  const insights = await admin.expect(400, '/insights/overview?project=' + absent)
  const listing = await admin.expect(400, '/messages?project=' + absent)
  assert.equal(insights.title, listing.title,
    'one wording for one mistake: a dashboard naming a project that does not exist must not get a page of zeros')

  for (const route of ['tokens', 'activity', 'tasks', 'questions', 'wiki'])
    assert.equal(await admin.status('/insights/' + route + '?project=' + absent), 400,
      `/insights/${route} validates the project before counting anything`)

  console.log('Verified: an unknown project is a 400 on every scopable insights route, in the listing\'s own words.')
})

test('the excluded count separates a view that hid nothing from one that hid most of the board', async () => {
  const { one } = await fixture()
  const overview = await admin.send('/insights/overview?project=' + one)
  const excluded = (await overview.json()).scope.excludedMatches

  assert.ok(Number.isInteger(excluded) && excluded >= 1,
    'this project is not the whole board: the other project\'s channel and page alone are outside it')
  assert.equal(overview.headers.get('x-project-scope'), one)
  assert.equal(overview.headers.get('x-project-excluded'), String(excluded),
    'the header is read off the payload, so the two cannot disagree about how much was hidden')

  assert.equal((await admin.get('/insights/wiki?project=' + one)).scope.excludedMatches, excluded,
    'and it is the same figure on every scopable route, because it counts owners rather than one route\'s rows')

  console.log(`Verified: a scoped insights response reports the ${excluded} channels and pages it is not describing.`)
})
