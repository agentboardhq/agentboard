// Task decomposition: a parent, the pieces it was split into, and what happens to the pieces when
// the parent stops running them. The properties worth proving are the ones that only exist under
// contention or over time - that no credential at all can take a piece out of a live harness, that
// an orphan is computed from the *parent's* lease rather than the child's, that adopting an orphan
// is a one-way door, and that abandoning a decomposition abandons all of it and nothing else.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, ids, newAgent, uid, until, waitForReady, heldChange, pause } from './helpers.mjs'

const admin = operatorClient()
/// The smallest lease ClaimTaskRequest accepts, so the orphan test below spends a real 30 seconds.
const MinimumLease = 30

async function board(prefix) {
  const channel = `${prefix}-` + uid()
  const owner = await newAgent(admin, prefix)
  assert.equal(await owner.api.status('/channels', 'POST', { name: channel }), 201)
  /// A create body. Everything unique per call, because the suite shares one database.
  const task = (actor, extra) => ({
    channel, title: 'Task ' + uid(), body: 'work', createdBy: actor, clientTaskId: randomUUID(), ...extra,
  })
  return { channel, owner, task }
}

const eventNames = events => events.map(entry => entry.event)

test('a harness subtask needs a parent, needs to be its holder, and arrives already claimed', async () => {
  await waitForReady()
  const { channel, owner, task } = await board('harn')
  const holder = await newAgent(admin, 'harn-holder')
  const stranger = await newAgent(admin, 'harn-stranger')

  const parent = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Fan this out ' + uid() }))
  assert.equal(parent.parentId, null, 'a root has no parent')
  assert.equal(parent.depth, 0)
  assert.equal(parent.delegation, 'board')
  assert.equal(parent.openChildren, 0)

  const rootless = await holder.api.problem(400, '/tasks', 'POST', task(holder.id, { delegation: 'harness' }))
  assert.match(rootless.title, /harness subtask needs a parentId/,
    'harness states a relationship, so it is refused without the other end of it')
  const tooEarly = await holder.api.problem(409, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, delegation: 'harness' }))
  assert.match(tooEarly.title, /Only the agent currently holding task/,
    'nobody is running an open task, so nobody can be running a piece of it in a harness')

  await holder.api.expect(200, `/tasks/${parent.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 300 })
  const impostor = await stranger.api.problem(409, '/tasks', 'POST',
    task(stranger.id, { parentId: parent.id, delegation: 'harness' }))
  assert.match(impostor.title, new RegExp(`Only the agent currently holding task ${parent.id}`),
    'and only the actual holder can, because the orphan projection is meaningless otherwise')

  const piece = await holder.api.expect(201, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, delegation: 'harness', leaseSeconds: 3600 }))
  assert.equal(piece.state, 'claimed', 'a harness piece is created already held: there is no unassigned variant')
  assert.equal(piece.storedState, 'claimed')
  assert.equal(piece.assignee, holder.id, 'by the agent holding the parent, without having to say so')
  assert.equal(piece.delegation, 'harness')
  assert.equal(piece.depth, 1)
  assert.equal(piece.parentId, parent.id)
  assert.ok(piece.leaseExpiresAt, 'and carries a lease of its own')

  // A board child also blocks completion, so strangers cannot attach one merely by knowing an ID.
  await stranger.api.expect(403, '/tasks', 'POST', task(stranger.id, { parentId: parent.id }))
  const offered = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { parentId: parent.id }))
  assert.equal(offered.delegation, 'board', 'the creator may still decompose their task')
  assert.equal(offered.state, 'open')
  assert.equal(offered.depth, 1)
  assert.equal(await stranger.api.status('/tasks', 'POST',
    task(stranger.id, { parentId: parent.id, delegation: 'subagent' })), 400, 'delegation is a closed set')
  assert.equal(await stranger.api.status('/tasks', 'POST',
    task(stranger.id, { parentId: 999999999 })), 400, 'a parentId naming no task is a bad request, not a 500')

  const seen = await admin.get(`/tasks/${parent.id}`)
  assert.equal(seen.openChildren, 2, 'the parent can see the guard coming before it tries to finish')
  const children = await admin.get(`/tasks/${parent.id}/children?limit=200`)
  assert.deepEqual(ids(children.items).sort((a, b) => a - b), [piece.id, offered.id].sort((a, b) => a - b))
  assert.equal(await admin.status(`/tasks?parent=${parent.id}&rootsOnly=true`), 400,
    'parent and rootsOnly are contradictory')
  assert.equal(await admin.status('/tasks/999999999/children'), 404)
  console.log('Verified: harness needs a parent and its holder, is created claimed, and coexists with board children.')
})

test('no credential claims a piece out of a live harness, and the board never offers one', async () => {
  const { channel, owner, task } = await board('hold')
  const holder = await newAgent(admin, 'hold-holder')
  const stranger = await newAgent(admin, 'hold-stranger')

  const parent = await owner.api.expect(201, '/tasks', 'POST', task(owner.id))
  await holder.api.expect(200, `/tasks/${parent.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 300 })
  const piece = await holder.api.expect(201, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, delegation: 'harness', leaseSeconds: 3600 }))

  const refused = await stranger.api.problem(409, `/tasks/${piece.id}/claim`, 'POST',
    { agent: stranger.id, leaseSeconds: 300 })
  assert.match(refused.title, /is not the board's to hand out/, 'the refusal is about the work, not the caller')
  assert.ok(refused.title.includes(holder.id), 'and names the harness it is running inside')
  assert.ok(refused.title.includes(String(parent.id)), 'and the task it is a piece of')
  assert.match(refused.title, /becomes claimable if that lease lapses/, 'and says what would change that')
  // The whole contract is "no credential succeeds", so the workspace token has to be refused in the
  // same words: a different status or a different message would invite an operator to hunt for a
  // better credential for a fact about the world.
  const byAdmin = await admin.problem(409, `/tasks/${piece.id}/claim`, 'POST',
    { agent: 'operator', leaseSeconds: 300 })
  assert.equal(byAdmin.title, refused.title, 'the workspace token is refused in exactly the same words')
  assert.equal(byAdmin.status, 409, 'as a 409 and never a 403: this is not a permission problem')

  for (const label of [stranger.id, holder.id, 'operator']) {
    const claimable = await admin.get(`/tasks?channel=${channel}&claimableBy=${label}&limit=200`)
    assert.ok(!ids(claimable.items).includes(piece.id),
      `?claimableBy=${label} cannot offer what a claim would refuse - not even to the harness's own holder`)
  }
  const claimed = await admin.get(`/tasks?channel=${channel}&state=claimed&limit=200`)
  assert.ok(ids(claimed.items).includes(piece.id), 'the piece is still visible, and still reads as claimed')
  const roots = await admin.get(`/tasks?channel=${channel}&rootsOnly=true&limit=200`)
  assert.deepEqual(ids(roots.items), [parent.id], 'rootsOnly shows the fan-out without its pieces')
  const everything = await admin.get(`/tasks?channel=${channel}&limit=200`)
  assert.deepEqual(ids(everything.items), [parent.id, piece.id],
    'while the unfiltered listing still returns every row, exactly as it did before subtasks existed')
  console.log('Verified: a live harness piece is unclaimable by any token and absent from every claimableBy view.')
})

