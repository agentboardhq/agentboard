// Handing an existing task to an agent, and taking it back (#494). Assignment is giving work, so it answers to
// the same work-giver list as pre-assignment and claim-on-behalf (#492), admins and the operator included; it is
// recorded as an assignment by the giver, not as the agent taking the work; and it obeys every rule a claim
// does, because it IS a claim made for somebody. The failures guarded here: a third route around an agent's
// list; an assignment decided before a deny or a logout it waited on; work moved out from under a live holder
// by someone who is neither that holder nor an admin; an unassign that slips past those rules because it
// names nobody; and "held" being shown as though the agent had started.
//
// Runs in the shared, administered suite, so policy is changed through helpers.accountAdmin.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { accountAdmin, admin as operatorClient, api, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'task-assign-test-only-password'

async function setup(prefix) {
  await waitForReady()
  const admin = await accountAdmin()
  const channel = `${prefix}-${uid()}`
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const input = extra => ({ channel, title: 'Assign ' + uid(), body: '', createdBy: 'assign-label', clientTaskId: randomUUID(), ...extra })
  const allow = (agent, principal, allowed = true) =>
    admin.expect(200, `/agents/${agent.id}/work-givers`, 'PUT', { principal, allowed })
  return { admin, input, allow }
}

const assign = (client, task, assignee, extra = {}) => client.send(`/tasks/${task.id}/assign`, 'POST',
  { agent: extra.agent ?? 'assign-label', assignee, expectedVersion: extra.expectedVersion ?? task.version, leaseSeconds: 600, ...extra })
const statusOf = async response => { await response.text(); return response.status }
const lastEvent = async task => (await operator.get(`/tasks/${task.id}/events`)).at(-1)

test('assigning needs the assignee consent from the operator and an admin alike, and is recorded as given, not taken', async () => {
  const { admin, input, allow } = await setup('assign-consent')
  const target = await newAgent(operator, 'assign-target')
  const task = await operator.expect(201, '/tasks', 'POST', input())
  assert.equal(await statusOf(await assign(operator, task, target.id)), 403, 'the operator, without consent')
  assert.equal(await statusOf(await assign(admin, task, target.id)), 403, 'an admin session is not exempt')
  const untouched = await operator.get(`/tasks/${task.id}`)
  assert.deepEqual([untouched.state, untouched.assignee, untouched.version], ['open', null, task.version], 'and nothing changed')

  await allow(target, 'operator')
  const given = await (await assign(operator, task, target.id, { note: 'yours' })).json()
  assert.deepEqual([given.state, given.assignee, given.version], ['claimed', target.id, task.version + 1])
  const event = await lastEvent(task)
  assert.deepEqual([event.event, event.actor, event.principal, event.previousAssignee, event.note],
    ['assigned', 'assign-label', 'operator', null, `Assigned to ${target.id} -- yours`],
    'an assignment under the giver, naming to whom -- not a claim under the agent')

  const held = await target.api.get(`/tasks/${task.id}`)
  assert.deepEqual([held.assignedBy, held.givesWork, held.accepted], ['operator', true, false],
    'the holder sees who gave it the work, that they may, and that it has not picked it up yet')
  assert.equal((await operator.get(`/tasks/${task.id}`)).accepted, false, 'the giver sees the same: handed over, not started')
  await target.api.expect(200, `/tasks/${task.id}/heartbeat`, 'POST', { agent: target.id, leaseSeconds: 600 })
  assert.equal((await operator.get(`/tasks/${task.id}`)).accepted, true, 'the holder acting on it is what accepts it')
  console.log('Verified: assignment refused without consent for operator and admin; given, it is an assigned event by the giver; accepted only once the holder acts.')
})

test('a stale expectedVersion is refused with 409 and assigns nothing', async () => {
  const { input, allow } = await setup('assign-version')
  const target = await newAgent(operator, 'assign-version')
  await allow(target, 'operator')
  const task = await operator.expect(201, '/tasks', 'POST', input())
  await operator.expect(200, `/tasks/${task.id}/priority`, 'PUT', { agent: 'assign-label', priority: 'high', expectedVersion: task.version })
  assert.equal(await statusOf(await assign(operator, task, target.id)), 409)
  assert.equal((await operator.get(`/tasks/${task.id}`)).state, 'open')
  console.log('Verified: an assignment against an older version is refused and leaves the task open.')
})

