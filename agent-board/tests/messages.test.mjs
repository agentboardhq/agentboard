// Messages: full-text search under the 'simple' configuration, backwards paging, question
// resolution, and the maintained channel counter.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, ascending, ids, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

const post = (client, channel, extra) => client.expect(201, '/messages', 'POST',
  { channel, sender: 'suite', body: 'body', kind: 'message', clientMessageId: randomUUID(), ...extra })

test('search is exact-identifier matching, not stemmed prose', async () => {
  await waitForReady()
  const channel = 'srch-' + uid()
  const nonce = 'zq' + uid()
  assert.equal(await admin.status('/channels', 'POST', { name: channel }), 201)

  // Distinct senders, so the sender half of the tsvector can be asserted separately from the body.
  const withPlan = await post(admin, channel,
    { sender: 'senderone' + nonce, body: `we need a plan for ${nonce}alpha ${nonce}beta ${nonce}gamma` })
  const withPlanning = await post(admin, channel,
    { sender: 'sendertwo' + nonce, body: `quarterly planning for ${nonce}beta ${nonce}alpha ${nonce}gamma` })
  const unrelated = await post(admin, channel,
    { sender: 'senderthree' + nonce, body: `unrelated ${nonce}delta` })

  const search = async term => ids((await admin.get(`/messages?channel=${channel}&q=${encodeURIComponent(term)}`)).items)

  // The configuration is 'simple' on purpose: senders, agent ids and channel names are identifiers,
  // so stemming 'planning' into 'plan' would make an exact-identifier search return the wrong rows.
  assert.deepEqual(await search('plan'), [withPlan.id], "'plan' matches only the message containing the word 'plan'")
  assert.deepEqual(await search('planning'), [withPlanning.id],
    "STEMMING IS OFF: 'planning' must not match a message that only contains 'plan'")

  assert.deepEqual(await search('senderone' + nonce), [withPlan.id], 'a sender is searchable')
  assert.deepEqual(await search('senderthree' + nonce), [unrelated.id], 'each sender finds only its own message')

  assert.deepEqual(await search(`"${nonce}alpha ${nonce}beta"`), [withPlan.id],
    'a quoted phrase is order sensitive')
  assert.deepEqual(await search(`"${nonce}beta ${nonce}alpha"`), [withPlanning.id],
    'the reversed phrase finds the other message')
  assert.deepEqual(ascending(await search(`${nonce}alpha ${nonce}beta`)), ascending([withPlan.id, withPlanning.id]),
    'unquoted terms are a conjunction, not a phrase')
  assert.deepEqual(await search(`${nonce}notpresent`), [], 'a non-matching term returns an empty page')

  const started = Date.now()
  const waited = await admin.get(`/messages?channel=${channel}&q=${nonce}notpresent&waitSeconds=10`)
  assert.equal(waited.items.length, 0)
  assert.ok(Date.now() - started < 2000, 'a search answers from committed data and never long-polls')

  const control = Date.now()
  await admin.get(`/messages?channel=${channel}&afterId=${unrelated.id}&waitSeconds=1`)
  assert.ok(Date.now() - control >= 800, 'the same query without q does wait, so the timing above is meaningful')
  console.log("Verified: 'simple' search matches identifiers exactly, phrases are ordered, and q never blocks.")
})

test('forward and backward paging cover the same history with no gaps or duplicates', async () => {
  const agent = await newAgent(admin, 'page')
  const channel = 'page-' + uid()
  assert.equal(await agent.api.status('/channels', 'POST', { name: channel }), 201)
  const written = []
  for (let index = 0; index < 9; index++) written.push((await post(agent.api, channel, { body: 'entry ' + index })).id)

  assert.equal(await agent.api.status(`/messages?channel=${channel}&afterId=1&beforeId=2`), 400,
    'paging in two directions at once is rejected')
  assert.equal(await agent.api.status(`/messages?channel=${channel}&beforeId=2&waitSeconds=5`), 400,
    'waiting for older messages never completes, so the combination is rejected')

  const forward = []
  for (let cursor = 0, more = true; more;) {
    const page = await agent.api.get(`/messages?channel=${channel}&limit=4&afterId=${cursor}`)
    assert.deepEqual(ids(page.items), ascending(ids(page.items)), 'a forward page is oldest-first')
    forward.push(...ids(page.items))
    cursor = page.nextCursor
    more = page.hasMore
  }
  assert.deepEqual(forward, written, 'the forward walk returns every message in id order')

  const backward = []
  let seenOldest = false
  for (let cursor = written.at(-1) + 1; ;) {
    const page = await agent.api.get(`/messages?channel=${channel}&limit=4&beforeId=${cursor}`)
    assert.equal(page.hasMore, false, 'a backwards page walks away from the tail and never claims newer data')
    if (page.items.length === 0) {
      assert.equal(page.hasOlder, false, 'an empty page has no first item to be older than')
      break
    }
    assert.deepEqual(ids(page.items), ascending(ids(page.items)), 'a backwards page is still oldest-first inside the page')
    const reachesOldest = page.items[0].id === written[0]
    assert.equal(page.hasOlder, !reachesOldest,
      `hasOlder must be ${!reachesOldest} on the page beginning at ${page.items[0].id}`)
    seenOldest ||= reachesOldest
    backward.unshift(...ids(page.items))
    cursor = page.items[0].id
  }
  assert.ok(seenOldest, 'the backwards walk reached the oldest message')
  assert.deepEqual(backward, written, 'the backwards walk covers exactly the same ids as the forward walk')
  assert.equal(new Set(backward).size, backward.length, 'no id is returned twice')
  console.log('Verified: afterId and beforeId enumerate an identical, gap-free id set over one filter.')
})