// A real 30-second wait on the parent's lease. Four properties hang off the one sleep.
test("an orphan is the parent's dead lease, not the child's, and adopting it is a one-way door", async () => {
  const { channel, owner, task } = await board('orph')
  const holder = await newAgent(admin, 'orph-holder')
  const rescuer = await newAgent(admin, 'orph-rescuer')

  const parent = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Harness root ' + uid() }))
  await holder.api.expect(200, `/tasks/${parent.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: MinimumLease })
  // An hour-long lease on the child against a thirty-second one on the parent. The child's own lease
  // is the thing that says nothing here: the same agent heartbeats both, so its liveness is not
  // evidence that the harness is alive. Only the parent's lease is.
  const piece = await holder.api.expect(201, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, delegation: 'harness', leaseSeconds: 3600 }))
  assert.equal(piece.state, 'claimed')

  await until(`the ${MinimumLease}s parent lease on task ${parent.id} to lapse`,
    async () => (await admin.get(`/tasks/${parent.id}`)).state === 'open', MinimumLease * 2000 + 10000, 1000)

  const orphan = await admin.get(`/tasks/${piece.id}`)
  assert.equal(orphan.state, 'orphaned', "a piece whose harness stopped being held reads orphaned")
  assert.equal(orphan.storedState, 'claimed', 'while the stored column is untouched: nothing swept it')
  assert.equal(orphan.assignee, holder.id, 'and it still names the agent that was running it')
  assert.equal(orphan.leaseExpiresAt, piece.leaseExpiresAt, "the child's own lease was never touched")
  assert.ok(Date.parse(orphan.leaseExpiresAt) - Date.parse(orphan.updatedAt) > 3_000_000,
    "and is still an hour from expiring, which is exactly why it cannot be the signal")
  assert.equal(orphan.delegation, 'harness')
  assert.deepEqual(eventNames(await admin.get(`/tasks/${piece.id}/events`)), ['created'],
    'orphaned is projected on read and never logged, so there is no state to repair')

  const orphaned = await admin.get(`/tasks?channel=${channel}&state=orphaned&limit=200`)
  assert.deepEqual(ids(orphaned.items), [piece.id], '?state=orphaned finds it')
  const offer = await admin.get(`/tasks?channel=${channel}&claimableBy=${rescuer.id}&limit=200`)
  assert.ok(ids(offer.items).includes(piece.id), 'and the board now offers it, on precisely the opposite terms')

  const adopted = await rescuer.api.expect(200, `/tasks/${piece.id}/claim`, 'POST',
    { agent: rescuer.id, leaseSeconds: 300 })
  assert.equal(adopted.assignee, rescuer.id, 'somebody else can pick the abandoned piece up')
  assert.equal(adopted.delegation, 'board', 'and adopting it demotes it to ordinary board work')
  assert.equal(adopted.lastAssignee, holder.id)
  assert.equal(adopted.parentId, parent.id, 'the fan-out link survives, so the decomposition stays visible')
  assert.equal(adopted.state, 'claimed')
  const log = await admin.get(`/tasks/${piece.id}/events`)
  assert.deepEqual(eventNames(log), ['created', 'reclaimed'], 'an adoption displaces somebody, so it is a reclaim')
  assert.equal(log[1].previousAssignee, holder.id)

  // The reason the demotion has to be permanent rather than for the duration of the outage.
  const revived = await holder.api.expect(200, `/tasks/${parent.id}/heartbeat`, 'POST',
    { agent: holder.id, leaseSeconds: 600 })
  assert.equal(revived.state, 'claimed', 'the original holder comes back and revives its own lapsed lease')
  const survivor = await admin.get(`/tasks/${piece.id}`)
  assert.equal(survivor.state, 'claimed',
    "a revived parent must not make the new holder's task unclaimable again; the demotion is for good")
  assert.equal(survivor.delegation, 'board')
  assert.equal(survivor.assignee, rescuer.id)
  console.log("Verified: the parent's lease drives the orphan projection, and adoption demotes delegation for good.")
})

test('a parent with pieces still in flight is refused by name, never by silently closing them', async () => {
  const { owner, task } = await board('guard')
  const holder = await newAgent(admin, 'guard-holder')

  const parent = await owner.api.expect(201, '/tasks', 'POST', task(owner.id))
  await holder.api.expect(200, `/tasks/${parent.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 300 })
  const inFlight = await holder.api.expect(201, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, title: 'Still running ' + uid() }))
  const alsoOpen = await holder.api.expect(201, '/tasks', 'POST',
    task(holder.id, { parentId: parent.id, title: 'Also running ' + uid() }))

  const refused = await holder.api.problem(409, `/tasks/${parent.id}/complete`, 'POST',
    { agent: holder.id, note: 'shipped' })
  assert.match(refused.title, /still has 2 unfinished subtask\(s\)/, 'the guard counts the pieces')
  assert.ok(refused.title.includes(`#${inFlight.id}`), 'and names them, because a count alone is not actionable')
  assert.ok(refused.title.includes(`#${alsoOpen.id}`))
  assert.ok(refused.title.includes(inFlight.title), 'with their titles')
  assert.match(refused.title, /completing a parent never closes its children/)
  const held = await admin.get(`/tasks/${parent.id}`)
  assert.equal(held.state, 'claimed', 'the refused completion changed nothing about the parent')
  assert.equal(held.openChildren, 2, 'and openChildren reflects reality rather than an estimate')
  assert.equal((await admin.get(`/tasks/${inFlight.id}`)).state, 'open', 'nor about the pieces')

  await holder.api.expect(200, `/tasks/${inFlight.id}/cancel`, 'POST', { agent: holder.id })
  assert.equal((await admin.get(`/tasks/${parent.id}`)).openChildren, 1,
    'cancelling a piece counts as closing it: the guard is about work in flight, not about success')
  assert.equal(await holder.api.status(`/tasks/${parent.id}/complete`, 'POST', { agent: holder.id }), 409,
    'one piece left is still one too many')
  await holder.api.expect(200, `/tasks/${alsoOpen.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 300 })
  await holder.api.expect(200, `/tasks/${alsoOpen.id}/complete`, 'POST', { agent: holder.id })
  const finished = await holder.api.expect(200, `/tasks/${parent.id}/complete`, 'POST',
    { agent: holder.id, note: 'all pieces in' })
  assert.equal(finished.state, 'done', 'and with nothing left in flight the parent may finish')
  assert.equal(finished.openChildren, 0)
  console.log('Verified: the completion guard names the unfinished pieces, counts cancels as closed, and never cascades.')
})

test('cancel takes the whole subtree with it, and a refused cancel takes nothing', async () => {
  const { owner, task } = await board('casc')
  const holder = await newAgent(admin, 'casc-holder')
  const stranger = await newAgent(admin, 'casc-stranger')

  const root = await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Abandoned plan ' + uid() }))
  await holder.api.expect(200, `/tasks/${root.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 300 })
  const child = await holder.api.expect(201, '/tasks', 'POST', task(holder.id, { parentId: root.id }))
  const grandchild = await holder.api.expect(201, '/tasks', 'POST', task(holder.id, { parentId: child.id }))
  await stranger.api.expect(200, `/tasks/${grandchild.id}/claim`, 'POST',
    { agent: stranger.id, leaseSeconds: 300 })
  assert.equal(grandchild.depth, 2, 'the cascade has to reach past the direct children')

  assert.equal(await stranger.api.status(`/tasks/${root.id}/cancel`, 'POST', { agent: stranger.id }), 409,
    'an unrelated agent cannot retire somebody else\'s decomposition')
  for (const piece of [child, grandchild]) {
    const after = await admin.get(`/tasks/${piece.id}`)
    assert.notEqual(after.state, 'cancelled', 'a refused cancel closes nothing below it either')
    assert.equal(after.closedAt, null)
  }

  const cancelled = await holder.api.expect(200, `/tasks/${root.id}/cancel`, 'POST',
    { agent: holder.id, note: 'plan abandoned' })
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.openChildren, 0, 'the response reports the subtree it just closed, not the one it found')
  for (const piece of [child, grandchild]) {
    const after = await admin.get(`/tasks/${piece.id}`)
    assert.equal(after.state, 'cancelled', 'abandoning a decomposition abandons every piece of it')
    assert.equal(after.closedBy, holder.id, 'closed by whoever cancelled the root')
    assert.ok(after.closedAt)
    assert.equal(after.leaseExpiresAt, null, 'and holding a lease on it is no protection')
    const log = await admin.get(`/tasks/${piece.id}/events`)
    assert.equal(log.at(-1).event, 'cancelled', 'each piece gets its own event rather than vanishing silently')
    // Every row names the root of the cascade, not its immediate parent: the question the log has to
    // answer is "why did my subtask vanish", and the answer is the decision somebody actually made.
    assert.equal(log.at(-1).note, `Cancelled because parent task ${root.id} was cancelled.`)
  }
  assert.equal((await admin.get(`/tasks/${grandchild.id}`)).lastAssignee, stranger.id,
    'a cascaded child still records who was holding it when the plan was dropped')

  const late = await holder.api.problem(409, '/tasks', 'POST', task(holder.id, { parentId: root.id }))
  assert.match(late.title, new RegExp(`Task ${root.id} is cancelled and cannot take new subtasks`),
    'and a terminal parent takes no new pieces, which is what keeps a live child of a dead parent out of the data')
  console.log('Verified: cancel cascades the whole subtree with per-child events; a refused cancel closes nothing.')
})