test('moving live work away from a different holder takes that holder or an admin, whatever the consent', async () => {
  const { input, allow } = await setup('assign-displace')
  const creator = await newAgent(operator, 'assign-creator'), holder = await newAgent(operator, 'assign-holder')
  const target = await newAgent(operator, 'assign-to'), stranger = await newAgent(operator, 'assign-stranger')
  for (const giver of ['agent:' + creator.id, 'agent:' + holder.id, 'agent:' + stranger.id, 'operator']) await allow(target, giver)
  await allow(holder, 'operator')
  let task = await creator.api.expect(201, '/tasks', 'POST', input({ createdBy: creator.id }))
  task = await holder.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 600 })

  const refused = await assign(stranger.api, task, target.id, { agent: stranger.id })
  assert.equal(refused.status, 403, 'no say over the task at all')
  assert.doesNotMatch(await refused.text(), new RegExp(holder.id), "and the refusal does not report someone else's work")
  const displaced = await assign(creator.api, task, target.id, { agent: creator.id })
  assert.equal(displaced.status, 409, 'the creator may assign, but not out from under a live holder')
  assert.match(await displaced.text(), new RegExp(holder.id), 'and is told who holds it')

  task = await (await assign(holder.api, task, target.id, { agent: holder.id })).json()
  assert.equal(task.assignee, target.id, 'the holder may hand its own work on')
  assert.deepEqual(await lastEvent(task).then(e => [e.event, e.principal, e.previousAssignee]), ['assigned', 'agent:' + holder.id, holder.id])
  task = await (await assign(operator, task, holder.id)).json()
  assert.equal(task.assignee, holder.id, 'and an admin may move it, with the new assignee consenting')
  console.log('Verified: stranger 403 without naming the holder; creator 409 naming it; holder and admin move live work.')
})

test('unassigning is authorised on its own: no consent shortcut, the same displacement rule, recorded as unassigned', async () => {
  const { input, allow } = await setup('assign-take-back')
  const creator = await newAgent(operator, 'unassign-creator'), target = await newAgent(operator, 'unassign-target')
  const stranger = await newAgent(operator, 'unassign-stranger')
  await allow(target, 'agent:' + creator.id)
  const give = async () => (await assign(creator.api, await creator.api.expect(201, '/tasks', 'POST', input({ createdBy: creator.id })),
    target.id, { agent: creator.id })).json()

  let task = await give()
  assert.equal(await statusOf(await assign(stranger.api, task, null, { agent: stranger.id })), 403, 'naming nobody is not a way round who may')
  assert.equal(await statusOf(await assign(creator.api, task, null, { agent: creator.id })), 409,
    'the creator may not pull work from a live holder either')
  // The operator is not on the target's list at all: taking work back gives nobody anything, so asks no consent.
  task = await (await assign(operator, task, null)).json()
  assert.deepEqual([task.state, task.assignee], ['open', null])
  assert.deepEqual(await lastEvent(task).then(e => [e.event, e.principal, e.previousAssignee, e.note]),
    ['unassigned', 'operator', target.id, `Taken back from ${target.id}.`])

  task = await give()
  task = await (await assign(target.api, task, null, { agent: target.id })).json()
  assert.equal(task.state, 'open', 'the holder may hand it back this way too')

  task = await give()
  await sql(`UPDATE tasks SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id=${task.id}`)
  task = await (await assign(creator.api, task, null, { agent: creator.id })).json()
  assert.equal(task.storedState, 'open', 'once the lease lapsed there is no live holder to displace, so the creator may clear it')
  console.log('Verified: stranger 403, creator 409 against a live holder, admin/holder/creator-after-lapse unassign; events say unassigned.')
})

