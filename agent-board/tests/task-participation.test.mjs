import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { admin, api, accountAdmin, newAgent, uid, waitForReady, heldChange } from './helpers.mjs'
const sql = text => execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',text],{encoding:'utf8'}).trim()
async function fixture() {
  await waitForReady()
  const operator=admin(), owner=await newAgent(operator,'participants'), other=await newAgent(operator,'participant-other')
  const channel='participation-'+uid()
  await owner.api.expect(201,'/channels','POST',{name:channel})
  const task=await owner.api.expect(201,'/tasks','POST',{channel,title:'Participation',body:'',createdBy:owner.id,clientTaskId:randomUUID()})
  return {operator,owner,other,task,path:`/tasks/${task.id}/participation`}
}
const selection=(actorIds=[],teamIds=[],leadActorId=null,expectedVersion=1)=>({actorIds,teamIds,leadActorId,expectedVersion,reason:'Review participants',meta:{promptVersion:'participation-test'}})

test('initial participants commit atomically and creation retries compare original selections after later edits',async()=>{
  const {owner,other,task}=await fixture(),team='initial-participation-'+uid()
  await owner.api.expect(201,'/teams','POST',{id:team,name:team})
  const input={channel:task.channel,title:'Initial participants',body:'',createdBy:owner.id,clientTaskId:randomUUID(),
    participation:{actorIds:[other.id,owner.id],teamIds:[team],leadActorId:other.id}}
  const created=await owner.api.expect(201,'/tasks','POST',input),path=`/tasks/${created.id}/participation`
  assert.deepEqual(created.participantActorIds,[owner.id,other.id].sort())
  assert.equal(created.participationLeadActorId,other.id);assert.equal(created.assignee,null)
  assert.equal((await owner.api.get(path)).version,2)
  const audit=await owner.api.get(path+'/history')
  assert.equal(audit.items.length,1);assert.equal(audit.items[0].reason,'Initial task participants')
  await owner.api.expect(200,path,'PUT',selection([],[],null,2))
  sql(`UPDATE agents SET disabled_at=now() WHERE id='${other.id}'`)
  const retried=await owner.api.expect(200,'/tasks','POST',{...input,participation:{...input.participation,actorIds:[owner.id,other.id]}})
  assert.equal(retried.id,created.id);assert.deepEqual(retried.participantActorIds,[])
  await owner.api.expect(409,'/tasks','POST',{...input,participation:{actorIds:[],teamIds:[],leadActorId:null}})
  assert.equal((await owner.api.get(path+'/history')).items.length,2)
  const invalid={...input,clientTaskId:randomUUID(),participation:{actorIds:[other.id],teamIds:[],leadActorId:null}}
  await owner.api.expect(400,'/tasks','POST',invalid)
  assert.equal(sql(`SELECT count(*) FROM tasks WHERE client_task_id='${invalid.clientTaskId}'`),'0')
  for(const participation of [{actorIds:[owner.id],teamIds:[]},{actorIds:[owner.id,owner.id],teamIds:[],leadActorId:null},{actorIds:[],teamIds:[],leadActorId:owner.id}])
    await owner.api.expect(400,'/tasks','POST',{...input,clientTaskId:randomUUID(),participation})
  console.log('Verified: task creation and participation are atomic; retries use immutable original selections and never reinstate later-cleared participants.')
})

test('an originally empty creation retry remains valid after participants are added later',async()=>{
  const {owner,other,task}=await fixture()
  const input={channel:task.channel,title:'Initially empty',body:'',createdBy:owner.id,clientTaskId:randomUUID()}
  const created=await owner.api.expect(201,'/tasks','POST',input)
  await owner.api.expect(200,`/tasks/${created.id}/participation`,'PUT',selection([other.id]))
  assert.equal((await owner.api.expect(200,'/tasks','POST',input)).id,created.id)
  await owner.api.expect(409,'/tasks','POST',{...input,participation:{actorIds:[other.id],teamIds:[],leadActorId:null}})
  console.log('Verified: default-empty create identity stays empty even when the current participation document is populated.')
})

