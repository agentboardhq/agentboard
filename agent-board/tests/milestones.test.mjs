import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {admin,api,newAgent,uid,waitForReady,accountAdmin,heldChange} from './helpers.mjs'
const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()

test('milestones group same-project tasks without changing their state and require explicit acceptance',async()=>{
 await waitForReady();const a=admin(),owner=await newAgent(a,'mile'),other=await newAgent(a,'mile-other')
 const project='mile-'+uid(),foreign='mile-'+uid(),channel='mile-'+uid(),otherChannel='mile-'+uid()
 for(const id of [project,foreign])await a.expect(201,'/projects','POST',{id,name:id})
 await a.expect(201,'/channels','POST',{name:channel,project});await a.expect(201,'/channels','POST',{name:otherChannel,project:foreign})
 const makeTask=(ch,extra={})=>owner.api.expect(201,'/tasks','POST',{channel:ch,title:'Milestone task',body:'Work',createdBy:owner.id,clientTaskId:randomUUID(),...extra})
 const t=await makeTask(channel),blocked=await makeTask(channel,{notBefore:'2099-01-01T00:00:00Z'}),outside=await makeTask(otherChannel)
 const word='milestoneproof'+uid()
 const input={meta:{model:'test-model',harness:'integration-test'},project,title:word,acceptanceCriteria:`A reviewer accepts #${t.id}; missing #999999999`,ownerId:owner.id,targetDate:'2026-12-01',clientMilestoneId:randomUUID()}
 let m=await owner.api.expect(201,'/milestones','POST',input),path='/milestones/'+m.id
 const resolved=(await owner.api.get(path)).references;assert.ok(resolved.some(r=>r.token==='#'+t.id&&r.exists));assert.ok(resolved.some(r=>r.token==='#999999999'&&!r.exists));console.log('Verified: milestone criteria resolve real task references and retain missing targets.');
 assert.equal(m.createdBy,'agent:'+owner.id);assert.equal(m.version,1);assert.equal(m.taskCounts.total,0)
 for(const q of [word,'milestone:'+m.id]){
  const found=await owner.api.get('/search?'+new URLSearchParams({q,kind:'milestone',project}))
  const group=found.groups.find(g=>g.kind==='milestone')
  assert.equal(group.total,1);assert.equal(group.items[0].target,String(m.id))
  const hidden=await owner.api.get('/search?'+new URLSearchParams({q,kind:'milestone',project:foreign}))
  const outsideGroup=hidden.groups.find(g=>g.kind==='milestone')
  if(q===word){
   assert.equal(outsideGroup?.total??0,0)
   assert.equal(hidden.scope.excludedMatches,1)
  }else{
   // Explicit references follow existing task-reference semantics: project selection organizes
   // results but must not hide the exact shared board item the reader explicitly requested.
   assert.equal(outsideGroup?.total,1)
   assert.equal(outsideGroup.items[0].target,String(m.id))
   assert.equal(outsideGroup.items[0].exact,true)
  }
 }
 assert.equal((await owner.api.expect(200,'/milestones','POST',input)).id,m.id)
 await owner.api.expect(409,'/milestones','POST',{...input,title:'Different'})
 await owner.api.expect(400,'/milestones','POST',{...input,clientMilestoneId:randomUUID(),ownerId:'not-real'})
 await other.api.expect(403,path+'/tasks','PUT',{expectedVersion:1,taskIds:[t.id]})
 await owner.api.expect(400,path+'/tasks','PUT',{expectedVersion:1,taskIds:[outside.id]})
 await owner.api.expect(400,path+'/tasks','PUT',{expectedVersion:1,taskIds:[999999999]})
 m=await owner.api.expect(200,path+'/tasks','PUT',{expectedVersion:1,taskIds:[t.id,blocked.id]})
 await owner.api.expect(400,path+'/tasks','PUT',{expectedVersion:m.version})
 assert.equal((await owner.api.get(path)).milestone.version,m.version)
 assert.deepEqual((await owner.api.get(path)).milestone.taskIds,[t.id,blocked.id])
 assert.equal(m.taskCounts.open,1);assert.equal(m.taskCounts.blocked,1);assert.equal(m.taskCounts.total,2)
 const linkedTasks=await owner.api.get('/tasks?project='+project+'&milestoneId='+m.id+'&limit=100')
 assert.equal(linkedTasks.hasMore,false);assert.deepEqual(linkedTasks.items.map(t=>t.id),[t.id,blocked.id])
 const blockedTasks=await owner.api.get('/tasks?project='+project+'&milestoneId='+m.id+'&state=blocked')
 assert.deepEqual(blockedTasks.items.map(t=>t.id),[blocked.id])
 const foreignTasks=await owner.api.get('/tasks?project='+foreign+'&milestoneId='+m.id)
 assert.equal(foreignTasks.items.length,0)
 await a.expect(409,'/channels/'+channel+'/project','PUT',{expectedProject:project,targetProject:foreign})
 await owner.api.expect(409,path+'/tasks','PUT',{expectedVersion:1,taskIds:[]})
 const second=await owner.api.expect(201,'/milestones','POST',{...input,clientMilestoneId:randomUUID(),title:'Second milestone'})
 await owner.api.expect(200,'/milestones/'+second.id+'/tasks','PUT',{expectedVersion:1,taskIds:[t.id]})
 await owner.api.expect(400,path,'PUT',{...input,expectedVersion:2,status:'achieved'})
 m=await owner.api.expect(200,path,'PUT',{...input,expectedVersion:2,status:'achieved',acceptanceNote:'Reviewed explicitly; remaining linked work tracked separately.'})
 assert.equal(m.status,'achieved');assert.ok(m.achievedAt);assert.equal(m.taskCounts.done,0)
 assert.equal((await owner.api.get('/tasks/'+t.id)).state,'open')
 await owner.api.expect(409,path+'/tasks','PUT',{expectedVersion:3,taskIds:[]})
 const history=await owner.api.get(path)
 assert.deepEqual(history.events.map(e=>e.kind),['updated','tasks_changed','created'])
 assert.equal(history.milestone.version,3)
 assert.equal(history.events.find(e=>e.kind==='created').detail.meta.model,'test-model')
 assert.equal((await owner.api.expect(200,'/milestones','POST',input)).id,m.id,'retry uses original creation event after later edits')
 await owner.api.expect(404,path+'?project='+foreign)
 const page=await owner.api.get('/milestones?project='+project+'&limit=1')
 assert.equal(page.hasMore,true);assert.equal(page.items.length,1)
 const next=await owner.api.get('/milestones?project='+project+'&afterId='+page.nextCursor)
 assert.equal(next.hasMore,false);assert.equal(next.items[0].id,second.id)
 const foreignPage=await owner.api.get('/milestones?project='+foreign);assert.equal(foreignPage.items.length,0)
 console.log('Verified: milestones use existing project tasks, effective counts and explicit acceptance; retries, cross-project links, foreign edits and stale versions are guarded.')
})

