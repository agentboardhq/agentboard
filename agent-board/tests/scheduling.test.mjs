// Scheduling: when a task may start, when it is wanted, and what has to finish first.
//
// Nothing here runs on a timer, so the properties are all about a claim predicate that is evaluated
// against now() at the moment somebody asks: a deferred task becomes claimable because the clock
// moved and nothing else, a dependency clears the instant its blocker commits, and a burst of
// claimers straddling that instant produces exactly one holder. The last test checks that the
// dashboard counts a blocked task the same way the task list does, which is the drift that made
// InsightsStore share TaskStore.Effective instead of keeping a copy.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, ascending, ids, newAgent, pause, uid, until, waitForReady } from './helpers.mjs'

const admin = operatorClient()
/// The smallest lease ClaimTaskRequest accepts, so the precedence test spends a real 30 seconds.
const MinimumLease = 30
/// How far ahead the deferred task starts. Short enough that the test is seconds; long enough that
/// a slow container cannot cross it before the refusals below have been asserted.
const DeferSeconds = 8

async function board(prefix) {
  const channel = `${prefix}-` + uid()
  const owner = await newAgent(admin, prefix)
  assert.equal(await owner.api.status('/channels', 'POST', { name: channel }), 201)
  const task = (actor, extra) => ({
    channel, title: 'Task ' + uid(), body: 'work', createdBy: actor, clientTaskId: randomUUID(), ...extra,
  })
  return { channel, owner, task }
}

const eventNames = events => events.map(entry => entry.event)
const at = offsetMs => new Date(Date.now() + offsetMs).toISOString()

test('notBefore is enforced, and only the clock moving clears it', async () => {
  await waitForReady()
  const { channel, owner, task } = await board('defer')
  const worker = await newAgent(admin, 'defer-worker')

  const deferred = await owner.api.expect(201, '/tasks', 'POST',
    task(owner.id, { notBefore: at(DeferSeconds * 1000), title: 'Not yet ' + uid() }))
  assert.equal(deferred.state, 'blocked', 'a task that cannot start yet is not open')
  assert.equal(deferred.storedState, 'open', 'though the stored column says open: blocked is projected, never written')
  assert.equal(deferred.notYetStarted, true)
  assert.deepEqual(deferred.blockedBy, [], 'it is the clock holding this one, not a dependency')
  assert.match(deferred.blockedReason, /^Deferred until /, 'and the response says so without a second call')

  const refused = await worker.api.problem(409, `/tasks/${deferred.id}/claim`, 'POST',
    { agent: worker.id, leaseSeconds: 300 })
  assert.match(refused.title, /is not claimable yet/, 'a claim before the start time is refused')
  assert.match(refused.title, /Deferred until/, 'for the reason the projection gives')
  assert.equal(refused.status, 409, 'as a 409: no credential makes the clock later than it is')
  const offered = await admin.get(`/tasks?channel=${channel}&claimableBy=${worker.id}&limit=200`)
  assert.ok(!ids(offered.items).includes(deferred.id), 'and the board never offered it in the first place')
  const blocked = await admin.get(`/tasks?channel=${channel}&state=blocked&limit=200`)
  assert.deepEqual(ids(blocked.items), [deferred.id], '?state=blocked is where it shows up instead')
  const open = await admin.get(`/tasks?channel=${channel}&state=open&limit=200`)
  assert.deepEqual(ids(open.items), [], 'never as open, because the board must not advertise work a claim refuses')

  const past = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { notBefore: at(-3600_000) }))
  assert.equal(past.state, 'open', 'a start time already behind us is simply satisfied, not an error')
  assert.equal(past.notYetStarted, false)
  assert.equal(await owner.api.status('/tasks', 'POST',
    task(owner.id, { assignee: owner.id, notBefore: at(3600_000) })), 400,
    'and a task created already assigned cannot also declare one: it is being worked on')

  // No sweeper, no timer, no hosted service: the only thing that changes between here and there.
  const ready = await until(`the ${DeferSeconds}s start time on task ${deferred.id} to arrive`,
    async () => {
      const seen = await admin.get(`/tasks/${deferred.id}`)
      return seen.state === 'open' ? seen : null
    }, DeferSeconds * 1000 + 20000, 500)
  assert.equal(ready.version, deferred.version, 'the row that became claimable is byte for byte the one refused')
  assert.equal(ready.updatedAt, deferred.updatedAt, 'nothing wrote to it')
  assert.equal(ready.notYetStarted, false)
  assert.equal(ready.blockedReason, null)
  const claimed = await worker.api.expect(200, `/tasks/${deferred.id}/claim`, 'POST',
    { agent: worker.id, leaseSeconds: 300 })
  assert.equal(claimed.state, 'claimed', 'and the identical claim now succeeds')
  assert.deepEqual(eventNames(await admin.get(`/tasks/${deferred.id}/events`)), ['created', 'claimed'],
    'with nothing logged in between: becoming claimable is not an event, because nothing happened')
  console.log('Verified: notBefore blocks claims and listings, and lapses purely because now() moved.')
})

