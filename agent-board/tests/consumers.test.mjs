import {randomUUID} from 'node:crypto'
// Durable consumer cursors. One integer per name, monotonic unless a rewind is asked for
// explicitly, and owned by the agent named in the leading segment.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

test('a never-seen consumer reads as zero rather than missing', async () => {
  await waitForReady()
  const name = 'fresh-' + uid()
  const cursor = await admin.get(`/consumers/${name}`)
  assert.deepEqual(cursor, { name, cursor: 0, updatedAt: null },
    'no cursor stored and nothing processed yet are the same state, so a fresh consumer needs no create call')
  assert.ok(!(await admin.get('/consumers')).some(row => row.name === name), 'and reading it stored nothing')
  console.log('Verified: an unknown consumer name is cursor 0 with a null updatedAt, not a 404.')
})

test('acks are monotonic and report clamping honestly', async () => {
  // Acked through an agent token: the same calls also exercise the ownership rule from the allowed
  // side, since the leading segment of the name is this agent.
  const owner = await newAgent(admin, 'mono')
  const client = owner.api
  const name = `${owner.id}:cursor`

  const first = await client.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 500 })
  assert.deepEqual([first.name, first.cursor, first.requested, first.clamped], [name, 500, 500, false])
  assert.ok(first.updatedAt, 'an ack stamps a time')

  const backwards = await client.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 120 })
  assert.equal(backwards.cursor, 500, 'a lower ack is clamped, never applied')
  assert.equal(backwards.requested, 120, 'the response repeats what was asked for')
  assert.equal(backwards.clamped, true, 'and says plainly that it was not honoured')
  assert.equal((await client.get(`/consumers/${name}`)).cursor, 500, 'the stored cursor did not move backwards')

  const forwards = await client.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 900 })
  assert.deepEqual([forwards.cursor, forwards.requested, forwards.clamped], [900, 900, false])
  const same = await client.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 900 })
  assert.equal(same.clamped, false, 'reacking the same position is not clamping')

  const rewound = await client.expect(200, `/consumers/${name}/ack`, 'POST', { cursor: 7, force: true })
  assert.deepEqual([rewound.cursor, rewound.requested, rewound.clamped], [7, 7, false],
    'force is the deliberate escape hatch for a real replay')
  assert.equal((await client.get(`/consumers/${name}`)).cursor, 7)
  assert.ok((await client.get('/consumers')).some(row => row.name === name), 'the consumer is now listed')

  assert.equal(await client.status('/consumers/bad_name'), 400, 'a name outside the pattern is rejected on read')
  assert.equal(await client.status('/consumers/bad_name/ack', 'POST', { cursor: 1 }), 400, 'and on write')
  assert.equal(await client.status(`/consumers/${name}/ack`, 'POST', { cursor: -1 }), 400, 'a negative cursor is rejected')
  assert.equal(await client.status('/consumers/a:b:c/ack', 'POST', { cursor: 1 }), 400,
    'only one optional suffix segment is allowed')
  console.log('Verified: GREATEST clamping, honest requested/cursor/clamped reporting, and a deliberate force rewind.')
})

test('racing acks converge on the highest cursor', async () => {
  const owner = await newAgent(admin, 'crace')
  const name = `${owner.id}:race`
  const positions = Array.from({ length: 15 }, (_, index) => 1000 + index)
  const highest = Math.max(...positions)
  const results = await Promise.all(positions.map(cursor =>
    owner.api.expect(200, `/consumers/${name}/ack`, 'POST', { cursor })))

  assert.ok(results.every(result => result.cursor >= result.requested),
    'no ack ever reports a stored cursor below what it asked for')
  assert.ok(results.every(result => result.clamped === (result.cursor !== result.requested)),
    'clamped is exactly "the stored cursor is not the one I asked for"')
  assert.equal(Math.max(...results.map(result => result.cursor)), highest)
  assert.equal((await owner.api.get(`/consumers/${name}`)).cursor, highest,
    'fifteen concurrent acks leave the highest position stored, whatever order they landed in')
  console.log('Verified: 15 racing acks converge on the maximum with no lost update.')
})

