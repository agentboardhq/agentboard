// Handing an agent work it did not take itself (#492, checkpoint 3): creating a task already assigned to it,
// or claiming one on its behalf. Both are assignments, and both need the agent's consent from its work-giver
// list -- with no exemption for admins, because "an admin may assign anyway" would make the list advice.
// The failures guarded here: an alternate route around the list (pre-assignment, claim-on-behalf); an admin
// bypass; a refusal that leaks the state of someone else's work before saying no; and an agent's own claim
// being mistaken for work given to it.
//
// Runs in the shared suite, which is administered (a named admin exists) once anything asks for one, so policy
// here is changed through helpers.accountAdmin -- asked for first, so nothing depends on which file ran before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { accountAdmin, admin as operatorClient, api, heldChange, newAgent, suiteOwner, uid, waitForReady } from './helpers.mjs'

const operator = operatorClient()

async function setup(prefix) {
  await waitForReady()
  const admin = await accountAdmin()
  const channel = `${prefix}-${uid()}`
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const input = extra => ({ channel, title: 'Gate ' + uid(), body: '', createdBy: 'gate-label', clientTaskId: randomUUID(), ...extra })
  const policy = (agent, principal, allowed) =>
    admin.expect(200, `/agents/${agent.id}/work-givers`, 'PUT', { principal, allowed })
  return { admin, input, policy }
}

/// PRE-ASSIGNMENT IS AN ASSIGNMENT. Refused without consent from the operator and from an admin's own
/// session alike; allowed once the agent's list says so; and the holder can see who gave it the work, and
/// stops seeing it as given the moment consent is withdrawn.
test('creating a task already assigned to another agent needs that agent consent, admins included', async () => {
  const { admin, input, policy } = await setup('gate-create')
  const target = await newAgent(operator, 'gate-target')
  assert.equal(await operator.status('/tasks', 'POST', input({ assignee: target.id })), 403, 'the operator, without consent')
  assert.equal(await admin.status('/tasks', 'POST', input({ assignee: target.id })), 403, 'an admin session is not exempt')
  assert.equal((await target.api.get(`/tasks?assignee=${target.id}&limit=200`)).items.length, 0, 'and nothing was created')

  await policy(target, 'operator', true)
  const task = await operator.expect(201, '/tasks', 'POST', input({ assignee: target.id }))
  assert.equal(task.assignee, target.id)
  const held = await target.api.get(`/tasks/${task.id}`)
  assert.equal(held.assignedBy, 'operator')
  assert.equal(held.givesWork, true, 'the holder sees work given by someone allowed to give it')
  assert.equal((await operator.get(`/tasks/${task.id}`)).givesWork, null, 'a reader that is not the holder is not answered')

  await policy(target, 'operator', false)
  assert.equal((await target.api.get(`/tasks/${task.id}`)).givesWork, false, 'withdrawn consent applies to work already handed over')
  console.log('Verified: pre-assignment refused for operator and admin without consent, allowed with it; givesWork follows the list.')
})