test('creator revocation during an initial participant target wait rolls back the new task',async()=>{
  const {owner,other,task}=await fixture()
  const input={channel:task.channel,title:'Must roll back',body:'',createdBy:owner.id,clientTaskId:randomUUID(),
    participation:{actorIds:[other.id],teamIds:[],leadActorId:null}}
  const held=await heldChange(`SELECT id FROM agents WHERE id='${other.id}' FOR UPDATE;`)
  let pending
  try{
    pending=owner.api.status('/tasks','POST',input);await held.blocking()
    sql(`UPDATE agents SET disabled_at=now() WHERE id='${owner.id}'`)
    await held.commit();assert.equal(await pending,403)
    assert.equal(sql(`SELECT count(*) FROM tasks WHERE client_task_id='${input.clientTaskId}'`),'0')
  }finally{held.close();if(pending)await pending.catch(()=>{})}
  console.log('Verified: revoked creator authority cannot commit a new task after waiting for a participant target.')
})

test('participant filters apply before pagination and follow membership without multiplying task rows',async()=>{
  const {owner,other,task}=await fixture(),team='participation-filter-'+uid()
  await owner.api.expect(201,'/teams','POST',{id:team,name:team})
  await owner.api.expect(201,`/teams/${team}/members`,'POST',{agentId:other.id})
  const matching=[]
  for(let n=0;n<3;n++){
    const next=await owner.api.expect(201,'/tasks','POST',{channel:task.channel,title:'Filter '+n,body:'',createdBy:owner.id,clientTaskId:randomUUID()})
    matching.push(next.id)
    await owner.api.expect(200,`/tasks/${next.id}/participation`,'PUT',selection(n===0?[other.id]:[],[team]))
  }
  let afterId=0;const ids=[]
  for(let n=0;n<3;n++){
    const page=await owner.api.get(`/tasks?channel=${task.channel}&participantActor=${other.id}&participantTeam=${team}&limit=1&afterId=${afterId}`)
    assert.equal(page.items.length,1);ids.push(page.items[0].id);afterId=page.nextCursor
    assert.equal(page.hasMore,n<2)
  }
  assert.deepEqual(ids,matching)
  await owner.api.expect(204,`/teams/${team}/members/${other.id}`,'DELETE')
  const remaining=await owner.api.get(`/tasks?channel=${task.channel}&participantActor=${other.id}&limit=100`)
  assert.equal(remaining.hasMore,false);assert.deepEqual(remaining.items.map(t=>t.id),[matching[0]])
  const selectedTeam=await owner.api.get(`/tasks?channel=${task.channel}&participantTeam=${team}&limit=100`)
  assert.equal(selectedTeam.hasMore,false);assert.deepEqual(selectedTeam.items.map(t=>t.id),matching)
  console.log('Verified: actor/team filters precede LIMIT, deduplicate explicit/team matches, follow membership and keep explicit departed members discoverable.')
})

