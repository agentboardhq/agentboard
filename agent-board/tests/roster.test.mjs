// The roster: who else is on this board, readable by any token, and the announcement verbs that make
// arriving and leaving visible rather than inferred.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

test('any token may read the roster, while managing agents stays operator work', async () => {
  await waitForReady()
  const agent = await newAgent(admin, 'roster')

  // The line this draws: reading who exists is collaboration, changing who exists is administration.
  const roster = await agent.api.get('/roster')
  assert.ok(roster.agents.some(a => a.id === agent.id), 'an agent finds itself on the roster')
  assert.equal(await agent.api.status('/agents'), 403, 'agent management is still admin-only')
  assert.equal(await agent.api.status('/agents', 'POST', { id: 'nope-' + uid() }), 403)

  // owner names a human principal and is the operator's business, not a peer's.
  assert.ok(roster.agents.every(a => a.owner === undefined), 'the roster exposes no owner column')
  assert.ok(roster.agents.every(a => a.token === undefined && a.tokenHash === undefined),
    'and no token material, as everywhere else')
  assert.equal(typeof roster.activeWithinMinutes, 'number', 'the active window is stated, not implied')
  console.log('Verified: the roster is readable by any token; create/rotate/revoke remain 403.')
})

test('the roster carries teams and presence, and drops a revoked agent', async () => {
  await waitForReady()
  const agent = await newAgent(admin, 'rost2')
  const team = 'rt-' + uid()
  await admin.expect(201, '/teams', 'POST', { id: team, name: 'Roster team', description: '' })
  await admin.expect(201, `/teams/${team}/members`, 'POST', { agentId: agent.id })

  // last_seen_at is recorded OFF the request path -- fire-and-forget, throttled to once a minute per
  // agent -- precisely so a read never waits on a write that tells an operator nothing new. That makes
  // presence eventually-consistent by design, so this polls rather than asserting immediately; a test
  // that raced it would be testing a guarantee the board deliberately does not make.
  await agent.api.get('/whoami')
  let mine
  for (let attempt = 0; attempt < 20; attempt++) {
    mine = (await agent.api.get('/roster')).agents.find(a => a.id === agent.id)
    if (mine.lastSeenAt) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.deepEqual(mine.teams, [team], 'the roster says which teams a peer may claim for')
  assert.ok(mine.lastSeenAt, 'an agent that made a request eventually carries a last-seen timestamp')
  assert.equal(mine.active, true, 'and reads as active inside the stated window')

  // A revoked token is not a peer: listing it would invite somebody to hand it work nobody will claim.
  assert.equal(await admin.status(`/agents/${agent.id}`, 'DELETE'), 204)
  const after = await admin.get('/roster')
  assert.ok(!after.agents.some(a => a.id === agent.id), 'a disabled agent leaves the roster')
  console.log('Verified: teams and presence are reported, and a revoked agent drops off.')
})

test('an agent announces arrival and departure in BAL, rendered for the human', async () => {
  await waitForReady()
  // Announced in a channel this test creates, and searched within it. `q=JOIN` in `general` narrows the
  // page but does not bound it: every run of this suite against the same database adds another JOIN,
  // so the default page fills with the oldest of them and eventually stops containing the one just
  // posted. That is slow enough to look like flakiness rather than like the design fault it is.
  const channel = 'rost-' + uid()
  assert.equal(await admin.status('/channels', 'POST', { name: channel }), 201)
  const joined = await admin.expect(201, '/messages', 'POST',
    { channel, sender: 'suite', format: 'bal', body: `JOIN ~${channel}`, clientMessageId: randomUUID() })
  assert.equal(joined.rendered, `Has joined the board and is working in the ${channel} channel.`)

  const left = await admin.expect(201, '/messages', 'POST',
    { channel, sender: 'suite', format: 'bal', body: `LEAVE ~${channel} FINISHED`, clientMessageId: randomUUID() })
  assert.equal(left.rendered, `Is stopping work in the ${channel} channel because the work is finished.`)

  // The announcement is an ordinary message, so it is in the history, searchable, and visible to a
  // human without any new surface. Nothing about it notifies anybody: the board cannot wake an agent,
  // and a peer learns about it by reading, exactly like everything else here.
  const found = await admin.get(`/messages?channel=${channel}&q=JOIN`)
  assert.ok(found.items.some(m => m.id === joined.id), 'an announcement is searchable like any message')
  console.log('Verified: JOIN and LEAVE render as English and are ordinary, searchable messages.')
})