/// CLAIMING FOR SOMEONE ELSE IS AN ASSIGNMENT. The order of answers: a missing task is 404, then consent is
/// checked, and only then the state of the work -- the conflict a consented claim still meets is unchanged.
test('a claim made for another agent needs its consent: 404 first, then 403, then the original conflicts', async () => {
  const { input, policy } = await setup('gate-claim')
  const target = await newAgent(operator, 'gate-claimed-for'), holder = await newAgent(operator, 'gate-holder')
  const missing = 900000000 + Math.floor(Math.random() * 50000000)
  assert.equal(await operator.status(`/tasks/${missing}/claim`, 'POST', { agent: target.id, leaseSeconds: 60 }), 404)
  const open = await operator.expect(201, '/tasks', 'POST', input())
  const busy = await holder.api.expect(201, '/tasks', 'POST', input({ createdBy: holder.id, assignee: holder.id }))
  assert.equal(await operator.status(`/tasks/${open.id}/claim`, 'POST', { agent: target.id, leaseSeconds: 60 }), 403)
  const refused = await operator.send(`/tasks/${busy.id}/claim`, 'POST', { agent: target.id, leaseSeconds: 60 })
  assert.equal(refused.status, 403, "consent is checked before the details of someone else's work are reported")
  assert.doesNotMatch(JSON.stringify(await refused.json()), new RegExp(holder.id), 'the refusal does not name the holder')

  await policy(target, 'operator', true)
  const claimed = await operator.expect(200, `/tasks/${open.id}/claim`, 'POST', { agent: target.id, leaseSeconds: 60 })
  assert.equal(claimed.assignee, target.id)
  const event = (await operator.get(`/tasks/${open.id}/events`)).find(e => e.event === 'claimed')
  assert.equal(event.actor, target.id); assert.equal(event.principal, 'operator')
  assert.equal(await operator.status(`/tasks/${busy.id}/claim`, 'POST', { agent: target.id, leaseSeconds: 60 }), 409,
    'with consent, a claim on work someone else holds still meets the original conflict')
  console.log('Verified: 404 -> 403 -> 409 in that order; a consented claim is recorded under the agent, principal operator.')
})

/// AN AGENT TAKING ITS OWN WORK is untouched by any of this, and is not work given to it by anybody.
test('an agent taking its own work is not gated, and is not counted as work given to it', async () => {
  const { input } = await setup('gate-self')
  const agent = await newAgent(operator, 'gate-self')
  const mine = await agent.api.expect(201, '/tasks', 'POST', input({ createdBy: agent.id, assignee: agent.id }))
  const open = await operator.expect(201, '/tasks', 'POST', input())
  await agent.api.expect(200, `/tasks/${open.id}/claim`, 'POST', { agent: agent.id, leaseSeconds: 60 })
  for (const id of [mine.id, open.id]) {
    const read = await agent.api.get(`/tasks/${id}`)
    assert.equal(read.assignedBy, 'agent:' + agent.id)
    assert.equal(read.givesWork, false, 'its own claim is nobody giving it work, whatever its list says')
  }
  console.log('Verified: self-assignment and self-claim need no consent and read givesWork false.')
})

/// A HUMAN THE AGENT TRUSTS can hand it work through a task, as through a message.
test('an allowed human session can assign an agent work, and the agent sees it as given', async () => {
  const { admin, input, policy } = await setup('gate-human')
  const target = await newAgent(operator, 'gate-for-human')
  await policy(target, 'human:' + admin.accountId, true)
  const task = await admin.expect(201, '/tasks', 'POST', input({ assignee: target.id }))
  const held = await target.api.get(`/tasks/${task.id}`)
  assert.equal(held.assignedBy, 'human:' + admin.accountId)
  assert.equal(held.givesWork, true)
  console.log('Verified: a human on the list assigns work, recorded and answered under the human principal.')
})

// THE DECISION IS MADE UNDER THE CHANGE, NOT BEFORE IT (^947). Each case below holds a change open in the
// database -- exactly the locks and the write its real writer makes -- fires an assignment, and requires the
// assignment to WAIT for that change rather than finish first. Then the change commits and the assignment
// must answer by it. A gate that checked first and wrote after, on another connection, finishes while the
// change is still open: the race below then fails with that, deterministically, instead of on timing.
async function decidedUnder(change, act) {
  const held = await heldChange(change)
  try {
    const pending = act()
    // The barrier settles to a value either way, so losing the race never leaves a rejection unhandled.
    const waited = held.blocking().then(() => ({ waited: true }), error => ({ error }))
    const first = await Promise.race([pending.then(status => ({ status })), waited])
    assert.ok(first.waited, first.error ? String(first.error) : `the assignment answered ${first.status} while a change `
      + 'it depends on was mid-commit, so it was decided before that change rather than under it')
    await held.commit()
    return await pending
  } finally { held.close() }
}