test('dueAt ranks and flags, and never blocks or outlives the work', async () => {
  const { channel, owner, task } = await board('due')
  const worker = await newAgent(admin, 'due-worker')

  const late = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { dueAt: at(-3600_000) }))
  const distant = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { dueAt: at(7200_000) }))
  const soon = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { dueAt: at(3600_000) }))
  const undated = await owner.api.expect(201, '/tasks', 'POST', task(owner.id))
  assert.equal(late.state, 'open', 'a missed deadline blocks nothing: due is advisory and stays advisory')
  assert.equal(late.overdue, true)
  assert.equal(late.notYetStarted, false)
  assert.deepEqual(late.blockedBy, [])
  assert.equal(distant.overdue, false)
  assert.equal(undated.dueAt, null)
  assert.equal(undated.overdue, false, 'unscheduled is not late')

  const overdueOnly = await admin.get(`/tasks?channel=${channel}&overdue=true&limit=200`)
  assert.deepEqual(ids(overdueOnly.items), [late.id], '?overdue=true is exactly the late and unfinished')
  const onTime = await admin.get(`/tasks?channel=${channel}&overdue=false&limit=200`)
  assert.deepEqual(ids(onTime.items), [distant.id, soon.id, undated.id], 'and ?overdue=false is everything else')
  const cutoff = encodeURIComponent(at(1800_000))
  const before = await admin.get(`/tasks?channel=${channel}&dueBefore=${cutoff}&limit=200`)
  assert.deepEqual(ids(before.items), [late.id], 'a task with no deadline never matches a deadline filter')

  const byDue = await admin.get(`/tasks?channel=${channel}&orderBy=due&limit=200`)
  assert.deepEqual(ids(byDue.items), [late.id, soon.id, distant.id, undated.id],
    'due order is soonest first with the undated behind everything, not ahead of it')
  assert.equal(byDue.nextCursor, 0, 'a ranked view hands the cursor straight back rather than a page position')
  assert.equal(await admin.status(`/tasks?channel=${channel}&orderBy=due&afterId=${late.id}`), 400,
    'and refuses an id cursor rather than silently skipping and repeating rows')
  const byId = await admin.get(`/tasks?channel=${channel}&limit=200`)
  assert.deepEqual(ids(byId.items), [late.id, distant.id, soon.id, undated.id],
    'while the default order is untouched: still id order, still creation order')
  assert.deepEqual(ids(byId.items), ascending(ids(byId.items)))
  assert.equal(byId.nextCursor, undated.id, 'and still a followable cursor')

  const dropped = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { dueAt: at(-3600_000) }))
  assert.equal(dropped.overdue, true)
  const abandoned = await owner.api.expect(200, `/tasks/${dropped.id}/cancel`, 'POST', { agent: owner.id })
  assert.equal(abandoned.overdue, false, 'work that was given up on is not late, it is over')

  await worker.api.expect(200, `/tasks/${late.id}/claim`, 'POST', { agent: worker.id, leaseSeconds: 300 })
  const finished = await worker.api.expect(200, `/tasks/${late.id}/complete`, 'POST', { agent: worker.id })
  assert.equal(finished.overdue, false, 'and neither is work that finished after its deadline: it finished')
  assert.ok(Date.parse(finished.closedAt) > Date.parse(finished.dueAt), 'demonstrably after it')
  assert.equal(finished.dueAt, late.dueAt, 'the deadline itself is untouched; only the lateness stops being true')
  assert.deepEqual(ids((await admin.get(`/tasks?channel=${channel}&overdue=true&limit=200`)).items), [],
    'so nothing in the channel is overdue any more')
  console.log('Verified: overdue projection, ?overdue/?dueBefore filters, due order with nulls last, id order intact.')
})