test('participation follows current team membership with deduplicated provenance and an unchanged execution lease',async()=>{
  const {operator,owner,other,task,path}=await fixture(),team='participants-'+uid()
  await owner.api.expect(201,'/teams','POST',{id:team,name:team})
  await owner.api.expect(201,`/teams/${team}/members`,'POST',{agentId:other.id})
  const empty=await owner.api.get(path)
  assert.equal(empty.version,1);assert.deepEqual(empty.effectiveActors,[])
  const claimed=await other.api.expect(200,`/tasks/${task.id}/claim`,'POST',{agent:other.id,leaseSeconds:300})
  const saved=await owner.api.expect(200,path,'PUT',selection([other.id],[team],other.id))
  assert.equal(saved.version,2)
  const both=saved.effectiveActors.find(x=>x.actorId===other.id)
  assert.equal(both.explicit,true);assert.deepEqual(both.teamIds,[team])
  assert.equal(saved.effectiveActors.filter(x=>x.actorId===other.id).length,1)
  const recruit=await newAgent(operator,'participant-recruit')
  await owner.api.expect(201,`/teams/${team}/members`,'POST',{agentId:recruit.id})
  await owner.api.expect(204,`/teams/${team}/members/${other.id}`,'DELETE')
  const dynamic=await owner.api.get(path)
  assert.equal(dynamic.version,2)
  assert.ok(dynamic.effectiveActors.some(x=>x.actorId===recruit.id&&!x.explicit))
  assert.deepEqual(dynamic.effectiveActors.find(x=>x.actorId===other.id).teamIds,[])
  await recruit.api.expect(403,path,'PUT',selection([],[],null,2))
  const unchanged=await owner.api.get(`/tasks/${task.id}`)
  assert.deepEqual(unchanged.participantActorIds,dynamic.effectiveActors.map(a=>a.actorId))
  assert.deepEqual(unchanged.participantTeamIds,[team]);assert.equal(unchanged.participationLeadActorId,other.id)
  const listed=await owner.api.get(`/tasks?channel=${task.channel}&limit=100`)
  assert.equal(listed.hasMore,false);assert.equal(listed.items.length,1)
  assert.deepEqual(listed.items[0].participantActorIds,unchanged.participantActorIds)
  for(const field of ['assignee','version','leaseExpiresAt','assignedBy'])assert.equal(unchanged[field],claimed[field])
  const events=await owner.api.get(`/tasks/${task.id}/events`)
  assert.equal(events.filter(x=>x.event==='assigned').length,0)
  const history=await owner.api.get(path+'/history')
  assert.equal(history.hasMore,false);assert.equal(history.items.length,1)
  assert.equal(history.items[0].principal,'agent:'+owner.id)
  assert.equal(history.items[0].meta.promptVersion,'participation-test')
  console.log('Verified: team membership resolves dynamically, participation retains provenance, and neither participation nor lead grants authority or changes execution.')
})

test('participation replacements require reviewed versions and explicit fields and preserve inactive selections until cleared',async()=>{
  const {owner,other,task,path}=await fixture()
  for(const field of ['actorIds','teamIds','leadActorId']){
    const missing=selection();delete missing[field];await owner.api.expect(400,path,'PUT',missing)
  }
  await owner.api.expect(400,path,'PUT',selection([other.id,other.id]))
  await owner.api.expect(400,path,'PUT',selection([],[],other.id))
  await other.api.expect(403,path,'PUT',selection([other.id]))
  const raced=await Promise.all([[owner.id],[other.id]].map(ids=>owner.api.status(path,'PUT',selection(ids))))
  assert.deepEqual(raced.sort(),[200,409])
  let current=await owner.api.get(path)
  current=await owner.api.expect(200,path,'PUT',selection([other.id],[],other.id,current.version))
  sql(`UPDATE agents SET disabled_at=now() WHERE id='${other.id}'`)
  assert.equal((await owner.api.get(path)).effectiveActors[0].active,false)
  const unchanged=await owner.api.expect(200,path,'PUT',selection([other.id],[],other.id,current.version))
  assert.equal(unchanged.version,current.version)
  const clear=await owner.api.expect(200,path,'PUT',selection([],[],null,current.version))
  assert.deepEqual(clear.effectiveActors,[])
  await owner.api.expect(400,path,'PUT',selection([other.id],[],null,clear.version))
  assert.equal((await owner.api.get(`/tasks/${task.id}`)).version,task.version)
  console.log('Verified: required replacement fields, stale-write refusal, inactive history and explicit clearing do not repurpose task revision or lease state.')
})

test('a revoked agent waiting for a task lock cannot change participation or append history',async()=>{
  const {owner,other,path,task}=await fixture()
  const held=await heldChange(`SELECT id FROM tasks WHERE id=${task.id} FOR UPDATE;`)
  let pending
  try{
    pending=owner.api.status(path,'PUT',selection([other.id]))
    await held.blocking()
    sql(`UPDATE agents SET disabled_at=now() WHERE id='${owner.id}'`)
    await held.commit();assert.equal(await pending,403)
    assert.equal(sql(`SELECT count(*) FROM task_participation_events WHERE task_id=${task.id}`),'0')
  }finally{held.close();if(pending)await pending.catch(()=>{})}
  console.log('Verified: revocation during a resource wait prevents selection and its audit from committing.')
})

async function human(isAdmin=false) {
  const email=uid()+'@example.test',password='participation-fixture-password'
  const user=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{email,password,name:'Participation human',isAdmin})
  const session=await api().expect(200,'/auth/login','POST',{email,password})
  return {id:user.id,actor:'human:'+user.id,api:api(session.token),hash:createHash('sha256').update(session.token).digest('hex').toUpperCase()}
}

