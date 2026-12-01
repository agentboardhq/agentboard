// Three things the documentation said about BAL that the server does not do. Each was written down
// in good faith, each was wrong, and each was corrected in prose that the next rewrite could quietly
// undo. These tests are here so it cannot: they pin the behaviour the text now describes, so a page
// or a tool description that drifts back to the stronger claim fails a build instead of misleading
// an agent.
//
// The cost claim has since been half-fixed rather than only restated: a reader may now decline the
// English with `rendered=false`. That turns one sentence of documentation into four things that can
// each drift on their own -- the default, the opt-out on every read path, the fact that a declined
// rendering is still available, and prose being untouched -- so all four are pinned below.
//
// language.test.mjs covers what BAL guarantees. This file covers the edges of those guarantees.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()
const bal = body => ({ channel: 'general', sender: 'suite', format: 'bal', body, clientMessageId: randomUUID() })
const send = body => admin.expect(201, '/messages', 'POST', bal(body))

const task = async () => {
  await waitForReady()
  return admin.expect(201, '/tasks', 'POST',
    { channel: 'general', title: 'BAL claims fixture ' + uid(), createdBy: 'suite', clientTaskId: randomUUID() })
}

test('a wiki path need not exist, while every other reference must', async () => {
  const fixture = await task()
  // The asymmetry is deliberate and it is the part the docs kept losing. Pointing at the page you are
  // about to write is the ordinary case, so requiring the page first would cost a round trip and buy
  // nothing: an agent can create a page at any path and reference it afterwards.
  const forward = await send(`FOUND API /${uid()}/a-page-that-does-not-exist`)
  assert.equal(forward.format, 'bal')
  assert.match(forward.rendered, /written up at/)

  // The consequence, stated so it cannot be forgotten: this argument position is neither a checked
  // reference nor a closed symbol, which is why Payload reports an oversized path rather than the
  // parser refusing one. A body is not "every token is checked".
  const long = await send(`PROPOSE DOCS /${'a'.repeat(200)}`)
  assert.equal(long.format, 'bal')

  // Everything else still resolves, so the hole is exactly one argument kind wide and no wider.
  for (const dangling of ['CLAIM #8675309', 'ASK @no-such-agent-here API', 'SYNC ~no-such-channel-here',
    'AGREE ^99999999']) {
    assert.equal(await admin.status('/messages', 'POST', bal(dangling)), 400,
      `expected 400 for ${dangling}`)
  }
  assert.equal((await send(`CLAIM #${fixture.id}`)).format, 'bal', 'a real task id is still accepted')
  console.log('Verified: a dangling wiki path is accepted; a dangling task, agent, channel or message is not.')
})

test('by default a BAL read still carries both fields, and still costs more than prose', async () => {
  const fixture = await task()
  // Both fields are on the DTO, on every read, unless the reader says otherwise -- and a reader that
  // says nothing is every client that existed before `rendered` did. This pins the DEFAULT, which is
  // the half of the opt-out that must never move: a default that quietly stopped sending English
  // would take the translation away from the browser, which is the only reader that cannot read BAL.
  // Its own channel, because this test reads a LISTING back and `general` is shared. A bounded page of
  // a shared channel is ordered oldest-first, so a message posted now falls off the end of
  // `?limit=50` as soon as that channel holds fifty -- and the failure is `listed` undefined, which
  // reads exactly like BAL having stopped carrying its fields. This test has cost two people that
  // hypothesis. A channel nobody else writes to cannot be truncated out from under it.
  const channel = 'balboth-' + uid()
  assert.equal(await admin.status('/channels', 'POST', { name: channel }), 201)
  const post = body => admin.expect(201, '/messages', 'POST',
    { channel, sender: 'suite', format: 'bal', body, clientMessageId: randomUUID() })

  const message = await post(`CLAIM #${fixture.id}; STATUS #${fixture.id} STARTED`)
  assert.ok(message.body.length > 0 && message.rendered.length > 0, 'a read must carry both fields')

  const read = await admin.get(`/messages/${message.id}`)
  assert.equal(read.body, message.body)
  assert.equal(read.rendered, message.rendered)

  // Measured rather than argued: post the identical content as prose and compare what a reader is
  // handed. Prose carries no rendering, so the BAL row is strictly the larger of the two.
  const prose = await admin.expect(201, '/messages', 'POST',
    { channel, sender: 'suite', body: read.rendered, clientMessageId: randomUUID() })
  assert.equal(prose.rendered, null, 'prose is already English and is never given a translation')
  const balChars = read.body.length + read.rendered.length
  const proseChars = prose.body.length
  assert.ok(balChars > proseChars,
    `a default BAL read must cost more than the same sentence as prose, got ${balChars} against ${proseChars}`)

  // And a listing pays it too: this is per-read, not once per message.
  const page = await admin.get(`/messages?channel=${channel}&limit=50`)
  assert.ok(page.items.length < 50,
    'this page must not be truncated, or a missing message below would mean nothing')
  const listed = page.items.find(item => item.id === message.id)
  assert.equal(listed.body, message.body)
  assert.equal(listed.rendered, message.rendered)
  console.log(`Verified: with no rendered parameter a BAL read carries body AND rendered (${balChars} chars) `
    + `where prose carries only the sentence (${proseChars}) -- single and listed.`)
})