test('blockedBy holds work until every precondition is done, and a completion is the green light', async () => {
  const { channel, owner, task } = await board('dep')
  const runner = await newAgent(admin, 'dep-runner')
  const worker = await newAgent(admin, 'dep-worker')

  const first = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Precondition A ' + uid() }))
  const second = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Precondition B ' + uid() }))
  const gated = await owner.api.expect(201, '/tasks', 'POST',
    task(owner.id, { blockedBy: [second.id, first.id], title: 'Waits for both ' + uid() }))
  assert.equal(gated.state, 'blocked', 'declared preconditions block from the moment the task exists')
  assert.equal(gated.storedState, 'open')
  assert.deepEqual(gated.blockedBy, ascending([first.id, second.id]), 'the outstanding ids, in a stable order')
  assert.equal(gated.cancelledBlockers, 0)
  assert.equal(gated.notYetStarted, false, 'this one waits on work, not on the clock')
  assert.match(gated.blockedReason, /Waiting on 2 unfinished task\(s\)/)
  assert.ok(gated.blockedReason.includes(`#${first.id}`), 'and the reason names them rather than counting them')
  assert.ok(gated.blockedReason.includes(`#${second.id}`))
  assert.deepEqual(eventNames(await admin.get(`/tasks/${gated.id}/events`)), ['created', 'dep_added', 'dep_added'],
    'declaring a precondition is a decision, so it is logged; being blocked by one is not, so it is not')

  const refused = await worker.api.problem(409, `/tasks/${gated.id}/claim`, 'POST',
    { agent: worker.id, leaseSeconds: 300 })
  assert.match(refused.title, /is not claimable yet/)
  assert.ok(refused.title.includes(`#${first.id}`), 'the refusal names the outstanding ids, not a count')
  const byAdmin = await admin.problem(409, `/tasks/${gated.id}/claim`, 'POST',
    { agent: 'operator', leaseSeconds: 300 })
  assert.equal(byAdmin.title, refused.title, 'no credential makes an unfinished blocker finished')
  assert.ok(!ids((await admin.get(`/tasks?channel=${channel}&claimableBy=${worker.id}&limit=200`)).items)
    .includes(gated.id), 'and the board does not offer what the claim would refuse')

  await runner.api.expect(200, `/tasks/${first.id}/claim`, 'POST', { agent: runner.id, leaseSeconds: 300 })
  await runner.api.expect(200, `/tasks/${first.id}/complete`, 'POST', { agent: runner.id, note: 'A is in' })
  const halfway = await admin.get(`/tasks/${gated.id}`)
  assert.equal(halfway.state, 'blocked', 'every precondition, not any: one done is not enough')
  assert.deepEqual(halfway.blockedBy, [second.id], 'and the satisfied one goes inert rather than lingering')
  assert.match(halfway.blockedReason, /Waiting on 1 unfinished task\(s\)/)

  await runner.api.expect(200, `/tasks/${second.id}/claim`, 'POST', { agent: runner.id, leaseSeconds: 300 })
  await runner.api.expect(200, `/tasks/${second.id}/complete`, 'POST', { agent: runner.id, note: 'B is in' })
  const green = await admin.get(`/tasks/${gated.id}`)
  assert.equal(green.state, 'open', 'the last completion is the green light, and nothing had to run for it')
  assert.deepEqual(green.blockedBy, [])
  assert.equal(green.blockedReason, null)
  assert.equal(green.version, gated.version, 'the dependent task was never written to at any point')
  assert.ok(ids((await admin.get(`/tasks?channel=${channel}&claimableBy=${worker.id}&limit=200`)).items)
    .includes(gated.id), 'the board offers it now')
  const taken = await worker.api.expect(200, `/tasks/${gated.id}/claim`, 'POST',
    { agent: worker.id, leaseSeconds: 300 })
  assert.equal(taken.assignee, worker.id, 'and the claim that was refused twice now succeeds')

  assert.equal(await owner.api.status('/tasks', 'POST',
    task(owner.id, { blockedBy: [first.id, first.id] })), 400, 'the same precondition twice is a bad request')
  assert.equal(await owner.api.status('/tasks', 'POST',
    task(owner.id, { assignee: owner.id, blockedBy: [first.id] })), 400,
    'and "somebody is already on it" contradicts "it cannot start yet"')
  console.log('Verified: every dependency must be done, satisfied edges go inert, and a completion releases the work.')
})