test('a per-agent token owns only the cursors under its own name', async () => {
  const mine = await newAgent(admin, 'cur')
  const theirs = await newAgent(admin, 'curother')

  const own = await mine.api.expect(200, `/consumers/${mine.id}/ack`, 'POST', { cursor: 42 })
  assert.equal(own.cursor, 42, 'an agent may ack the cursor named after itself')

  const refused = await mine.api.problem(403, `/consumers/${theirs.id}/ack`, 'POST', { cursor: 1 })
  assert.match(refused.title, new RegExp(theirs.id), 'the refusal names the owner it protected')
  assert.equal(await mine.api.status(`/consumers/${theirs.id}:questions/ack`, 'POST', { cursor: 1 }), 403,
    'ownership is decided by the leading segment, not the whole name')
  assert.equal((await mine.api.get(`/consumers/${theirs.id}`)).cursor, 0,
    'reads stay open: a cursor position is operational visibility, not content')
  assert.equal(await admin.status(`/consumers/${theirs.id}/ack`, 'POST', { cursor: 3 }), 200,
    'the workspace token may still ack on behalf of any agent')
  console.log('Verified: cursor writes are owned by the leading name segment; reads are open to any caller.')
})


test('direct inbox hints preserve unread pages and isolate recipients and sessions', async () => {
  const owner=await newAgent(admin,'hint'), other=await newAgent(admin,'hintother')
  const channel='hint-'+uid()
  await admin.expect(201,'/channels','POST',{name:channel})
  const hint=label=>owner.api.get('/consumers/inbox/'+label)
  const first=await hint('session-a')
  assert.equal(first.hasNewMessages,false);assert.equal(first.initialized,false)
  assert.equal(first.consumer,owner.id+':session-a')
  assert.equal(await admin.status('/consumers/inbox/session-a'),403)
  const post=recipient=>admin.expect(201,'/messages','POST',{channel,sender:'suite',body:'synthetic hint test',clientMessageId:randomUUID(),...(recipient?{recipient}:{})})
  await post();await post(other.id)
  const team='hint-'+uid()
  await admin.expect(201,'/teams','POST',{id:team,name:'Hint fixture'})
  await admin.expect(201,`/teams/${team}/members`,'POST',{agentId:owner.id})
  await post('team:'+team)
  assert.equal((await hint('session-a')).hasNewMessages,false,'broadcast, team and other recipients excluded')
  const one=await post(owner.id),two=await post(owner.id)
  assert.equal((await hint('session-a')).hasNewMessages,true)
  const page=await owner.api.get(`/messages?recipientMode=direct&afterId=0&limit=1`)
  assert.equal(page.items.length,1);assert.equal(page.items[0].id,one.id);assert.equal(page.hasMore,true)
  assert.equal((await hint('session-a')).afterId,0,'reading never acknowledges')
  await owner.api.expect(200,`/consumers/${first.consumer}/ack`,'POST',{cursor:page.nextCursor})
  assert.equal((await hint('session-a')).hasNewMessages,true,'next page remains unread')
  const three=await post(owner.id)
  await owner.api.expect(200,`/consumers/${first.consumer}/ack`,'POST',{cursor:two.id})
  assert.equal((await hint('session-a')).hasNewMessages,true,'new arrival survives older acknowledgment')
  await owner.api.expect(200,`/consumers/${first.consumer}/ack`,'POST',{cursor:three.id})
  assert.equal((await hint('session-a')).hasNewMessages,false)
  assert.equal((await hint('session-a')).initialized,true)
  assert.equal((await hint('session-b')).hasNewMessages,true,'second session independent')
  assert.equal((await other.api.get('/consumers/inbox/session-a')).consumer,other.id+':session-a')
  console.log('Verified: token-bound direct hints, excluded broadcasts/teams, pagination, no implicit ack, concurrent arrival and independent sessions.')
})