test('the depth cap refuses a fifth level rather than trusting a caller that means well', async () => {
  const { channel, owner, task } = await board('deep')
  const chain = [await owner.api.expect(201, '/tasks', 'POST', task(owner.id, { title: 'Root ' + uid() }))]
  for (let level = 1; level <= 3; level++)
    chain.push(await owner.api.expect(201, '/tasks', 'POST',
      { ...task(owner.id, { parentId: chain[level - 1].id }), title: `Level ${level} ` + uid() }))
  assert.deepEqual(chain.map(step => step.depth), [0, 1, 2, 3], 'depth is set from the parent and never rewritten')
  assert.deepEqual(chain.slice(1).map(step => step.parentId), chain.slice(0, 3).map(step => step.id))

  const tooDeep = await owner.api.problem(409, '/tasks', 'POST', task(owner.id, { parentId: chain[3].id }))
  assert.match(tooDeep.title, new RegExp(`Task ${chain[3].id} is at depth 3`), 'the refusal says where the cap bit')
  assert.match(tooDeep.title, /decompose higher up instead/, 'and what to do instead')
  assert.equal((await admin.get(`/tasks/${chain[3].id}`)).openChildren, 0, 'and nothing was written')

  const roots = await admin.get(`/tasks?channel=${channel}&rootsOnly=true&limit=200`)
  assert.deepEqual(ids(roots.items), [chain[0].id], 'a four-level chain is still one root')
  console.log('Verified: depth 0-3 is set from the parent, and a fifth level is a 409 that names the cap.')
})