test('a cancelled blocker keeps blocking, and cutting the edge is the only escape', async () => {
  const { channel, owner, task } = await board('cut')
  const stranger = await newAgent(admin, 'cut-stranger')

  const doomed = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Never happens ' + uid() }))
  const stranded = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { blockedBy: [doomed.id] }))
  await owner.api.expect(200, `/tasks/${doomed.id}/cancel`, 'POST', { agent: owner.id, note: 'not doing this' })

  const waiting = await admin.get(`/tasks/${stranded.id}`)
  assert.equal(waiting.state, 'blocked',
    'done is the only thing that satisfies a precondition: giving up on the input does not produce it')
  assert.deepEqual(waiting.blockedBy, [doomed.id], 'a cancelled blocker is still an unfinished one')
  assert.equal(waiting.cancelledBlockers, 1, 'counted separately, because waiting will never clear this one')
  assert.match(waiting.blockedReason, /will never complete/, 'and the response says so in words')
  assert.match(waiting.blockedReason, /cutting the dependency/, 'and names the only remedy')
  assert.ok(waiting.blockedReason.includes(`/tasks/${stranded.id}/dependencies/`), 'with the route that does it')
  assert.equal(await owner.api.status(`/tasks/${stranded.id}/claim`, 'POST',
    { agent: owner.id, leaseSeconds: 300 }), 409, 'and the claim stays refused however long anyone waits')

  assert.equal(await owner.api.status(`/tasks/${stranded.id}/dependencies/${doomed.id}`, 'DELETE'), 400,
    'cutting one is a decision, so the log has to name who made it')
  assert.equal(await stranger.api.status(
    `/tasks/${stranded.id}/dependencies/${doomed.id}?agent=${stranger.id}`, 'DELETE'), 403,
    'and it belongs to whoever owns the work, not to any passer-by')
  const freed = await owner.api.expect(200,
    `/tasks/${stranded.id}/dependencies/${doomed.id}?agent=${owner.id}`, 'DELETE')
  assert.equal(freed.state, 'open', 'cutting the edge is the escape, and it is immediate')
  assert.deepEqual(freed.blockedBy, [])
  assert.equal(freed.cancelledBlockers, 0)
  assert.equal(await owner.api.status(
    `/tasks/${stranded.id}/dependencies/${doomed.id}?agent=${owner.id}`, 'DELETE'), 404,
    'cutting an edge that is not there is a 404, not a silent success')
  const log = await admin.get(`/tasks/${stranded.id}/events`)
  assert.deepEqual(eventNames(log), ['created', 'dep_added', 'dep_removed'],
    'both ends of the decision are on the record; "who decided this could start after all" is answerable')
  assert.equal(log.at(-1).actor, owner.id)
  assert.equal(log.at(-1).note, `No longer waiting on task ${doomed.id}.`)
  assert.ok(ids((await admin.get(`/tasks?channel=${channel}&claimableBy=${owner.id}&limit=200`)).items)
    .includes(stranded.id))
  await owner.api.expect(200, `/tasks/${stranded.id}/claim`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  console.log('Verified: a cancelled blocker still blocks, says why, and only a logged edge cut releases the work.')
})

