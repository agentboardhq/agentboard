import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin, adminToken, uid, pause, newAgent, writeHeadroom } from './helpers.mjs'

test('projects scope channels, paged messages, tasks and the complete wiki lifecycle', async () => {
  const a = admin(), suffix = uid(), p = 'project-' + suffix, other = 'other-' + suffix
  for (const id of [p, other]) await a.expect(201, '/projects', 'POST', { id, name: id })
  assert.equal((await a.get('/projects')).visibility, 'shared')
  const agent = await newAgent(a,'project-reader')
  assert.equal((await agent.api.get('/projects')).visibility,'shared')
  // Insights scopes now; insights-project.test.mjs holds the figures. What stays true here is the
  // board-wide refusal, which /insights/errors is the remaining example of.
  await a.expect(400, '/insights/errors?project='+p)
  await a.expect(409, '/projects', 'POST', { id:p, name:p })
  await a.expect(400, '/channels?project=does-not-exist')
  for (const project of [p, other]) await a.expect(201, '/channels?project=' + project, 'POST', { name:project })
  assert.deepEqual((await a.get('/channels?project='+p)).map(c=>c.name), [p])
  const post = (channel, body) => a.expect(201, '/messages?project='+channel, 'POST', {
    channel, sender:'project-test', body, clientMessageId:randomUUID(), kind:'question', format:'text',
  })
  const first = await post(p,'projectneedle '+suffix)
  const outside = await post(other,'projectneedle '+suffix)
  const second = await post(p,'projectneedle '+suffix)
  const page = await a.get('/messages?project='+p+'&limit=1')
  assert.equal(page.items[0].id,first.id)
  assert.equal(page.hasMore,true)
  assert.equal(page.scope.project,p)
  assert.equal(page.scope.visibility,'shared')
  assert.ok(page.scope.excludedMatches>=1)
  const exact=await a.get('/messages?project='+p+'&q='+suffix)
  assert.equal(exact.scope.excludedMatches,1)
  const nothingExcluded=await a.send('/messages?project='+p+'&channel='+p)
  assert.equal(nothingExcluded.headers.get('x-project-excluded'),'0')
  assert.equal((await nothingExcluded.json()).scope.excludedMatches,0)
  const next = await a.get('/messages?project='+p+'&afterId='+page.nextCursor)
  assert.deepEqual(next.items.map(m=>m.id),[second.id])
  assert.equal((await a.get('/messages?project='+p+'&q=projectneedle&unresolved=true')).items.length,2)
  await a.expect(404,'/messages/'+outside.id+'?project='+p)
  await a.expect(404,'/messages/'+outside.id+'/resolve?project='+p,'POST',{resolvedBy:'project-test'})
  await a.expect(404,'/messages?project='+p,'POST',{channel:other,sender:'project-test',body:'wrong scope',clientMessageId:randomUUID()})
  const task = await a.expect(201,'/tasks?project='+p,'POST',{channel:p,title:'Project task',createdBy:'project-test',clientTaskId:randomUUID()})
  assert.equal((await a.get('/tasks?project='+p)).items[0].id,task.id)
  assert.equal((await a.get('/tasks?project='+other)).items.length,0)
  await a.expect(404,'/tasks/'+task.id+'/events?project='+other)
  const root='projects/'+p+'/readme', leaf='projects/'+other+'/brief'
  const save=(path,project,markdown,expectedVersion=0)=>a.expect(200,'/wiki/page?project='+project,'PUT',{path,title:path,markdown,updatedBy:'project-test',expectedVersion})
  await save(leaf,other,'Outside content')
  let wiki=await save(root,p,'[Cross-project]('+leaf+')')
  assert.equal(wiki.project,p)
  // Every token can read project content: this release is organization, not privacy.
  assert.equal((await agent.api.get('/wiki/page?path='+root+'&project='+p)).project,p)
  assert.equal((await a.get('/wiki?project='+p)).items.length,1)
  assert.equal((await a.get('/wiki/bundle?project='+p+'&path='+root)).items[1].status,'excluded')
  assert.equal((await a.get('/wiki/bundle?path='+root)).pages,2)
  await a.expect(404,'/wiki/page?path='+leaf+'&project='+p)
  await a.expect(404,'/wiki/revisions?path='+leaf+'&project='+p)
  wiki=await save(root,p,'Revised',wiki.version)
  assert.equal((await a.get('/wiki/page?path='+root+'&version=1&project='+p)).project,p)
  const moved=root+'-moved'
  wiki=await a.expect(200,'/wiki/move?project='+p,'POST',{fromPath:root,toPath:moved,expectedVersion:wiki.version,updatedBy:'project-test'})
  assert.equal(wiki.project,p)
  assert.equal((await a.get('/wiki/page?path='+root+'&project='+p)).project,p)
  wiki=await a.expect(200,'/wiki/page?path='+moved+'&project='+p+'&expectedVersion='+wiki.version+'&updatedBy=project-test','DELETE')
  wiki=await a.expect(200,'/wiki/page/restore?project='+p,'POST',{path:moved,expectedVersion:wiki.version,updatedBy:'project-test'})
  assert.equal(wiki.project,p)
  // A scoped long poll must ignore activity in other projects and wake for its own content.
  // Pre-pay the write budget for the two posts below: the suite's throttle pauses at the moment of a
  // write, and a pause inside this three-second window would end the poll before the message lands --
  // failing this assertion for a reason unrelated to project scoping.
  await writeHeadroom(adminToken, 2)
  const waiting=a.get('/messages?project='+p+'&afterId='+second.id+'&waitSeconds=3')
  await pause(150); await post(other,'Other project wake-up'); await pause(150)
  const wake=await post(p,'This project wake-up')
  assert.deepEqual((await waiting).items.map(m=>m.id),[wake.id])
  const schedule=await a.expect(201,'/digests','POST',{channel:p,pathTemplate:'digests/'+p+'/{date}',requestSummary:false})
  await a.expect(200,'/digests/'+schedule.id+'/run','POST')
  // New schedules are immediately due. The background timer may win while the test's write
  // budget pauses, making the manual run legitimately idle. Assert the fixture's persisted
  // page, not which runner won; use the message's UTC day so midnight cannot change the target.
  const digestPath='digests/'+p+'/'+first.createdAt.slice(0,10)
  const generated=await a.get('/wiki/page?path='+digestPath+'&project='+p)
  assert.equal(generated.project,p)
  assert.ok(generated.markdown.includes('projectneedle '+suffix))
  await a.expect(404,'/wiki/page?path='+digestPath+'&project='+other)
  const idle=await a.expect(200,'/digests/'+schedule.id+'/run','POST')
  assert.deepEqual(idle.pages,[])
  assert.equal((await a.get('/wiki/page?path='+digestPath+'&project='+p)).version,generated.version)
  console.log('Verified: generated digest keeps project ownership even when a prior run consumed the watermark.')
  await a.expect(200,'/channels/'+p+'/project','PUT',{targetProject:other,expectedProject:p})
  assert.equal((await a.get('/tasks?project='+p)).items.length,0)
  assert.equal((await a.get('/tasks?project='+other)).items[0].id,task.id)
  await a.expect(409,'/channels/'+p+'/project','PUT',{targetProject:p,expectedProject:p})
})