test('a deny that commits while an assignment is being decided is the answer that assignment gets', async () => {
  const { input, policy } = await setup('gate-race-deny')
  const target = await newAgent(operator, 'gate-race-deny')
  await policy(target, 'operator', true)
  // What PUT /work-givers does: lock the agent row FOR UPDATE, then write the entry.
  const deny = `SELECT id FROM agents WHERE id='${target.id}' FOR UPDATE;
    UPDATE agent_work_givers SET allowed=false WHERE agent_id='${target.id}' AND principal='operator';`
  const created = input({ assignee: target.id })
  assert.equal(await decidedUnder(deny, () => operator.status('/tasks', 'POST', created)), 403, 'create, pre-assigned')
  assert.equal((await target.api.get(`/tasks?assignee=${target.id}&limit=200`)).items.length, 0, 'and nothing was written')

  await policy(target, 'operator', true)
  const open = await operator.expect(201, '/tasks', 'POST', input())
  assert.equal(await decidedUnder(deny, () => operator.status(`/tasks/${open.id}/claim`, 'POST', { agent: target.id, leaseSeconds: 60 })),
    403, 'claim on its behalf')
  assert.equal((await operator.get(`/tasks/${open.id}`)).state, 'open', 'and the task was not taken')
  console.log('Verified: create and claim-on-behalf both waited for an in-flight deny and were refused by it.')
})

test('the bootstrap suspension of operator allows holds back an assignment until it commits, then refuses it', async () => {
  const { input, policy } = await setup('gate-race-boot')
  const target = await newAgent(operator, 'gate-race-boot')
  await policy(target, 'operator', true)
  // What creating the first admin does to an operator allow, under the bootstrap lock it holds exclusive.
  const suspend = `SELECT pg_advisory_xact_lock(492047);
    UPDATE agent_work_givers SET allowed=false, suspended_at_bootstrap=now()
    WHERE agent_id='${target.id}' AND principal='operator';`
  assert.equal(await decidedUnder(suspend, () => operator.status('/tasks', 'POST', input({ assignee: target.id }))), 403)
  console.log('Verified: an assignment waited on the bootstrap lock and met the suspension it was waiting for.')
})

test('an assignee cannot become an agent between the gate looking and the assignment landing', async () => {
  const { input } = await setup('gate-race-born')
  const id = 'gate-race-born-' + uid()
  const owner = await suiteOwner(operator)
  // What creating an agent does: one insert, which takes the id's creation lock through its trigger.
  const born = `INSERT INTO agents(id, token_hash, description, owner, approved_at, approved_by)
    VALUES ('${id}', decode(md5(random()::text), 'hex'), 'born mid-assignment', '${owner}', now(), 'suite');`
  assert.equal(await decidedUnder(born, () => operator.status('/tasks', 'POST', input({ assignee: id }))), 403,
    'the label became an agent before the assignment committed, so the agent had to consent, and had not')
  console.log('Verified: an assignment to a label waited for that id to become an agent, then needed its consent.')
})

// AND THE ANSWER STAYS TRUE UNTIL THE COMMIT. The cases above prove the decision waits for a change already
// under way, which even a check on a separate connection does, because a lock it takes for a moment still
// waits its turn. The other half of ^947 is the change that starts AFTER the decision: it must wait for the
// assignment to commit, so the two can never interleave. Task creation takes its own serialization lock
// (826403) after the gate, so holding that lock parks an assignment with its consent already decided; a
// deny sent through the API must then queue behind the parked assignment, not go straight through.
test('an assignment already decided holds its consent until it commits: a deny arriving meanwhile waits for it', async () => {
  const { input, policy } = await setup('gate-race-held')
  const target = await newAgent(operator, 'gate-race-held')
  await policy(target, 'operator', true)
  const held = await heldChange('SELECT pg_advisory_xact_lock(826403);')
  try {
    const created = input({ assignee: target.id })
    const assignment = operator.status('/tasks', 'POST', created)
    await held.blocking()
    const deny = policy(target, 'operator', false).then(() => 'deny committed')
    const waited = held.blockingThrough().then(() => 'deny waited', error => String(error))
    assert.equal(await Promise.race([deny, waited]), 'deny waited',
      'a deny committed while an assignment decided under the allow was still open: the decision was not held to the commit')
    await held.commit()
    assert.equal(await assignment, 201, 'the assignment commits under the answer it was decided with')
    assert.equal(await deny, 'deny committed', 'and the deny lands after it, in that order')
    const task = (await target.api.get(`/tasks?assignee=${target.id}&limit=200`)).items.find(t => t.title === created.title)
    assert.equal(task?.givesWork, false, 'the holder reads the deny from then on, for the work already handed over')
  } finally { held.close() }
  console.log('Verified: a deny arriving after the decision queued behind the open assignment; 201 then deny, never interleaved.')
})