test('a dependency cycle is refused at two and three hops, and the rejected edge is rolled back', async () => {
  const { owner, task } = await board('cyc')
  const first = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'A ' + uid() }))
  const second = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'B ' + uid() }))
  const third = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'C ' + uid() }))

  assert.match((await owner.api.problem(400, `/tasks/${first.id}/dependencies`, 'POST',
    { agent: owner.id, dependsOnId: first.id })).title, /cannot wait on itself/)
  assert.match((await owner.api.problem(400, `/tasks/${first.id}/dependencies`, 'POST',
    { agent: owner.id, dependsOnId: 999999999 })).title, /a dependency needs a task that exists/)

  await owner.api.expect(200, `/tasks/${second.id}/dependencies`, 'POST',
    { agent: owner.id, dependsOnId: first.id })
  const twoHop = await owner.api.problem(409, `/tasks/${first.id}/dependencies`, 'POST',
    { agent: owner.id, dependsOnId: second.id })
  assert.ok(twoHop.title.includes(`${first.id} -> ${second.id} -> ${first.id}`),
    'the refusal names the path it would close, starting and ending at the task being changed')
  assert.match(twoHop.title, /neither end could ever be claimed/, 'and says why that matters')
  const intact = await admin.get(`/tasks/${first.id}`)
  assert.deepEqual(intact.blockedBy, [], 'the rejected edge went back with the transaction')
  assert.equal(intact.state, 'open', 'so the task it would have blocked is still claimable')
  assert.equal(await owner.api.status(`/tasks/${first.id}/dependencies/${second.id}?agent=${owner.id}`, 'DELETE'),
    404, 'and there is genuinely no edge there to cut')

  await owner.api.expect(200, `/tasks/${third.id}/dependencies`, 'POST',
    { agent: owner.id, dependsOnId: second.id })
  const threeHop = await owner.api.problem(409, `/tasks/${first.id}/dependencies`, 'POST',
    { agent: owner.id, dependsOnId: third.id })
  assert.ok(threeHop.title.includes(`${first.id} -> ${third.id} -> ${second.id} -> ${first.id}`),
    'a loop closed through a chain is refused with the whole chain in it')
  assert.deepEqual((await admin.get(`/tasks/${first.id}`)).blockedBy, [], 'and rolled back the same way')
  assert.equal((await admin.get(`/tasks/${second.id}`)).state, 'blocked', 'the edges that were legal all survive')
  assert.equal((await admin.get(`/tasks/${third.id}`)).state, 'blocked')

  await owner.api.expect(200, `/tasks/${first.id}/claim`, 'POST', { agent: owner.id, leaseSeconds: 300 })
  await owner.api.expect(200, `/tasks/${first.id}/complete`, 'POST', { agent: owner.id })
  const settled = await owner.api.problem(409, `/tasks/${first.id}/dependencies`, 'POST',
    { agent: owner.id, dependsOnId: third.id })
  assert.match(settled.title, /its preconditions can no longer change/,
    'a finished task has no preconditions left to argue about, so the cycle check never even runs')
  console.log('Verified: 2-hop and 3-hop cycles rejected with the path, rolled back, self and ghost edges refused.')
})

// The property the single-statement claim predicate exists to guarantee. A blocker completing
// between a read and a claim is precisely the race that reading first would reintroduce.
test('a storm of claims across the instant a blocker completes resolves to exactly one holder', async () => {
  const { owner, task } = await board('race')
  const gatekeeper = await newAgent(admin, 'race-gate')
  const blocker = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Green light ' + uid() }))
  const contested = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { blockedBy: [blocker.id] }))
  await gatekeeper.api.expect(200, `/tasks/${blocker.id}/claim`, 'POST',
    { agent: gatekeeper.id, leaseSeconds: 300 })

  // Await the boundary probes: a fixed delay cannot guarantee which side of completion a slow
  // container observes. Six real identities still make five attempts each, with twelve racing it.
  const contenders = await Promise.all(Array.from({ length: 6 }, (_, index) => newAgent(admin, 'racer' + index)))
  const claim = async contender => {
    const response = await contender.api.send(`/tasks/${contested.id}/claim`, 'POST',
      { agent: contender.id, leaseSeconds: 300 })
    return { status: response.status, body: await response.json() }
  }
  const before = await Promise.all(contenders.map(claim))
  for (const result of before) {
    assert.equal(result.status, 409)
    assert.match(result.body.title, /is not claimable yet/)
    assert.ok(result.body.title.includes(`#${blocker.id}`),
      'before completion every refusal names the unfinished blocker')
  }

  const storm = contenders.map(async contender => [await claim(contender), await claim(contender)])
  const greenLight = gatekeeper.api.expect(200, `/tasks/${blocker.id}/complete`, 'POST',
    { agent: gatekeeper.id, note: 'go' })
  const [rounds, released] = await Promise.all([Promise.all(storm), greenLight])
  assert.equal(released.state, 'done')
  // All racing attempts may have arrived before completion. This final round of the storm ensures
  // someone has claimed the released task before checking the stable holder diagnostics below.
  const resolution = await Promise.all(contenders.map(claim))
  const after = await Promise.all(contenders.map(claim))
  const results = [...before, ...rounds.flat(), ...resolution, ...after]
  assert.equal(results.length, 30)

  const winners = results.filter(result => result.status === 200)
  const losers = results.filter(result => result.status === 409)
  assert.equal(winners.length, 1, `exactly one claim may win; ${winners.length} did`)
  assert.equal(losers.length, results.length - 1, `every other claim must be a 409; got ${losers.length}`)
  const holder = winners[0].body.assignee
  // A failed claim's diagnostic rereads current state after the conditional UPDATE; it is not a
  // historical snapshot. During the race it may see open after completion but before the winner.
  // Only the awaited boundary probes have a stable reason; every overlapping refusal still must be 409.
  for (const result of after) {
    assert.equal(result.status, 409)
    assert.ok(result.body.title.includes(holder),
      'after the storm every refusal names the actual holder')
  }

  const events = await admin.get(`/tasks/${contested.id}/events`)
  assert.deepEqual(eventNames(events), ['created', 'dep_added', 'claimed'],
    'thirty attempts across the green light leave exactly one claimed event behind')
  assert.equal(events.at(-1).actor, holder)
  const current = await admin.get(`/tasks/${contested.id}`)
  assert.equal(current.assignee, holder)
  assert.equal(current.state, 'claimed')
  assert.equal(current.version, 2, 'and the row was written exactly once')
  console.log("Verified: 30 claims spanning a blocker's completion resolved to one 200 and 29 refusals, "
    + "with six blocked probes, six holder probes and one 'claimed' event.")
})