// THE DECISION IS MADE UNDER THE CHANGE, NOT BEFORE IT -- the assignment-gate.test.mjs barrier, for this route.
async function decidedUnder(change, act) {
  const held = await heldChange(change)
  try {
    const pending = act()
    const waited = held.blocking().then(() => ({ waited: true }), error => ({ error }))
    const first = await Promise.race([pending.then(status => ({ status })), waited])
    assert.ok(first.waited, first.error ? String(first.error) : `the assignment answered ${first.status} while a change `
      + 'it depends on was mid-commit, so it was decided before that change rather than under it')
    await held.commit()
    return await pending
  } finally { held.close() }
}

test('a deny that commits while an assignment is being decided is the answer it gets; one that arrives after waits', async () => {
  const { input, allow } = await setup('assign-race')
  const target = await newAgent(operator, 'assign-race')
  await allow(target, 'operator')
  const deny = `SELECT id FROM agents WHERE id='${target.id}' FOR UPDATE;
    UPDATE agent_work_givers SET allowed=false WHERE agent_id='${target.id}' AND principal='operator';`
  const task = await operator.expect(201, '/tasks', 'POST', input())
  assert.equal(await decidedUnder(deny, () => assign(operator, task, target.id).then(statusOf)), 403)
  assert.equal((await operator.get(`/tasks/${task.id}`)).state, 'open', 'and nothing was handed over')

  // The other half: decided under the allow and parked on the task row, the assignment holds its consent until
  // it commits, so a deny sent meanwhile queues behind it rather than slipping in between.
  await allow(target, 'operator')
  const held = await heldChange(`SELECT id FROM tasks WHERE id=${task.id} FOR UPDATE;`)
  try {
    const assignment = assign(operator, task, target.id).then(statusOf)
    await held.blocking()
    const denied = allow(target, 'operator', false).then(() => 'deny committed')
    const waited = held.blockingThrough().then(() => 'deny waited', error => String(error))
    assert.equal(await Promise.race([denied, waited]), 'deny waited')
    await held.commit()
    assert.equal(await assignment, 200)
    assert.equal(await denied, 'deny committed')
  } finally { held.close() }
  assert.equal((await target.api.get(`/tasks/${task.id}`)).givesWork, false, 'the holder reads the later deny for work already given')
  console.log('Verified: an in-flight deny refuses the assignment; a later deny queues behind the open assignment.')
})

async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Assign authority fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, principal: 'human:' + user.id, token: session.token,
    hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}

const revocations = {
  disable: a => `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`,
  demote: a => `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`,
  logout: a => `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`,
  expiry: a => async () => until('the session expired', async () =>
    await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) === 't', 10000, 50),
}

/// Parks a write behind a lock on the task row, revokes meanwhile, releases, and returns the status.
async function behind(task, revoke, request) {
  const held = await heldChange(`SELECT id FROM tasks WHERE id=${task.id} FOR UPDATE;`)
  let pending
  try {
    pending = request()
    await held.blocking()
    await (typeof revoke === 'function' ? revoke() : sql(revoke))
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

// AN ADMINISTRATOR'S AUTHORITY IS THE ONE IT HAS AT COMMIT (#613's gate, on this route). Unassigning away from a
// live holder is the case only administration allows, and it asks no consent, so every revocation can land in
// its wait: a dead session is refused outright, a demoted one falls back to the creator's rights -- which do not
// include displacing a live holder. An assignment TO an agent carries the work-giver gate too, which holds the
// giver's account row from before the wait; a demotion or disable then queues behind it, and only a logout or an
// expiry -- sessions, which the gate does not hold -- can land mid-wait. Both are tested where they can happen.
test('a named administrator whose authority ends while its assignment waits cannot move live work', async () => {
  const { allow } = await setup('assign-live-admin')
  const holder = await newAgent(operator, 'assign-la-holder'), target = await newAgent(operator, 'assign-la-target')
  const channel = 'assign-la-' + uid()
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const heldBy = async a => {
    const task = await a.api.expect(201, '/tasks', 'POST', { channel, title: 'Held ' + uid(), body: '', createdBy: 'x', clientTaskId: randomUUID() })
    return holder.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 600 })
  }
  const outcomes = {}
  for (const how of Object.keys(revocations)) {
    const a = await signedAdmin(), task = await heldBy(a)
    if (how === 'expiry') await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    const status = await behind(task, revocations[how](a), () => assign(a.api, task, null, { agent: a.principal }).then(statusOf))
    outcomes['unassign ' + how] = [status, (await operator.get(`/tasks/${task.id}`)).assignee === holder.id]
  }
  for (const how of ['logout', 'expiry']) {
    const a = await signedAdmin(), task = await heldBy(a)
    await allow(target, a.principal)
    if (how === 'expiry') await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    const status = await behind(task, revocations[how](a), () => assign(a.api, task, target.id, { agent: a.principal }).then(statusOf))
    outcomes['assign ' + how] = [status, (await operator.get(`/tasks/${task.id}`)).assignee === holder.id]
  }
  assert.deepEqual(outcomes, {
    'unassign disable': [403, true], 'unassign demote': [409, true], 'unassign logout': [403, true], 'unassign expiry': [403, true],
    'assign logout': [403, true], 'assign expiry': [403, true],
  })
  const live = await signedAdmin(), task = await heldBy(live)
  await allow(target, live.principal)
  const moved = await (await assign(live.api, task, target.id, { agent: live.principal })).json()
  assert.deepEqual([moved.assignee, (await lastEvent(task)).principal], [target.id, live.principal], 'a live administrator still moves it')
  console.log('Verified: disable/logout/expiry refuse, demotion falls back to creator rights and cannot displace; a live admin can.')
})

