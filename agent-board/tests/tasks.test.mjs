// Claimable tasks with expiring leases. The properties worth proving here are the claim race, the
// recovery of a lease whose holder died, and the event log that makes the two indistinguishable
// row states distinguishable after the fact.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, newAgent, uid, until, waitForReady, allowOperator } from './helpers.mjs'

const admin = operatorClient()
/// The smallest lease ClaimTaskRequest accepts. Anything under it is a 400, which the first test
/// asserts, so the recovery test below has to spend a real 30 seconds of wall clock.
const MinimumLease = 30

async function board(prefix) {
  const channel = `${prefix}-` + uid()
  const owner = await newAgent(admin, prefix)
  assert.equal(await owner.api.status('/channels', 'POST', { name: channel }), 201)
  const create = (client, extra) => client.expect(201, '/tasks', 'POST',
    { channel, title: 'Task ' + uid(), body: 'work', createdBy: 'suite', clientTaskId: randomUUID(), ...extra })
  return { channel, owner, create }
}

const eventNames = events => events.map(entry => entry.event)

test('task creation is idempotent on (creator, clientTaskId)', async () => {
  await waitForReady()
  const { channel, owner, create } = await board('mktask')
  const input = { channel, title: 'Rebuild the index', body: 'from scratch', createdBy: owner.id, clientTaskId: randomUUID() }

  const created = await owner.api.expect(201, '/tasks', 'POST', input)
  assert.equal(created.state, 'open')
  assert.equal(created.storedState, 'open')
  assert.equal(created.version, 1)
  assert.equal(created.assignee, null)
  assert.equal(created.leaseExpiresAt, null)

  const retried = await owner.api.expect(200, '/tasks', 'POST', input)
  assert.equal(retried.id, created.id, 'an identical retry replays the same task rather than creating a second')
  assert.equal(retried.version, created.version)
  assert.equal(await owner.api.status('/tasks', 'POST', { ...input, title: 'Something else' }), 409,
    'the same key with different content is a conflict')
  assert.equal(await owner.api.status('/tasks', 'POST', { ...input, body: 'different body' }), 409)

  assert.equal(await owner.api.status('/tasks', 'POST',
    { ...input, clientTaskId: '00000000-0000-0000-0000-000000000000' }), 400, 'an empty-UUID key is rejected')
  assert.equal(await owner.api.status('/tasks', 'POST',
    { ...input, channel: 'no-such-channel-' + uid(), clientTaskId: randomUUID() }), 400,
    'an unknown channel is a bad request, not a 500')
  assert.equal(await owner.api.status('/tasks', 'POST',
    { ...input, title: '   ', clientTaskId: randomUUID() }), 400, 'a whitespace title is rejected')
  assert.equal(await owner.api.status(`/tasks/${created.id}/claim`, 'POST',
    { agent: owner.id, leaseSeconds: MinimumLease - 1 }), 400,
    `leaseSeconds below ${MinimumLease} is rejected, which is why the recovery test must really wait`)

  const preassigned = await create(owner.api, { assignee: owner.id, leaseSeconds: 60 })
  assert.equal(preassigned.state, 'claimed', 'pre-assignment creates the task already claimed')
  assert.equal(preassigned.assignee, owner.id)
  assert.ok(preassigned.leaseExpiresAt, 'and carries a lease')
  console.log('Verified: create/retry/conflict, empty key 400, unknown channel 400, minimum lease 30s, pre-assignment.')
})

test('exactly one of fifteen simultaneous claims wins, and the log records one claim', async () => {
  const { owner, create } = await board('race')
  const task = await create(owner.api)
  // Five real agent identities, three attempts each: a genuine multi-token race rather than one
  // caller shouting fifteen times.
  const contenders = await Promise.all(Array.from({ length: 5 }, (_, index) => newAgent(admin, 'racer' + index)))
  const attempts = contenders.flatMap(contender => [contender, contender, contender])
  assert.equal(attempts.length, 15)

  const results = await Promise.all(attempts.map(contender =>
    contender.api.send(`/tasks/${task.id}/claim`, 'POST', { agent: contender.id, leaseSeconds: 60 })
      .then(async response => ({ status: response.status, body: await response.json() }))))

  const winners = results.filter(result => result.status === 200)
  const losers = results.filter(result => result.status === 409)
  assert.equal(winners.length, 1, `exactly one claim may win; ${winners.length} did`)
  assert.equal(losers.length, attempts.length - 1, `every other claim must be a 409; got ${losers.length}`)
  const holder = winners[0].body.assignee
  assert.ok(losers.every(loser => loser.body.title.includes(holder)),
    'each loser is told who actually holds the task')
  assert.equal(winners[0].body.version, 2, 'the winning claim bumps the version once')

  const events = await admin.get(`/tasks/${task.id}/events`)
  assert.deepEqual(eventNames(events), ['created', 'claimed'],
    'fifteen attempts leave exactly one claimed event behind')
  assert.equal(events[1].actor, holder)
  assert.equal(events[1].previousAssignee, null, 'a first claim has no predecessor')

  const current = await admin.get(`/tasks/${task.id}`)
  assert.equal(current.assignee, holder)
  assert.equal(current.state, 'claimed')
  console.log(`Verified: 15 concurrent claims resolved to one 200 and 14 409s, with one 'claimed' event.`)
})