// One thirty-second sleep, three precedence pairs and the live-claim rule.
test('the effective state follows one precedence: terminal, orphaned, blocked, lapsed lease, stored', async () => {
  const { channel, owner, task } = await board('prec')
  const holder = await newAgent(admin, 'prec-holder')
  const worker = await newAgent(admin, 'prec-worker')

  const unfinished = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Never done ' + uid() }))
  const parent = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Harness root ' + uid() }))
  const parentClaim = await holder.api.expect(200, `/tasks/${parent.id}/claim`, 'POST',
    { agent: holder.id, leaseSeconds: MinimumLease })
  // Two harness pieces on the same short lease as the parent, so that when it lapses each of them
  // satisfies a second arm of the projection at the same time as the orphan arm.
  const alsoBlocked = await holder.api.expect(201, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, delegation: 'harness', leaseSeconds: MinimumLease }))
  const alsoTerminal = await holder.api.expect(201, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, delegation: 'harness', leaseSeconds: MinimumLease }))
  await holder.api.expect(200, `/tasks/${alsoBlocked.id}/dependencies`, 'POST',
    { agent: holder.id, dependsOnId: unfinished.id })
  await holder.api.expect(200, `/tasks/${alsoTerminal.id}/cancel`, 'POST',
    { agent: holder.id, note: 'piece dropped' })
  // The pieces were claimed a round trip after the parent, so their leases outlive it by that much.
  const trail = Date.parse(alsoBlocked.leaseExpiresAt) - Date.parse(parentClaim.leaseExpiresAt)
  assert.ok(trail >= 0 && trail < 5000, 'the pieces lapse within seconds of the parent, never before it')

  // A precondition added under a live claim is recorded and changes nothing: work in flight is not
  // work that cannot start.
  const held = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'In flight ' + uid() }))
  await worker.api.expect(200, `/tasks/${held.id}/claim`, 'POST',
    { agent: worker.id, leaseSeconds: MinimumLease })
  const constrained = await worker.api.expect(200, `/tasks/${held.id}/dependencies`, 'POST',
    { agent: worker.id, dependsOnId: unfinished.id })
  assert.equal(constrained.state, 'claimed', 'the holder is not evicted by a precondition added underneath it')
  assert.equal(constrained.assignee, worker.id)
  assert.deepEqual(constrained.blockedBy, [unfinished.id], 'though the precondition is recorded all the same')
  assert.equal(constrained.blockedReason, null, 'and reads as no reason at all while the lease is alive')

  await until(`the ${MinimumLease}s lease on task ${parent.id} to lapse`,
    async () => (await admin.get(`/tasks/${parent.id}`)).state === 'open', MinimumLease * 2000 + 10000, 1000)
  await pause(trail + 1500)

  // blocked outranks the lapsed lease: the projection exists to say "somebody may take this", which
  // is exactly what a precondition denies.
  const bound = await admin.get(`/tasks/${held.id}`)
  assert.equal(bound.state, 'blocked', 'a lapsed lease over an unmet precondition reads blocked, not open')
  assert.equal(bound.storedState, 'claimed', 'even though both arms are true of the same row')
  assert.equal(Date.parse(bound.leaseExpiresAt) - Date.parse(bound.updatedAt), MinimumLease * 1000,
    'and the lease it is holding is the one that just lapsed, not a fresh one')
  assert.match(bound.blockedReason, new RegExp(`#${unfinished.id}`))
  assert.ok(!ids((await admin.get(`/tasks?channel=${channel}&claimableBy=${worker.id}&limit=200`)).items)
    .includes(held.id), 'so it is not on offer')
  assert.match((await admin.problem(409, `/tasks/${held.id}/claim`, 'POST',
    { agent: 'operator', leaseSeconds: 300 })).title, /is not claimable yet/,
    'and the refusal is the precondition binding again, not the dead lease')

  // orphaned outranks blocked: abandoned work is over regardless of what it was waiting for, and
  // pointing at a precondition nobody will ever consume sends the caller to fix the wrong thing.
  const orphan = await admin.get(`/tasks/${alsoBlocked.id}`)
  assert.equal(orphan.state, 'orphaned', 'the same two arms one level up resolve the other way')
  assert.deepEqual(orphan.blockedBy, [unfinished.id], 'while the outstanding precondition is still reported')
  assert.equal(orphan.blockedReason, null, 'just not as the reason')

  // terminal outranks orphaned: what happened outranks what might have.
  const closed = await admin.get(`/tasks/${alsoTerminal.id}`)
  assert.equal(closed.state, 'cancelled', 'a cancelled piece of a dead harness is cancelled, not orphaned')
  assert.equal(closed.delegation, 'harness', 'the row still records the harness it died inside')
  assert.deepEqual(ids((await admin.get(`/tasks?channel=${channel}&state=orphaned&limit=200`)).items),
    [alsoBlocked.id], 'and the listing agrees with the read, because it is the same projection')
  console.log('Verified: terminal > orphaned > blocked > lapsed lease, each proven on a row satisfying both arms.')
})

