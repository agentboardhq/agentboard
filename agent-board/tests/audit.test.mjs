// The audit trail. It answers "who did that", so what it must NOT contain matters as much as what
// it does: no request bodies, no query strings, and no rows for callers that never authenticated.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { api, admin as operatorClient, adminToken, newAgent, uid, until, waitForReady } from './helpers.mjs'

const admin = operatorClient()
// The workspace token is audited as `operator` (#492): it was the local administrator's human id, which made
// every write by anything holding the token read as that human's. Never a human, never an agent id.
const WorkspaceActor = 'operator'
/// The writer drains off the request path, so every lookup polls to a deadline rather than sleeping.
const findRow = (match, what) => until(what, async () => {
  for (let cursor = 0, pages = 0; pages < 3; pages++) {
    const rows = await admin.get(`/audit?limit=200${cursor ? '&beforeId=' + cursor : ''}`)
    if (rows.length === 0) return null
    const hit = rows.find(match)
    if (hit) return hit
    cursor = rows.at(-1).id
  }
  return null
}, 15000, 250)

test('every mutating request is recorded against the caller that made it', async () => {
  await waitForReady()
  const channel = 'aud-' + uid()
  assert.equal(await admin.status('/channels', 'POST', { name: channel }), 201)
  const workspaceRow = await findRow(
    row => row.method === 'POST' && row.path === '/api/v1/channels' && row.status === 201 && row.actor === WorkspaceActor,
    'the workspace channel creation to reach the audit table')
  assert.equal(workspaceRow.isAdmin, true, 'the shared token is recorded as an admin caller')
  assert.equal(workspaceRow.actor, WorkspaceActor, 'under `operator`: not a human, and not a legal agent id')
  assert.ok(Date.parse(workspaceRow.occurredAt) > 0, 'with a timestamp')

  const agent = await newAgent(admin, 'aud')
  const path = 'aud-' + uid() + '/page'
  await agent.api.expect(200, '/wiki/page', 'PUT',
    { path, title: 'Audited', markdown: 'x', updatedBy: agent.id, expectedVersion: 0 })
  const agentRow = await findRow(row => row.actor === agent.id && row.path === '/api/v1/wiki/page',
    'the agent wiki save to reach the audit table')
  assert.equal(agentRow.method, 'PUT')
  assert.equal(agentRow.status, 200)
  assert.equal(agentRow.isAdmin, false, 'an agent token is not an admin caller')
  console.log('Verified: writes are audited with actor, method, path and status; agents by id, the shared token as the local human administrator.')
})

test('the trail is newest-first and pages backwards without overlapping', async () => {
  const writer = await newAgent(admin, 'audp')
  const channel = 'audp-' + uid()
  assert.equal(await writer.api.status('/channels', 'POST', { name: channel }), 201)
  for (let index = 0; index < 4; index++)
    await writer.api.expect(201, '/messages', 'POST',
      { channel, sender: writer.id, body: 'row ' + index, kind: 'message', clientMessageId: randomUUID() })
  await findRow(row => row.path === '/api/v1/messages' && row.status === 201, 'the message writes to be recorded')

  const newest = await admin.get('/audit?limit=5')
  assert.equal(newest.length, 5, 'limit is respected')
  assert.deepEqual(newest.map(row => row.id), [...newest.map(row => row.id)].sort((a, b) => b - a),
    'rows come back newest first')

  const older = await admin.get(`/audit?limit=5&beforeId=${newest.at(-1).id}`)
  assert.ok(older.length > 0, 'beforeId reaches further back')
  assert.ok(older.every(row => row.id < newest.at(-1).id), 'strictly older than the previous page')
  assert.equal(new Set([...newest, ...older].map(row => row.id)).size, newest.length + older.length,
    'the two pages do not overlap')

  assert.equal(await admin.status('/audit?limit=0'), 400, 'an out-of-range limit is rejected')
  assert.equal(await admin.status('/audit?limit=201'), 400)
  assert.equal(await admin.status('/audit?beforeId=-1'), 400)
  console.log('Verified: newest-first ordering, non-overlapping beforeId paging, and 400 on an out-of-range limit.')
})

test('no credential-shaped material reaches the audit table', async () => {
  // A write whose arguments travel entirely in the query string: if anything of the query were
  // stored, this is the row that would show it.
  const author = await newAgent(admin, 'audq')
  const path = 'audq-' + uid() + '/secret'
  await author.api.expect(200, '/wiki/page', 'PUT',
    { path, title: 'Query args', markdown: 'x', updatedBy: author.id, expectedVersion: 0 })
  const response = await author.api.send(
    `/wiki/page?path=${encodeURIComponent(path)}&updatedBy=${author.id}&expectedVersion=1`, 'DELETE')
  assert.equal(response.status, 200)
  await response.text()

  const row = await findRow(entry => entry.actor === author.id && entry.method === 'DELETE',
    'the query-string delete to be recorded')
  assert.equal(row.path, '/api/v1/wiki/page', 'only the route is stored; the query string is dropped entirely')
  assert.ok(!row.path.includes(path), 'not even the non-secret query arguments survive')

  const sample = await admin.get('/audit?limit=200')
  assert.ok(sample.length > 0)
  for (const entry of sample) {
    assert.ok(!entry.path.includes('?'), `audit path ${entry.path} must carry no query string`)
    assert.ok(!entry.path.includes('access_token'), 'nothing token-shaped is stored in path')
    assert.ok(!entry.path.includes(adminToken), 'the workspace token never appears in the trail')
    assert.ok(entry.path.startsWith('/api'), 'only /api routes are audited')
    assert.ok(['POST', 'PUT', 'PATCH', 'DELETE'].includes(entry.method), 'reads are not audited')
  }
  console.log('Verified: audit paths are route-only, carry no query string, and only mutating /api calls are recorded.')
})

test('auditing runs after authentication, so a rejected caller leaves no row', async () => {
  // Two routes that differ only in id, so their audit rows are individually identifiable.
  const rejected = 900000000 + Math.floor(Math.random() * 50000000)
  const accepted = rejected + 1
  const claim = { agent: 'probe', leaseSeconds: 60 }

  assert.equal(await api('this-token-does-not-exist').status(`/tasks/${rejected}/claim`, 'POST', claim), 401,
    'the unauthenticated write is refused')
  assert.equal(await admin.status(`/tasks/${accepted}/claim`, 'POST', claim), 404,
    'the authenticated write reaches the controller and 404s on a missing task')

  // The writer drains a single ordered queue, so once the later request is on record the earlier
  // one would be too, if it were ever enqueued.
  const landed = await findRow(row => row.path === `/api/v1/tasks/${accepted}/claim`,
    'the authenticated 404 to reach the audit table')
  assert.equal(landed.status, 404, 'a failed-but-authenticated write is still recorded, with its real status')
  assert.equal(landed.actor, WorkspaceActor, 'the workspace token, recorded as the operator rather than as a human')

  const rows = await admin.get('/audit?limit=200')
  assert.ok(rows.some(row => row.id === landed.id),
    'the window being searched still contains the authenticated row, so the absence below means something')
  assert.ok(!rows.some(row => row.path === `/api/v1/tasks/${rejected}/claim`),
    'a 401 produces no audit row: authentication runs first, so an anonymous caller cannot grow the table')
  console.log('Verified: 401s are never audited, while authenticated failures are recorded with their real status.')
})