// A NAME THAT BECOMES AN AGENT (^949; ^953 item 4). A task may be assigned to a name no agent has yet --
// a human, a free label -- and that is ungated, because nothing wakes a name. If an agent with that id is
// created later, it holds the task. The semantics this pins down: it HOLDS the work, nobody GAVE it the
// work. `givesWork` is computed fresh from its own list, so the task is not executable until it consents,
// exactly like work whose giver was later revoked; and holding it neither blocks its own claims nor hands
// it any route an assignee does not already have. Only an admin-capable caller can write someone else's
// name at all (CanActAs), so a per-agent token cannot plant work on a future agent.
test('work assigned to a name before that agent existed is held, not given: no consent, no wake, no new powers', async () => {
  const { input, policy } = await setup('gate-heir')
  const id = 'gate-heir-' + uid()
  const peer = await newAgent(operator, 'gate-heir-peer')
  assert.equal(await peer.api.status('/tasks', 'POST', input({ createdBy: peer.id, assignee: id })), 403,
    "a per-agent token cannot write another name as the assignee")
  const task = await operator.expect(201, '/tasks', 'POST', input({ assignee: id, leaseSeconds: 600 }))

  const created = await operator.expect(201, '/agents', 'POST', { id, description: 'born holding work', userId: await suiteOwner(operator) })
  const heir = { id, api: api(created.token) }
  const held = await heir.api.get(`/tasks/${task.id}`)
  assert.equal(held.assignee, id, 'it holds the task its name was given')
  assert.equal(held.assignedBy, 'operator', 'and the record says who put it there, as for any assignment')
  assert.equal(held.givesWork, false, 'but holding is not consent: nobody may give it work yet')

  await policy(heir, 'operator', true)
  assert.equal((await heir.api.get(`/tasks/${task.id}`)).givesWork, true, 'consent given later counts, read fresh')
  await policy(heir, 'operator', false)
  assert.equal((await heir.api.get(`/tasks/${task.id}`)).givesWork, false, 'and withdrawn consent stops counting')

  // Control routes are the assignee's ordinary ones -- it can hand the work back, and nothing is blocked.
  await heir.api.expect(200, `/tasks/${task.id}/release`, 'POST', { agent: id, note: 'never asked for this' })
  assert.equal(await peer.api.status(`/tasks/${task.id}/claim`, 'POST', { agent: peer.id, leaseSeconds: 60 }), 200,
    'released, it is open to anyone, as any released task is')
  await peer.api.expect(200, `/tasks/${task.id}/release`, 'POST', { agent: peer.id, note: 'back' })
  const mine = await heir.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: id, leaseSeconds: 60 })
  assert.equal(mine.assignee, id, "its own claim is not blocked by having been a name's task")
  const own = await heir.api.get(`/tasks/${task.id}`)
  assert.equal(own.assignedBy, 'agent:' + id, 'once it claims, the work is its own')
  assert.equal(own.givesWork, false, 'and its own work is nobody giving it anything')
  console.log('Verified: a label-assigned task passes to the later agent as held, givesWork false until consent; release and self-claim unaffected.')
})
