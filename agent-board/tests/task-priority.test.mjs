import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin, newAgent, uid, until, waitForReady } from './helpers.mjs'

test('priority round-trips, pages deterministically and never bypasses task eligibility', async () => {
  await waitForReady()
  const operator = admin(), owner = await newAgent(operator, 'priority'), outsider = await newAgent(operator, 'priority-other')
  const channel = 'priority-' + uid()
  await owner.api.expect(201, '/channels', 'POST', {name:channel})
  const make = (extra={}) => ({channel,title:'Priority '+uid(),body:'',createdBy:owner.id,clientTaskId:randomUUID(),...extra})
  const rows=[]
  for(const priority of ['low','normal','urgent','high','urgent']) rows.push(await owner.api.expect(201,'/tasks','POST',make({priority})))
  const normal=await owner.api.expect(201,'/tasks','POST',make())
  assert.equal(normal.priority,'normal')
  await owner.api.expect(400,'/tasks','POST',make({priority:'highest'}))
  await owner.api.expect(400,'/tasks','POST',make({priority:null}))
  const seen=[];let afterId=0,afterPriority
  do {
    const q=new URLSearchParams({channel,orderBy:'priority',limit:'2',afterId:String(afterId)})
    if(afterPriority)q.set('afterPriority',afterPriority)
    const page=await owner.api.get('/tasks?'+q)
    seen.push(...page.items.map(t=>t.id));afterId=page.nextCursor;afterPriority=page.nextPriority
    if(!page.hasMore)break
    assert.ok(afterPriority)
  }while(seen.length<20)
  assert.deepEqual(seen,[rows[2].id,rows[4].id,rows[3].id,rows[1].id,normal.id,rows[0].id])
  const filtered=await owner.api.get('/tasks?channel='+channel+'&priority=urgent&limit=200')
  assert.equal(filtered.hasMore,false);assert.deepEqual(filtered.items.map(t=>t.id),[rows[2].id,rows[4].id])
  await owner.api.expect(400,`/tasks?channel=${channel}&orderBy=priority&afterId=1`)
  await owner.api.expect(400,`/tasks?channel=${channel}&afterPriority=high`)
  const edit={agent:owner.id,expectedVersion:normal.version,priority:'high',meta:{promptVersion:'priority-test'}}
  await outsider.api.expect(403,`/tasks/${normal.id}/priority`,'PUT',{...edit,agent:outsider.id})
  await owner.api.expect(400,`/tasks/${normal.id}/priority`,'PUT',{...edit,priority:'bad'})
  const results=await Promise.all(['high','urgent'].map(priority=>owner.api.send(`/tasks/${normal.id}/priority`,'PUT',{...edit,priority})))
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);for(const r of results)await r.text()
  const updated=await owner.api.get('/tasks/'+normal.id)
  assert.equal(updated.version,normal.version+1)
  const events=await owner.api.get(`/tasks/${normal.id}/events`)
  const changes=events.filter(e=>e.event==='priority_updated')
  assert.equal(changes.length,1);assert.match(changes[0].note,/Priority: normal -> (high|urgent)\./)
  assert.equal(changes[0].actor,owner.id);assert.equal(changes[0].meta.promptVersion,'priority-test')
  const unchanged=await owner.api.expect(200,`/tasks/${normal.id}/priority`,'PUT',{...edit,priority:updated.priority,expectedVersion:updated.version})
  assert.equal(unchanged.version,updated.version)
  const blocked=await owner.api.expect(201,'/tasks','POST',make({priority:'urgent',notBefore:'2099-01-01T00:00:00Z'}))
  await owner.api.expect(409,`/tasks/${blocked.id}/claim`,'POST',{agent:owner.id,leaseSeconds:300})
  const offered=await owner.api.get(`/tasks?channel=${channel}&claimableBy=${owner.id}&orderBy=priority&limit=200`)
  assert.equal(offered.hasMore,false);assert.ok(!offered.items.some(t=>t.id===blocked.id))
  const child=await owner.api.expect(201,'/tasks','POST',make({parentId:rows[2].id}))
  assert.equal(child.priority,'normal')
  console.log('Verified: priorities validate, page across ID order, audit one winning edit and preserve deferred claims and independent child defaults.')
})

/// A LAPSED CLAIM IS NOT AUTHORITY (#498). Once a lease runs out the task reads as open to every reader and
/// anyone may take it, so the former claimant -- not its creator -- may no longer change its priority or its
/// declared paths, although the stored row still names it. One lapse covers both routes: each costs 30s.
test('a claimant whose lease lapsed may change neither priority nor paths of a task it did not create', async () => {
  await waitForReady()
  const operator = admin(), owner = await newAgent(operator, 'lapsed-owner'), holder = await newAgent(operator, 'lapsed-holder')
  const channel = 'lapsed-' + uid()
  await owner.api.expect(201, '/channels', 'POST', { name: channel })
  const task = await owner.api.expect(201, '/tasks', 'POST',
    { channel, title: 'Lapse ' + uid(), body: '', createdBy: owner.id, clientTaskId: randomUUID() })
  const claimed = await holder.api.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: holder.id, leaseSeconds: 30 })
  // While live, the holder may do both: the refusals below are about the lapse, not about the holder.
  const live = await holder.api.expect(200, `/tasks/${task.id}/priority`, 'PUT',
    { agent: holder.id, expectedVersion: claimed.version, priority: 'high' })
  await until('the claimant lease to lapse', async () => (await owner.api.get(`/tasks/${task.id}`)).state === 'open', 40000, 250)
  const lapsed = await owner.api.get(`/tasks/${task.id}`)
  assert.equal(lapsed.storedState, 'claimed', 'the row still names the claimant, which is exactly the case under test')
  assert.equal(lapsed.assignee, holder.id)
  await holder.api.expect(403, `/tasks/${task.id}/priority`, 'PUT',
    { agent: holder.id, expectedVersion: live.version, priority: 'urgent' })
  await holder.api.expect(403, `/tasks/${task.id}/paths`, 'PUT',
    { agent: holder.id, expectedVersion: live.version, pathPrefixes: [`lapsed-${uid()}/`] })
  const unchanged = await owner.api.get(`/tasks/${task.id}`)
  assert.equal(unchanged.version, live.version); assert.equal(unchanged.priority, 'high'); assert.deepEqual(unchanged.pathPrefixes, [])
  const byCreator = await owner.api.expect(200, `/tasks/${task.id}/priority`, 'PUT',
    { agent: owner.id, expectedVersion: live.version, priority: 'low' })
  assert.equal(byCreator.priority, 'low')
  await owner.api.expect(200, `/tasks/${task.id}/paths`, 'PUT',
    { agent: owner.id, expectedVersion: byCreator.version, pathPrefixes: [`lapsed-owner-${uid()}/`] })
  console.log('Verified: a lapsed claimant gets 403 on priority and paths and changes nothing; the creator still can.')
})