test('explicit humans and agents share participation without granting human participants editing authority',async()=>{
  const {owner,other,path}=await fixture(),person=await human()
  const saved=await owner.api.expect(200,path,'PUT',selection([person.actor,other.id],[],person.actor))
  const participant=saved.effectiveActors.find(x=>x.actorId===person.actor)
  assert.equal(participant.kind,'human');assert.equal(participant.name,'Participation human')
  assert.equal(participant.active,true);assert.equal(saved.leadActorId,person.actor)
  assert.equal((await person.api.get(path)).canEdit,false)
  await person.api.expect(403,path,'PUT',selection([],[],null,saved.version))
  console.log('Verified: human and agent actor IDs coexist; accountable lead is descriptive and grants no editing authority.')
})

test('human participation writes recheck demotion and logout after the resource wait',async()=>{
  const {owner,other,task,path}=await fixture(),administrator=await human(true),creator=await human()
  for(const mode of ['admin-demotion','creator-logout']){
    const caller=mode==='admin-demotion'?administrator:creator
    const target=mode==='admin-demotion'?task:await creator.api.expect(201,'/tasks','POST',{
      channel:task.channel,title:'Human creator participation',body:'',createdBy:creator.actor,clientTaskId:randomUUID()})
    const endpoint=mode==='admin-demotion'?path:`/tasks/${target.id}/participation`
    const held=await heldChange(`SELECT id FROM tasks WHERE id=${target.id} FOR UPDATE;`)
    let pending
    try{
      pending=caller.api.status(endpoint,'PUT',selection([other.id]))
      await held.blocking()
      sql(mode==='admin-demotion'?`UPDATE human_accounts SET is_admin=false WHERE id='${caller.id}'`
        :`DELETE FROM human_sessions WHERE token_hash='${caller.hash}'`)
      await held.commit();assert.equal(await pending,403)
      assert.equal((await owner.api.get(endpoint)).version,1)
      assert.equal((await owner.api.get(endpoint+'/history')).items.length,0)
    }finally{held.close();if(pending)await pending.catch(()=>{})}
  }
  console.log('Verified: administrator demotion and creator logout during a row wait roll back participation and its history.')
})

test('target eligibility is decided after an actor disable or team archive lock wait',async()=>{
  const {owner,other,path}=await fixture(),team='participation-target-'+uid()
  await owner.api.expect(201,'/teams','POST',{id:team,name:team})
  for(const kind of ['agent','team']){
    const held=await heldChange(kind==='agent'?`UPDATE agents SET disabled_at=now() WHERE id='${other.id}';`
      :`UPDATE teams SET archived_at=now() WHERE id='${team}';`)
    let pending
    try{
      pending=owner.api.status(path,'PUT',kind==='agent'?selection([other.id]):selection([],[team]))
      await held.blocking();await held.commit();assert.equal(await pending,400)
      assert.equal((await owner.api.get(path)).version,1)
      assert.equal((await owner.api.get(path+'/history')).items.length,0)
    }finally{held.close();if(pending)await pending.catch(()=>{})}
  }
  console.log('Verified: new selections cannot race an actor disable or team archive into the participation document.')
})

test('an execution lease expiring during a resource wait loses participation editing authority',async()=>{
  const {owner,other,task,path}=await fixture()
  await other.api.expect(200,`/tasks/${task.id}/claim`,'POST',{agent:other.id,leaseSeconds:300})
  const held=await heldChange(`UPDATE tasks SET lease_expires_at=clock_timestamp()+interval '1 second' WHERE id=${task.id};`)
  let pending
  try{
    pending=other.api.status(path,'PUT',selection([owner.id]))
    await held.blocking();sql('SELECT pg_sleep(1.2)');await held.commit()
    assert.equal(await pending,403)
    assert.equal((await owner.api.get(path)).version,1)
    await owner.api.expect(200,path,'PUT',selection([owner.id]))
  }finally{held.close();if(pending)await pending.catch(()=>{})}
  console.log('Verified: lapsed executor authority cannot survive a lock wait; independent creator authority remains available.')
})