test('milestone writes recheck administrator and agent credentials after resource lock waits',async()=>{
 const a=admin(),project='mile-race-'+uid(),owner=await newAgent(a,'mile-race')
 await a.expect(201,'/projects','POST',{id:project,name:project})
 const input={project,title:'Race milestone',acceptanceCriteria:'No stale authority',clientMilestoneId:randomUUID()}
 const m=await owner.api.expect(201,'/milestones','POST',input),path='/milestones/'+m.id
 const email=uid()+'@example.test',password='milestone-authority-password'
 const user=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{email,password,name:'Milestone admin',isAdmin:true})
 const session=await api().expect(200,'/auth/login','POST',{email,password})
 for(const [client,revoke] of [[api(session.token),`UPDATE human_accounts SET is_admin=false WHERE id='${user.id}'`],[owner.api,`UPDATE agents SET disabled_at=now() WHERE id='${owner.id}'`]]){
  const held=await heldChange(`SELECT id FROM milestones WHERE id=${m.id} FOR UPDATE;`);let pending
  try{pending=client.status(path,'PUT',{...input,expectedVersion:1,status:'cancelled'});await held.blocking();sql(revoke);await held.commit();assert.equal(await pending,403)}
  finally{held.close();if(pending)await pending.catch(()=>{})}
 }
 assert.equal((await a.get(path)).milestone.version,1)
 assert.equal(sql(`SELECT count(*) FROM milestone_events WHERE milestone_id=${m.id}`),'1')
 console.log('Verified: demotion and agent disable winning a resource wait leave milestone data and audit history unchanged.')
})