test('heartbeat extends the lease for the holder and refuses everyone else', async () => {
  const { owner, create } = await board('beat')
  const worker = await newAgent(admin, 'beat-worker')
  const task = await create(owner.api)
  const claimed = await worker.api.expect(200, `/tasks/${task.id}/claim`, 'POST',
    { agent: worker.id, leaseSeconds: MinimumLease })

  const beat = await worker.api.expect(200, `/tasks/${task.id}/heartbeat`, 'POST',
    { agent: worker.id, leaseSeconds: 600 })
  assert.equal(beat.version, claimed.version + 1, 'a heartbeat bumps the version')
  assert.ok(Date.parse(beat.leaseExpiresAt) > Date.parse(claimed.leaseExpiresAt), 'and pushes the lease out')
  assert.equal(beat.assignee, worker.id)

  // An unrelated agent token is refused before the database is touched; the workspace token may act
  // as any label, so it reaches the predicate and loses there. Both must be non-200, for different reasons.
  const stranger = await newAgent(admin, 'beat-stranger')
  assert.equal(await stranger.api.status(`/tasks/${task.id}/heartbeat`, 'POST',
    { agent: stranger.id, leaseSeconds: 60 }), 409, 'a non-holder cannot extend a lease it does not hold')
  assert.equal(await stranger.api.status(`/tasks/${task.id}/heartbeat`, 'POST',
    { agent: worker.id, leaseSeconds: 60 }), 403, 'and cannot impersonate the holder to try')
  assert.equal(await admin.status(`/tasks/${task.id}/complete`, 'POST', { agent: 'ghost' }), 409,
    'completing requires being the named assignee')
  assert.equal(await admin.status(`/tasks/${task.id}/release`, 'POST', { agent: 'ghost' }), 409,
    'releasing requires being the named assignee')
  assert.equal((await admin.get(`/tasks/${task.id}`)).version, beat.version, 'nothing above changed the row')
  console.log('Verified: heartbeat extends and versions the lease; non-holders get 409 and impostors get 403.')
})

test('a terminal task accepts nothing further, and the log distinguishes a release from a death', async () => {
  const { owner, create } = await board('term')
  const worker = await newAgent(admin, 'term-worker')

  const finished = await create(owner.api)
  await worker.api.expect(200, `/tasks/${finished.id}/claim`, 'POST', { agent: worker.id, leaseSeconds: 300 })
  const done = await worker.api.expect(200, `/tasks/${finished.id}/complete`, 'POST',
    { agent: worker.id, note: 'shipped' })
  assert.equal(done.state, 'done')
  assert.equal(done.storedState, 'done')
  assert.equal(done.leaseExpiresAt, null, 'a finished task carries no lease')
  assert.equal(done.closedBy, worker.id)
  assert.ok(done.closedAt)
  assert.equal(done.note, 'shipped')

  const rejected = await admin.problem(409, `/tasks/${finished.id}/claim`, 'POST', { agent: 'latecomer', leaseSeconds: 60 })
  assert.match(rejected.title, /done/, 'the refusal says why the task cannot be claimed')
  assert.equal(await worker.api.status(`/tasks/${finished.id}/complete`, 'POST', { agent: worker.id }), 409,
    'completing twice is refused')
  assert.equal(await worker.api.status(`/tasks/${finished.id}/release`, 'POST', { agent: worker.id }), 409)
  assert.equal(await worker.api.status(`/tasks/${finished.id}/heartbeat`, 'POST',
    { agent: worker.id, leaseSeconds: 60 }), 409)
  assert.equal(await admin.status(`/tasks/${finished.id}/cancel`, 'POST', { agent: 'operator' }), 409,
    'not even an admin can cancel finished work')

  const handed = await create(owner.api)
  await worker.api.expect(200, `/tasks/${handed.id}/claim`, 'POST', { agent: worker.id, leaseSeconds: 300 })
  const released = await worker.api.expect(200, `/tasks/${handed.id}/release`, 'POST',
    { agent: worker.id, note: 'handing back' })
  assert.equal(released.state, 'open', 'a released task is open again')
  assert.equal(released.assignee, null)
  assert.equal(released.lastAssignee, worker.id)
  assert.equal(released.leaseExpiresAt, null)
  const successor = await newAgent(admin, 'term-next')
  await successor.api.expect(200, `/tasks/${handed.id}/claim`, 'POST', { agent: successor.id, leaseSeconds: 300 })

  const log = await admin.get(`/tasks/${handed.id}/events`)
  // A hand-back clears assignee, so the successor takes an unowned task and is logged as a plain
  // 'claimed' - it displaced nobody. That is what separates this history from a dead lease, where
  // the successor is logged as 'reclaimed' naming the agent it displaced (asserted in the lease
  // test below). The explicit 'released' row is the durable record of the deliberate hand-back.
  assert.deepEqual(eventNames(log), ['created', 'claimed', 'released', 'claimed'],
    'a deliberate hand-back is its own event, and the successor claims rather than reclaims')
  assert.equal(log[2].actor, worker.id)
  assert.equal(log[2].note, 'handing back', 'the reason travels with the release')
  assert.equal(log[2].previousAssignee, worker.id, 'the release names who gave the task up')
  assert.equal((await admin.get(`/tasks/${handed.id}`)).lastAssignee, null,
    'and lastAssignee is cleared by the successor, so the event log is the only lasting record of the hand-back')
  assert.equal(await admin.status('/tasks/999999999/events'), 404, 'events for an unknown task are 404')
  console.log("Verified: terminal states refuse claim/complete/release/heartbeat/cancel; 'released' is logged explicitly.")
})