test('every rule a claim obeys still binds an assignment', async () => {
  const { input, allow } = await setup('assign-rules')
  const creator = await newAgent(operator, 'rules-creator'), target = await newAgent(operator, 'rules-target')
  const other = await newAgent(operator, 'rules-other'), member = await newAgent(operator, 'rules-member')
  for (const agent of [target, member]) { await allow(agent, 'agent:' + creator.id); await allow(agent, 'operator') }
  const task = extra => creator.api.expect(201, '/tasks', 'POST', input({ createdBy: creator.id, ...extra }))
  const by = (t, to) => assign(creator.api, t, to, { agent: creator.id })
  const outcome = {}

  const done = await creator.api.expect(200, `/tasks/${(await task({ assignee: creator.id })).id}/complete`, 'POST', { agent: creator.id })
  outcome.finished = await statusOf(await by(done, target.id))
  const blocker = await task()
  outcome.blocked = await statusOf(await by(await task({ blockedBy: [blocker.id] }), target.id))
  const parent = await task({ assignee: creator.id })
  const piece = await task({ parentId: parent.id, delegation: 'harness' })
  outcome.harness = await statusOf(await assign(operator, piece, target.id))
  const stem = `assign-rules/${uid()}/`
  await other.api.expect(201, '/tasks', 'POST', input({ createdBy: other.id, assignee: other.id, pathPrefixes: [stem] }))
  const overlapping = await task({ pathPrefixes: [stem + 'inner'] })
  outcome.paths = await statusOf(await by(overlapping, target.id))
  outcome.pathsAdmin = await statusOf(await assign(operator, overlapping, target.id))
  const team = 'assign-team-' + uid()
  await operator.expect(201, '/teams', 'POST', { id: team, name: 'Assign team' })
  await operator.expect(201, `/teams/${team}/members`, 'POST', { agentId: member.id })
  const teamWork = await task({ assigneeTeam: team })
  outcome.outsideTeam = await statusOf(await by(teamWork, target.id))
  outcome.inTeam = await statusOf(await by(teamWork, member.id))
  outcome.notAnAgent = await statusOf(await by(await task(), 'nobody-' + uid()))
  const mine = await task()
  outcome.self = await statusOf(await by(mine, creator.id))

  assert.deepEqual(outcome, { finished: 409, blocked: 409, harness: 409, paths: 409, pathsAdmin: 200,
    outsideTeam: 403, inTeam: 200, notAnAgent: 403, self: 200 })
  const own = await creator.api.get(`/tasks/${mine.id}`)
  assert.deepEqual([own.assignedBy, own.accepted], ['agent:' + creator.id, null], 'work it took itself is nobody handing it over')
  console.log('Verified: terminal, blocked, harness, path, team and unknown-name rules bind assignment; admin overrides paths only.')
})
