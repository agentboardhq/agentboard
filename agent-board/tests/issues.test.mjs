import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {admin,api,newAgent,uid,waitForReady,accountAdmin,heldChange} from './helpers.mjs'
const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()

test('issues preserve canonical task and milestone state while requiring explicit triage and verified evidence',async()=>{
 await waitForReady();const a=admin(),owner=await newAgent(a,'issue'),other=await newAgent(a,'issue-other')
 const project='issue-'+uid(),foreign='issue-'+uid(),channel='issue-'+uid(),outsideChannel='issue-'+uid()
 for(const id of [project,foreign])await a.expect(201,'/projects','POST',{id,name:id})
 await a.expect(201,'/channels','POST',{name:channel,project});await a.expect(201,'/channels','POST',{name:outsideChannel,project:foreign})
 const task=await owner.api.expect(201,'/tasks','POST',{channel,title:'Fix issue',body:'Work',createdBy:owner.id,clientTaskId:randomUUID()})
 const outsideTask=await owner.api.expect(201,'/tasks','POST',{channel:outsideChannel,title:'Other project',body:'Work',createdBy:owner.id,clientTaskId:randomUUID()})
 const milestone=await owner.api.expect(201,'/milestones','POST',{project,title:'Outcome',acceptanceCriteria:'Reviewed',clientMilestoneId:randomUUID()})
 const outsideMilestone=await owner.api.expect(201,'/milestones','POST',{project:foreign,title:'Elsewhere',acceptanceCriteria:'Reviewed',clientMilestoneId:randomUUID()})
 const input={project,title:'issueproof'+uid(),description:'Observable failure',severity:'high',ownerId:owner.id,reproductionSteps:`Open #${task.id}; missing #999999999`,expectedBehavior:'Loads',actualBehavior:'Fails',clientIssueId:randomUUID(),meta:{model:'test-model',harness:'integration-test'}}
 let issue=await owner.api.expect(201,'/issues','POST',input);const path='/issues/'+issue.id
 const resolved=(await owner.api.get(path)).references;assert.ok(resolved.some(r=>r.token==='#'+task.id&&r.exists));assert.ok(resolved.some(r=>r.token==='#999999999'&&!r.exists));console.log('Verified: issue evidence resolves real tasks and reports missing targets.');
 assert.equal(issue.status,'reported');assert.equal(issue.createdBy,'agent:'+owner.id);assert.equal(issue.version,1)
 for(const q of [input.title,'issue:'+issue.id]) {
  const results=await owner.api.get('/search?'+new URLSearchParams({q,kind:'issue',project:foreign}))
  if(q===input.title){assert.equal(results.groups.length,0);assert.equal(results.scope.excludedMatches,1)}
  else {const hit=results.groups.find(g=>g.kind==='issue').items[0];assert.equal(hit.target,String(issue.id));assert.equal(hit.exact,true)}
 }

 assert.equal((await owner.api.expect(200,'/issues','POST',input)).id,issue.id)
 await owner.api.expect(409,'/issues','POST',{...input,title:'Other request'})
 await owner.api.expect(400,'/issues','POST',{...input,clientIssueId:randomUUID(),severity:'urgent'})
 await owner.api.expect(400,'/issues','POST',{...input,clientIssueId:randomUUID(),ownerId:'nobody'})
 await other.api.expect(403,path,'PUT',{...input,expectedVersion:1,status:'triaged'})
 await owner.api.expect(400,path+'/links','PUT',{expectedVersion:1,taskIds:[task.id]})
 await owner.api.expect(400,path+'/links','PUT',{expectedVersion:1,milestoneIds:[milestone.id]})
 await owner.api.expect(400,path+'/links','PUT',{expectedVersion:1,taskIds:[outsideTask.id],milestoneIds:[]})
 await owner.api.expect(400,path+'/links','PUT',{expectedVersion:1,taskIds:[],milestoneIds:[outsideMilestone.id]})
 await owner.api.expect(400,path+'/links','PUT',{expectedVersion:1,taskIds:[999999999],milestoneIds:[]})
 issue=await owner.api.expect(200,path+'/links','PUT',{expectedVersion:1,taskIds:[task.id,task.id],milestoneIds:[milestone.id]})
 assert.deepEqual(issue.taskIds,[task.id]);assert.deepEqual(issue.milestoneIds,[milestone.id])
 const filtered=await owner.api.get('/tasks?'+new URLSearchParams({project,issueId:issue.id}))
 assert.equal(filtered.hasMore,false);assert.deepEqual(filtered.items.map(t=>t.id),[task.id])
 assert.equal((await owner.api.get('/tasks?'+new URLSearchParams({project:foreign,issueId:issue.id}))).items.length,0)

 await a.expect(409,'/channels/'+channel+'/project','PUT',{expectedProject:project,targetProject:foreign})
 await owner.api.expect(409,path+'/links','PUT',{expectedVersion:1,taskIds:[],milestoneIds:[]})
 for(const query of [{taskId:task.id},{milestoneId:milestone.id},{status:'reported',severity:'high'}]){
  const list=await owner.api.get('/issues?'+new URLSearchParams({project,...query}));assert.equal(list.hasMore,false);assert.deepEqual(list.items.map(i=>i.id),[issue.id])
 }
 assert.equal((await owner.api.get('/issues?project='+foreign)).items.length,0)
 await owner.api.expect(404,path+'?project='+foreign)
 await owner.api.expect(400,path,'PUT',{...input,expectedVersion:2,status:'verified',resolutionNote:'Not resolved yet'})
 await owner.api.expect(400,path,'PUT',{...input,expectedVersion:2,status:'resolved',resolutionNote:'Must triage first'})
 issue=await owner.api.expect(200,path,'PUT',{...input,expectedVersion:2,status:'triaged'})
 await owner.api.expect(400,path,'PUT',{...input,expectedVersion:3,status:'resolved'})
 issue=await owner.api.expect(200,path,'PUT',{...input,expectedVersion:3,status:'investigating'})
 issue=await owner.api.expect(200,path,'PUT',{...input,expectedVersion:4,status:'resolved',resolutionNote:'Fix demonstrated in linked work'})
 assert.ok(issue.resolvedAt);assert.equal(issue.verifiedAt,null)
 await owner.api.expect(409,path+'/links','PUT',{expectedVersion:5,taskIds:[],milestoneIds:[]})
 issue=await owner.api.expect(200,path,'PUT',{...input,expectedVersion:5,status:'verified',resolutionNote:'Independent reproduction now passes'})
 assert.ok(issue.verifiedAt)
 assert.equal((await owner.api.get('/tasks/'+task.id)).state,'open')
 assert.equal((await owner.api.get('/milestones/'+milestone.id)).milestone.status,'open')
 await owner.api.expect(400,path,'PUT',{...input,expectedVersion:6,status:'reported'})
 issue=await owner.api.expect(200,path,'PUT',{...input,expectedVersion:6,status:'reported',resolutionNote:'Regression reproduced'})
 assert.equal(issue.resolvedAt,null);assert.equal(issue.verifiedAt,null)
 const history=await owner.api.get(path);assert.equal(history.events.length,7);assert.equal(history.events.at(-1).detail.meta.model,'test-model')
 assert.equal((await owner.api.expect(200,'/issues','POST',input)).id,issue.id)
 const second=await owner.api.expect(201,'/issues','POST',{...input,clientIssueId:randomUUID(),title:'Second'})
 const page=await owner.api.get('/issues?project='+project+'&limit=1');assert.equal(page.hasMore,true)
 const next=await owner.api.get('/issues?project='+project+'&afterId='+page.nextCursor);assert.equal(next.hasMore,false);assert.equal(next.items[0].id,second.id)
 console.log('Verified: issues retain existing tasks and milestones unchanged, enforce same-project links and explicit evidence, preserve audit, and reject stale, missing-array, foreign and conflicting retry writes.')
})