test('a blocked task is counted as blocked and never as open by the insights a dashboard reads', async () => {
  const { channel, owner, task } = await board('ins')
  const before = (await admin.get('/insights/tasks')).health
  const blocker = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Insight blocker ' + uid() }))
  const gated = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { blockedBy: [blocker.id] }))
  assert.equal(gated.state, 'blocked')

  const insights = await admin.get('/insights/tasks')
  assert.equal(insights.health.blocked - before.blocked, 1, 'the dashboard counts the new blocked task as blocked')
  const rollup = insights.channels.find(entry => entry.channel === channel)
  assert.ok(rollup, 'the channel appears in the per-channel rollup')
  assert.equal(rollup.open, 1, 'and only the blocker counts as open there: a blocked task is not open work')
  assert.deepEqual([rollup.claimed, rollup.done, rollup.cancelled], [0, 0, 0], 'nor as anything else')
  assert.equal(rollup.createdInWindow, 2, 'though both tasks exist and were created in the window')

  // The counters and the task list are the same projection now, so they cannot disagree. A local
  // copy of the effective state would have drifted here, silently, in the dashboard's favour.
  const blockedList = await admin.get('/tasks?state=blocked&limit=200')
  assert.ok(!blockedList.hasMore, 'the whole blocked set fits one page, so the comparison below is exact')
  assert.equal(insights.health.blocked, blockedList.items.length,
    'InsightsStore and TaskStore project one effective state, not two')
  const orphanList = await admin.get('/tasks?state=orphaned&limit=200')
  assert.ok(!orphanList.hasMore)
  assert.equal(insights.health.orphaned, orphanList.items.length,
    'and the same for orphaned, the other counter that had no definition of its own')
  assert.ok(ids(blockedList.items).includes(gated.id))
  assert.deepEqual(ids((await admin.get(`/tasks?channel=${channel}&state=open&limit=200`)).items), [blocker.id],
    'the task list agrees: exactly one of the two is open')
  console.log('Verified: /insights/tasks counts blocked and orphaned from the same projection the task list uses.')
})