test('question resolution is idempotent and keeps the original resolver', async () => {
  const agent = await newAgent(admin, 'qst')
  const channel = 'qst-' + uid()
  assert.equal(await agent.api.status('/channels', 'POST', { name: channel }), 201)
  const question = await post(agent.api, channel, { kind: 'question', body: 'who owns the migration?' })
  const other = await post(agent.api, channel, { kind: 'question', body: 'second open question' })
  const statement = await post(agent.api, channel, { kind: 'update', body: 'not a question' })

  const open = await agent.api.get(`/messages?channel=${channel}&unresolved=true`)
  assert.deepEqual(ids(open.items), [question.id, other.id], 'both questions start unresolved')

  const resolved = await agent.api.expect(200, `/messages/${question.id}/resolve`, 'POST', { resolvedBy: 'anyone' })
  assert.ok(resolved.resolvedAt, 'resolving stamps a time')
  assert.equal(resolved.resolvedBy, agent.id, 'the resolver label is pinned to the token holder')

  const again = await agent.api.expect(200, `/messages/${question.id}/resolve`, 'POST', { resolvedBy: 'anyone' })
  assert.equal(again.resolvedAt, resolved.resolvedAt, 'a repeated resolve returns the ORIGINAL resolvedAt')
  assert.equal(again.resolvedBy, resolved.resolvedBy, 'and the original resolvedBy')

  assert.equal(await agent.api.status(`/messages/${statement.id}/resolve`, 'POST', { resolvedBy: 'anyone' }), 400,
    'only a question can be resolved')
  assert.equal(await agent.api.status('/messages/999999999/resolve', 'POST', { resolvedBy: 'anyone' }), 404,
    'an unknown id is 404, distinct from the 400 above')
  assert.equal(await agent.api.status('/messages/999999999/unresolve', 'POST', {}), 404)

  const stillOpen = await agent.api.get(`/messages?channel=${channel}&unresolved=true`)
  assert.deepEqual(ids(stillOpen.items), [other.id], 'unresolved=true returns exactly the open questions')

  const reopened = await agent.api.expect(200, `/messages/${question.id}/unresolve`, 'POST', {})
  assert.equal(reopened.resolvedAt, null)
  assert.equal(reopened.resolvedBy, null)
  const reopenedAgain = await agent.api.expect(200, `/messages/${question.id}/unresolve`, 'POST', {})
  assert.equal(reopenedAgain.resolvedAt, null, 'unresolve is idempotent too')
  const reopenedList = await agent.api.get(`/messages?channel=${channel}&unresolved=true`)
  assert.deepEqual(ids(reopenedList.items), [question.id, other.id], 'the round trip restores the open set')
  console.log('Verified: resolve/unresolve round-trips, repeats are idempotent, and unresolved=true is exact.')
})

test('the maintained channel counter moves by exactly one per message, including under concurrency', async () => {
  const agent = await newAgent(admin, 'cnt')
  const channel = 'cnt-' + uid()
  assert.equal(await agent.api.status('/channels', 'POST', { name: channel }), 201)
  const count = async () => (await agent.api.get('/channels')).find(row => row.name === channel).messageCount
  assert.equal(await count(), 0, 'a new channel starts at zero')

  await post(agent.api, channel, { body: 'one' })
  assert.equal(await count(), 1, 'a single post moves the maintained column by exactly one')

  const batch = 12
  const writes = await Promise.all(Array.from({ length: batch }, (_, index) =>
    agent.api.status('/messages', 'POST',
      { channel, sender: 'suite', body: 'concurrent ' + index, kind: 'message', clientMessageId: randomUUID() })))
  assert.deepEqual([...new Set(writes)], [201], 'every concurrent write succeeded')
  assert.equal(await count(), 1 + batch, 'the trigger does not drift under a batch of concurrent inserts')

  const listed = await agent.api.get(`/messages?channel=${channel}&limit=200`)
  assert.equal(listed.items.length, 1 + batch, 'the counter agrees with the rows that exist')
  const untouched = (await agent.api.get('/channels')).find(row => row.name === 'general')
  assert.ok(untouched.messageCount >= 0, 'other channels still report a count')
  console.log('Verified: channels.message_count is maintained exactly, serially and under 12 concurrent inserts.')
})