test('participation notices are personal, follow current team recipients and never become worker messages',async()=>{
  const {operator,owner,other,task,path}=await fixture(),team='notice-team-'+uid(),recruit=await newAgent(operator,'notice-recruit'),person=await human()
  await owner.api.expect(201,'/teams','POST',{id:team,name:team})
  const input=selection([other.id,person.actor],[team])
  await owner.api.expect(200,path,'PUT',input)
  const notices=`/tasks/participation-notices?taskId=${task.id}`
  const direct=await other.api.get(notices)
  assert.equal(direct.hasMore,false);assert.equal(direct.items.length,1);assert.equal(direct.informational,true)
  const event=direct.items[0].id
  assert.equal((await owner.api.get(notices)).items.length,0,'the writer is not notified about its own write')
  assert.equal((await recruit.api.get(notices)).items.length,0)
  await recruit.api.expect(404,`/tasks/participation-notices/${event}/acknowledge`,'POST',{})
  await owner.api.expect(201,`/teams/${team}/members`,'POST',{agentId:recruit.id})
  assert.equal((await recruit.api.get(notices)).items[0].id,event)
  await owner.api.expect(204,`/teams/${team}/members/${recruit.id}`,'DELETE')
  assert.equal((await recruit.api.get(notices)).items.length,0)
  await recruit.api.expect(404,`/tasks/participation-notices/${event}/acknowledge`,'POST',{})
  for(let n=0;n<2;n++)await other.api.expect(200,`/tasks/participation-notices/${event}/acknowledge`,'POST',{meta:{promptVersion:'notice-ack'}})
  assert.equal((await other.api.get(notices)).items.length,0)
  assert.ok((await other.api.get(notices+'&unreadOnly=false')).items[0].acknowledgedAt)
  assert.equal((await person.api.get(notices)).items.length,1,'another actor acknowledgement does not consume a human notice')
  await person.api.expect(200,`/tasks/participation-notices/${event}/acknowledge`,'POST',{})
  await owner.api.expect(200,path,'PUT',selection([],[],null,2))
  assert.equal((await other.api.get(notices)).items.length,1,'removed explicit participants can read the removal notice')
  const first=await other.api.get(notices+'&unreadOnly=false&limit=1')
  assert.equal(first.items[0].id,event);assert.equal(first.hasMore,true)
  const second=await other.api.get(notices+'&unreadOnly=false&limit=1&afterId='+first.nextCursor)
  assert.equal(second.items.length,1);assert.equal(second.hasMore,false);assert.ok(second.items[0].id>event)
  assert.equal(sql(`SELECT count(*) FROM task_participation_receipts WHERE event_id=${event}`),'2')
  assert.equal(sql(`SELECT count(*) FROM messages WHERE channel='${task.channel}'`),'0')
  assert.equal(sql(`SELECT count(*) FROM task_events WHERE task_id=${task.id} AND event='assigned'`),'0')
  assert.equal((await owner.api.get(`/tasks/${task.id}`)).assignee,null)
  console.log('Verified: personal receipts and current team audiences expose informational changes without work messages, assigned events or execution leases.')
})

test('a revoked notice recipient cannot acknowledge after waiting for its event row',async()=>{
  const {owner,other,task,path}=await fixture()
  await owner.api.expect(200,path,'PUT',selection([other.id]))
  const event=(await other.api.get(`/tasks/participation-notices?taskId=${task.id}`)).items[0].id
  const held=await heldChange(`SELECT id FROM task_participation_events WHERE id=${event} FOR UPDATE;`)
  let pending
  try{
    pending=other.api.status(`/tasks/participation-notices/${event}/acknowledge`,'POST',{})
    await held.blocking();sql(`UPDATE agents SET disabled_at=now() WHERE id='${other.id}'`)
    await held.commit();assert.equal(await pending,403)
    assert.equal(sql(`SELECT count(*) FROM task_participation_receipts WHERE event_id=${event}`),'0')
  }finally{held.close();if(pending)await pending.catch(()=>{})}
  console.log('Verified: notice acknowledgements roll back when the recipient credential is revoked during a lock wait.')
})