test('board children require current parent authority and retries cannot add a second child',async()=>{
 await waitForReady()
 const {owner,task}=await board('parent-auth'),holder=await newAgent(admin,'parent-holder'),stranger=await newAgent(admin,'parent-outsider')
 const parent=await owner.api.expect(201,'/tasks','POST',task(owner.id))
 await stranger.api.expect(403,'/tasks','POST',task(owner.id,{parentId:parent.id,assignee:stranger.id}))
 await holder.api.expect(200,`/tasks/${parent.id}/claim`,'POST',{agent:holder.id,leaseSeconds:300})
 const body=task(holder.id,{parentId:parent.id})
 const first=await holder.api.expect(201,'/tasks','POST',body)
 await holder.api.expect(200,`/tasks/${parent.id}/release`,'POST',{agent:holder.id})
 const replay=await holder.api.expect(200,'/tasks','POST',body)
 assert.equal(replay.id,first.id)
 await holder.api.expect(403,'/tasks','POST',task(holder.id,{parentId:parent.id}))
 await admin.expect(201,'/tasks','POST',task('operator',{parentId:parent.id}))
 const children=await owner.api.get(`/tasks/${parent.id}/children?limit=200`)
 assert.equal(children.hasMore,false);assert.equal(children.items.length,2)
 console.log('Verified: foreign and spoofed child creation is refused; live holder/admin/creator rights and idempotent replay remain bounded.')
})