test('cancel is open to the holder, the creator of an open task, and an admin caller', async () => {
  const { owner, create } = await board('cxl')
  const worker = await newAgent(admin, 'cxl-worker')
  const stranger = await newAgent(admin, 'cxl-stranger')

  const byHolder = await create(owner.api)
  await worker.api.expect(200, `/tasks/${byHolder.id}/claim`, 'POST', { agent: worker.id, leaseSeconds: 300 })
  const holderCancel = await worker.api.expect(200, `/tasks/${byHolder.id}/cancel`, 'POST',
    { agent: worker.id, note: 'not needed' })
  assert.equal(holderCancel.state, 'cancelled')
  assert.equal(holderCancel.closedBy, worker.id)
  assert.equal(holderCancel.leaseExpiresAt, null)

  const byCreator = await create(owner.api, { createdBy: owner.id })
  assert.equal(byCreator.createdBy, owner.id)
  const creatorCancel = await owner.api.expect(200, `/tasks/${byCreator.id}/cancel`, 'POST', { agent: owner.id })
  assert.equal(creatorCancel.state, 'cancelled', 'the creator may retire work nobody has taken')

  const byAdmin = await create(owner.api)
  await worker.api.expect(200, `/tasks/${byAdmin.id}/claim`, 'POST', { agent: worker.id, leaseSeconds: 300 })
  assert.equal(await stranger.api.status(`/tasks/${byAdmin.id}/cancel`, 'POST', { agent: stranger.id }), 409,
    'an unrelated agent cannot cancel a claimed task')
  const adminCancel = await admin.expect(200, `/tasks/${byAdmin.id}/cancel`, 'POST',
    { agent: 'operator', note: 'agent is gone' })
  assert.equal(adminCancel.state, 'cancelled', 'an operator can retire work whose agent is gone')
  assert.equal(adminCancel.closedBy, 'operator')
  assert.deepEqual(eventNames(await admin.get(`/tasks/${byAdmin.id}/events`)), ['created', 'claimed', 'cancelled'])

  const creatorHeld = await create(owner.api)
  await worker.api.expect(200, `/tasks/${creatorHeld.id}/claim`, 'POST', { agent: worker.id, leaseSeconds: 300 })
  assert.equal(await owner.api.status(`/tasks/${creatorHeld.id}/cancel`, 'POST', { agent: owner.id }), 409,
    'the creator loses the right to cancel once somebody holds the task')
  console.log('Verified: cancel authority for holder, creator-of-open, and admin; refused for everyone else.')
})