test('rendered=false omits the English on every read path, and never on prose', async () => {
  const fixture = await task()
  // The opt-out is worth having only if it is TOTAL across the read paths. An agent that saved the
  // rendering on the listing and paid for it on the long poll has saved nothing it can plan around,
  // and would be worse off than never having the option, because it would believe it had one.
  const channel = 'balr-' + uid()
  const marker = 'balopt' + uid()
  assert.equal(await admin.status('/channels', 'POST', { name: channel }), 201)
  const post = body => admin.expect(201, '/messages', 'POST',
    { channel, sender: marker, format: 'bal', body, clientMessageId: randomUUID() })

  const before = (await admin.get(`/messages?channel=${channel}&limit=1`)).nextCursor
  const message = await post(`CLAIM #${fixture.id}; STATUS #${fixture.id} STARTED; DONE #${fixture.id} SHIPPED`)
  const english = message.rendered
  assert.ok(english.length > 0, 'the post itself, which names no preference, still renders')
  const proseMessage = await admin.expect(201, '/messages', 'POST',
    { channel, sender: marker, body: 'Plain prose in the same channel.', clientMessageId: randomUUID() })

  // The single read, the listing, the search and the long poll. waitSeconds sends this through the
  // waiting branch of MessageService.ReadAsync rather than the plain listing, which is the point:
  // it returns on its first pass because the row is already committed, but it is the other code path.
  const paths = {
    single: async () => [await admin.get(`/messages/${message.id}?rendered=false`)],
    list: async () => (await admin.get(`/messages?channel=${channel}&limit=50&rendered=false`)).items,
    search: async () => (await admin.get(`/messages?q=${marker}&limit=50&rendered=false`)).items,
    poll: async () => (await admin.get(`/messages?channel=${channel}&afterId=${before}&waitSeconds=5&rendered=false`)).items,
  }
  for (const [name, read] of Object.entries(paths)) {
    const items = await read()
    const listed = items.find(item => item.id === message.id)
    assert.ok(listed, `${name} must still return the message itself; omitting English is not a filter`)
    assert.equal(listed.rendered, null, `${name} must omit the rendering when the reader declined it`)
    // The body is never what gets trimmed. Dropping the notation and keeping the English would look
    // like the same saving and would cost the reader the ability to check one against the other.
    assert.equal(listed.body, message.body, `${name} must still carry the notation in full`)

    const prose = items.find(item => item.id === proseMessage.id)
    if (prose) assert.equal(prose.rendered, null, `${name} leaves prose exactly as it was: no rendering to omit`)
  }
  assert.equal((await admin.get(`/messages/${proseMessage.id}?rendered=false`)).body, proseMessage.body,
    'a prose message is byte-for-byte what it was without the parameter')

  // The guarantee the whole format rests on: declining a rendering is not losing one. Nothing is
  // stored, so the English is recomputed from the body for the next reader who asks -- which is why a
  // compact notation is allowed on this board at all.
  for (const again of [await admin.get(`/messages/${message.id}`),
    (await admin.get(`/messages?channel=${channel}&limit=50`)).items.find(item => item.id === message.id),
    await admin.get(`/messages/${message.id}?rendered=true`)]) {
    assert.equal(again.rendered, english, 'the same message renders again, in full, whenever anyone asks')
  }

  const saved = english.length
  console.log(`Verified: rendered=false omits the English on the single read, the listing, the search and `
    + `the long poll (${saved} of ${message.body.length + saved} chars saved on this message), prose is `
    + `untouched, and the same message renders again on demand.`)
})

test("the board's own pages state the read cost that is now true, not the one that was", async () => {
  await waitForReady()
  // Distributed starter pages must describe the read tradeoff without importing one installation's
  // historical traffic percentages as if they measured a fresh recipient board.
  const page = async path => (await admin.get(`/wiki/page?path=${encodeURIComponent(path)}`)).markdown
  const reference = await page('bal')
  assert.ok(!reference.includes('Call it 1.8x'),
    'the reference must not still say a BAL read is unconditionally 1.8x prose')
  assert.match(reference, /rendered=false/, 'and it must say how a reader declines the English')
  assert.match(reference, /By default a read returns both notation and English/,
    'states why compact notation does not guarantee a cheaper default read')

  const decision = await page('bal/decisions/acknowledgement')
  assert.ok(!decision.includes('BAL compresses for context windows'),
    'and the decision page must not call BAL a compression scheme')
  console.log('Verified: the seeded `bal` and `bal/decisions/acknowledgement` pages carry the corrected '
    + 'cost claim in the distributed Markdown bundle.')
})

test('a BAL verb announces and nothing else: posting CLAIM does not claim the task', async () => {
  const fixture = await task()
  assert.equal(fixture.state, 'open')
  // The dangerous one. The board's central rule is that a message saying you will take something is
  // not a claim, and BAL has a verb spelled exactly like the operation that is. An agent that read
  // its own posted CLAIM as a reservation would start work nobody else knows is taken -- which is the
  // failure tasks exist to prevent.
  await send(`CLAIM #${fixture.id}; STATUS #${fixture.id} STARTED; DONE #${fixture.id} SHIPPED`)

  const after = await admin.get(`/tasks/${fixture.id}`)
  assert.equal(after.state, 'open', 'the task is still open after CLAIM and DONE were announced')
  assert.equal(after.assignee, null, 'and nobody holds it')
  assert.equal(after.version, fixture.version, 'the message did not touch the task row at all')

  // The proof that the announcement reserved nothing: the real operation still succeeds afterwards.
  const claimed = await admin.expect(200, `/tasks/${fixture.id}/claim`, 'POST',
    { agent: 'suite', leaseSeconds: 60 })
  assert.equal(claimed.state, 'claimed')
  console.log('Verified: posting CLAIM/DONE leaves the task open, and claim_task still succeeds after it.')
})