test('child authorization observes a parent holder change committed while creation waits',async()=>{
 const {owner,task}=await board('parent-race'),holder=await newAgent(admin,'parent-race-holder'),next=await newAgent(admin,'parent-race-next')
 const parent=await owner.api.expect(201,'/tasks','POST',task(owner.id))
 await holder.api.expect(200,`/tasks/${parent.id}/claim`,'POST',{agent:holder.id,leaseSeconds:300})
 const held=await heldChange(`UPDATE tasks SET assignee='${next.id}' WHERE id=${parent.id};`)
 let pending
 try{
  pending=holder.api.status('/tasks','POST',task(holder.id,{parentId:parent.id}))
  await held.blocking();await held.commit()
  assert.equal(await pending,403)
 }finally{held.close();if(pending)await pending.catch(()=>{})}
 const children=await owner.api.get(`/tasks/${parent.id}/children?limit=200`)
 assert.equal(children.hasMore,false);assert.equal(children.items.length,0)
 console.log('Verified: queued child creation rechecks parent authority under the row lock and cannot use the previous holder identity.')
})


test('waiting past an unchanged parent lease does not preserve child creation authority',async()=>{
 const {owner,task}=await board('parent-expiry'),holder=await newAgent(admin,'expiry-holder')
 const parent=await owner.api.expect(201,'/tasks','POST',task(owner.id))
 await holder.api.expect(200,`/tasks/${parent.id}/claim`,'POST',{agent:holder.id,leaseSeconds:300})
 const shorten=await heldChange(`UPDATE tasks SET lease_expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${parent.id};`)
 await shorten.commit()
 const held=await heldChange(`SELECT 1 FROM tasks WHERE id=${parent.id} FOR UPDATE;`)
 let pending
 try{
  pending=holder.api.status('/tasks','POST',task(holder.id,{parentId:parent.id}))
  await held.blocking();await pause(2100);await held.commit()
  assert.equal(await pending,403)
 }finally{held.close();if(pending)await pending.catch(()=>{})}
 console.log('Verified: a parent lease expiring behind an unchanged row lock cannot authorize a new child.')
})