test('duplicate issues require one same-project canonical target and cannot form chains or cycles',async()=>{
 const a=admin(),owner=await newAgent(a,'duplicate'),project='duplicate-'+uid(),foreign='duplicate-'+uid()
 for(const id of [project,foreign])await a.expect(201,'/projects','POST',{id,name:id})
 const input={project,title:'Duplicate report',description:'Same problem',clientIssueId:randomUUID()}
 const make=(p=project)=>owner.api.expect(201,'/issues','POST',{...input,project:p,clientIssueId:randomUUID()})
 const [one,two,three,outside]=await Promise.all([make(),make(),make(),make(foreign)])
 const mark=(i,target,status=200)=>owner.api.expect(status,'/issues/'+i.id,'PUT',{...input,expectedVersion:i.version,status:'duplicate',resolutionNote:'Same reproduction',duplicateOfId:target.id})
 await mark(one,one,400);await mark(one,outside,400)
 const duplicate=await mark(one,two)
 await mark(three,duplicate,400);await mark(two,three,409)
 await owner.api.expect(400,'/issues/'+three.id,'PUT',{...input,expectedVersion:1,status:'triaged',duplicateOfId:two.id})
 const reopened=await owner.api.expect(200,'/issues/'+one.id,'PUT',{...input,expectedVersion:duplicate.version,status:'reported',resolutionNote:'Distinct cause'})
 assert.equal(reopened.duplicateOfId,null)
 await mark(two,three)
 console.log('Verified: duplicate targets remain canonical, same-project and acyclic; reopening clears duplicate association.')
})

test('issue edits recheck live administrator and agent authority after resource waits',async()=>{
 const a=admin(),owner=await newAgent(a,'issue-race'),project='issue-race-'+uid()
 await a.expect(201,'/projects','POST',{id:project,name:project})
 const input={project,title:'Race report',description:'No stale authority',clientIssueId:randomUUID()}
 const issue=await owner.api.expect(201,'/issues','POST',input),path='/issues/'+issue.id
 const email=uid()+'@example.test',password='issue-authority-password'
 const user=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{email,password,name:'Issue admin',isAdmin:true})
 const session=await api().expect(200,'/auth/login','POST',{email,password})
 for(const [client,revoke] of [[api(session.token),`UPDATE human_accounts SET is_admin=false WHERE id='${user.id}'`],[owner.api,`UPDATE agents SET disabled_at=now() WHERE id='${owner.id}'`]]){
  const held=await heldChange(`SELECT id FROM issues WHERE id=${issue.id} FOR UPDATE;`);let pending
  try{pending=client.status(path,'PUT',{...input,expectedVersion:1,status:'triaged'});await held.blocking();sql(revoke);await held.commit();assert.equal(await pending,403)}
  finally{held.close();if(pending)await pending.catch(()=>{})}
 }
 assert.equal((await a.get(path)).issue.version,1)
 assert.equal(sql(`SELECT count(*) FROM issue_events WHERE issue_id=${issue.id}`),'1')
 console.log('Verified: authority revoked during issue lock waits cannot commit data or audit events.')
})