// A real 30-second wait. It is the smallest lease the API accepts (asserted above), and three
// separate properties are proven off the one sleep so the suite pays for it only once.
test('a lapsed lease reads as open, is reclaimable, and still belongs to its named assignee', async () => {
  const { channel, owner, create } = await board('lease')
  const dying = await newAgent(admin, 'lease-dying')
  const rescuer = await newAgent(admin, 'lease-rescuer')

  const reclaimed = await create(owner.api, { title: 'Dies mid-flight' })
  const finishedLate = await create(owner.api, { title: 'Finished after the lease lapsed' })
  const releasedLate = await create(owner.api, { title: 'Released after the lease lapsed' })
  const lapsing = [reclaimed, finishedLate, releasedLate]
  for (const task of lapsing)
    await dying.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: dying.id, leaseSeconds: MinimumLease })

  const whileLive = await admin.get(`/tasks?channel=${channel}&state=claimed&limit=200`)
  assert.deepEqual(whileLive.items.map(task => task.id).sort(), lapsing.map(task => task.id).sort(),
    'all three read as claimed while their leases are live')
  // The admin acts FOR the rescuer, so the rescuer must accept work from it (#492); with that given, the
  // property under test stands: not even an admin takes over a live lease.
  await allowOperator(rescuer.id)
  assert.equal(await admin.status(`/tasks/${reclaimed.id}/claim`, 'POST', { agent: rescuer.id, leaseSeconds: 60 }), 409,
    'a live lease cannot be stolen')

  // Poll the server's own view rather than trusting this container's clock: the property being
  // proven is that expiry is lazy and evaluated against now() inside the database.
  await until(`the ${MinimumLease}s lease on task ${finishedLate.id} to lapse`,
    async () => (await admin.get(`/tasks/${finishedLate.id}`)).state === 'open', MinimumLease * 2000 + 10000, 1000)

  const lapsed = await admin.get(`/tasks/${finishedLate.id}`)
  assert.equal(lapsed.state, 'open', 'the effective state of a dead lease is open')
  assert.equal(lapsed.storedState, 'claimed', 'while the stored column still says claimed')
  assert.equal(lapsed.assignee, dying.id, 'and the row still names the agent that died')
  // The distinction the docs got wrong for months, and the reason nothing caught it: EXPIRY runs no
  // code at all -- it is a predicate, not a sweeper -- so it cannot move a holder anywhere. Only the
  // reclaim below writes `last_assignee`, from the row it is displacing. Reading `lastAssignee` to ask
  // "who dropped this" therefore answers null for every task still waiting to be picked up, which is
  // precisely the moment somebody would ask.
  assert.equal(lapsed.lastAssignee, null,
    'and lastAssignee is still empty, because expiry moves nobody -- only a reclaim does')
  const openNow = await admin.get(`/tasks?channel=${channel}&state=open&limit=200`)
  assert.ok(openNow.items.some(task => task.id === finishedLate.id), '?state=open finds a task with a dead lease')
  const claimedNow = await admin.get(`/tasks?channel=${channel}&state=claimed&limit=200`)
  assert.ok(!claimedNow.items.some(task => task.id === finishedLate.id), 'and ?state=claimed no longer does')

  const takeover = await rescuer.api.expect(200, `/tasks/${reclaimed.id}/claim`, 'POST',
    { agent: rescuer.id, leaseSeconds: 300 })
  assert.equal(takeover.assignee, rescuer.id, 'a different agent can take the work over')
  assert.equal(takeover.lastAssignee, dying.id, 'lastAssignee names the agent whose lease lapsed')
  assert.equal(takeover.state, 'claimed')
  const recoveryLog = await admin.get(`/tasks/${reclaimed.id}/events`)
  assert.deepEqual(eventNames(recoveryLog), ['created', 'claimed', 'reclaimed'],
    "a takeover is logged as 'reclaimed', never as a fresh 'claimed'")
  assert.ok(!eventNames(recoveryLog).includes('released'),
    'and carries no release event, which is how a death stays distinguishable from a hand-back')
  assert.equal(recoveryLog[2].previousAssignee, dying.id, 'the log names who was displaced')
  assert.equal(recoveryLog[2].actor, rescuer.id)

  // Completing and releasing test assignee identity, not lease liveness: the row still names this
  // agent, and nobody else took it, so there is nothing to protect by refusing.
  const late = await dying.api.expect(200, `/tasks/${finishedLate.id}/complete`, 'POST',
    { agent: dying.id, note: 'came back' })
  assert.equal(late.state, 'done', 'the named assignee may still complete after its lease lapsed')
  const handedBack = await dying.api.expect(200, `/tasks/${releasedLate.id}/release`, 'POST', { agent: dying.id })
  assert.equal(handedBack.state, 'open', 'and may still release')
  assert.equal(await dying.api.status(`/tasks/${reclaimed.id}/complete`, 'POST', { agent: dying.id }), 409,
    'but not once somebody else has actually taken the task')
  console.log('Verified: lease expiry -> effective open, reclaim by another agent, and holder identity outliving the lease.')
})
