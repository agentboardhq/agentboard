import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {execFile} from 'node:child_process'
import {api,uid,newAgent,base,adminToken,writeHeadroom,pause} from './helpers.mjs'
import {fixture} from './provisioning.test.mjs'
import {accountAdmin, heldChange} from './helpers.mjs'
const root='/provisioning/execution-allowances', runtime='/provisioning/runtime-approvals'
const vector=JSON.parse(readFileSync(new URL('./runtime-approval-vector.json',import.meta.url)))
async function setup({slack=0,unknown=false,extra=false}={}){
 const f=await fixture();await f.save()
 const member={...f.request({mode:'direct'}),runtime:'antigravity',model:'fixture',host:'fixture',worktree:'/tmp/fixture',maxTurns:1,timeoutSeconds:240,startup:false,reuseExisting:false}
 const extraMember=extra?{...member,...f.request({mode:'direct'})}:null
 const plan={id:randomUUID(),title:'Allowance fixture',objective:'Preserve usage',maxTeamTurns:1+slack+(extra?1:0),members:extra?[member,extraMember]:[member]}
 await f.recruiter.api.expect(200,'/provisioning/plans','POST',plan)
 await f.op.expect(200,'/provisioning/plans/'+plan.id+'/decision','POST',{decision:'approve'})
 const issued=await f.recruiter.api.expect(200,'/provisioning/plans/'+plan.id+'/members/'+member.agentId,'POST')
 await f.op.expect(204,'/agents/'+member.agentId+'/approve','POST')
 // The recruiter posts every handoff below, so it must be allowed to give this agent work (#816).
 await (await accountAdmin()).expect(200,'/agents/'+member.agentId+'/work-givers','PUT',{principal:'agent:'+f.recruiter.id,allowed:true})
 const child=api(issued.agent.token)
 const revision={id:randomUUID(),agentId:member.agentId,planId:plan.id,requestId:member.requestId,expectedPreviousId:null,previousBindingSha256:'a'.repeat(64),legacyUnknownProvenance:true,manifest:structuredClone(vector.manifest),reason:'Synthetic baseline'}
 await f.op.expect(200,runtime,'POST',revision)
 await f.op.expect(200,runtime+'/'+revision.id+'/decision','POST',{decision:'approve'})
 const ack={migrationId:randomUUID(),manifestSha256:vector.sha256,previousBindingSha256:'a'.repeat(64),newBindingSha256:'b'.repeat(64),preservedStateSha256:'c'.repeat(64),attemptsBefore:1,attemptsAfter:1,lifetimeLimitBefore:1,lifetimeLimitAfter:1}
 await child.expect(200,runtime+'/'+revision.id+'/ack','POST',ack)
 const channel='allowance-'+uid();await f.recruiter.api.expect(201,'/channels','POST',{name:channel,project:f.project})
 const task=await f.recruiter.api.expect(201,'/tasks','POST',{channel,createdBy:f.recruiter.id,title:'Allowance task',body:'fixture',clientTaskId:randomUUID()})
 await child.expect(200,'/tasks/'+task.id+'/claim','POST',{agent:member.agentId,leaseSeconds:3600})
 const message=()=>f.recruiter.api.expect(201,'/messages','POST',{channel,sender:f.recruiter.id,recipient:member.agentId,body:'Work on #'+task.id,kind:'handoff',clientMessageId:randomUUID()})
 const baseline={id:randomUUID(),planId:plan.id,reason:'Observed original usage',members:[{agentId:member.agentId,requestId:member.requestId,runtimeRevisionId:unknown?null:revision.id,consumedFloor:1,unknownHistory:unknown,stateSha256:ack.preservedStateSha256,sourceCutoverId:0}]}
 const grant=(over={})=>({id:randomUUID(),planId:plan.id,agentId:member.agentId,requestId:member.requestId,runtimeRevisionId:revision.id,expectedVersion:1,additionalTurns:1,additionalTeamTurns:1,expiresAt:new Date(Date.now()+600000).toISOString(),allowedTaskIds:[task.id],reason:'Explicit synthetic extra turn',...over})
 const approve=async(g)=>{await f.op.expect(200,root+'/grants','POST',g);return f.op.expect(200,root+'/grants/'+g.id+'/decision','POST',{decision:'approve'})}
 const reservation=async(g,over={})=>({id:randomUUID(),grantId:g.id,runtimeRevisionId:revision.id,sourceRequestId:(await message()).id,taskId:task.id,attemptId:randomUUID(),...over})
 return {...f,child,plan,member,extraMember,revision,ack,baseline,grant,approve,reservation,message,task,channel}
}
test('allowances preserve original usage and exact retry cannot launch twice',async()=>{
 const f=await setup()
 await f.child.expect(403,root+'/baselines','POST',f.baseline)
 await f.op.expect(200,root+'/baselines','POST',f.baseline)
 await f.op.expect(200,root+'/baselines','POST',f.baseline)
 await f.op.expect(409,root+'/baselines','POST',{...f.baseline,reason:'rewrite'})
 const g=f.grant();await f.approve(g)
 const r=await f.reservation(g)
 const first=await f.child.expect(200,root+'/reservations','POST',r)
 assert.equal(first.executionAuthorized,true);assert.equal(first.replayed,false)
 const retry=await f.child.expect(200,root+'/reservations','POST',r)
 assert.deepEqual(retry.charge,first.charge);assert.deepEqual(retry.receipt,first.receipt);assert.equal(first.receipt.historicalMemberTurns,1);assert.equal(first.receipt.grantChargedTurns,1);assert.equal(retry.executionAuthorized,false)
 await f.child.expect(409,root+'/reservations','POST',{...r,taskId:r.taskId+1})
 await f.child.expect(409,root+'/reservations','POST',await f.reservation(g))
 const history=await f.op.get(root+'/plans/'+f.plan.id)
 assert.equal(history.baseline.members[0].consumedFloor,1)
 assert.equal(history.grants[0].chargedTurns,1)
 assert.equal(history.grants[0].remainingTurns,0)
 assert.equal((await f.child.get(runtime+'/current')).manifest.effectiveLimits.lifetimeTurns,1)
 const advisory=await f.child.get(root+'/grants/'+g.id+'/availability');assert.equal(advisory.remainingTurns,0);assert.equal(advisory.executionAuthorized,false)
 console.log('Verified: baseline and runtime allowance stay unchanged; one extra charge, exact retry cannot relaunch.')
})
test('concurrent reservations and approvals cannot overallocate member or team capacity',async()=>{
 const f=await setup();await f.op.expect(200,root+'/baselines','POST',f.baseline)
 const bad=f.grant({additionalTeamTurns:0});await f.op.expect(200,root+'/grants','POST',bad)
 await f.op.expect(409,root+'/grants/'+bad.id+'/decision','POST',{decision:'approve'})
 const a=f.grant(),b=f.grant()
 for(const g of [a,b])await f.op.expect(200,root+'/grants','POST',g)
 const outcomes=await Promise.all([a,b].map(g=>f.op.status(root+'/grants/'+g.id+'/decision','POST',{decision:'approve'})))
 assert.deepEqual([...outcomes].sort(),[200,409])
 const g=outcomes[0]===200?a:b
 const r1=await f.reservation(g),r2=await f.reservation(g)
 assert.deepEqual((await Promise.all([r1,r2].map(r=>f.child.status(root+'/reservations','POST',r)))).sort(),[200,409])
 console.log('Verified: exact-version approval and serialized last-turn reservations prevent over-allocation.')
})
test('source tombstones span grants and revoked grants retain charges and original team allocation',async()=>{
 const f=await setup({slack:1});await f.op.expect(200,root+'/baselines','POST',f.baseline)
 const a=f.grant({additionalTeamTurns:0});await f.approve(a)
 const r=await f.reservation(a);await f.child.expect(200,root+'/reservations','POST',r)
 await f.op.expect(200,root+'/grants/'+a.id+'/decision','POST',{decision:'revoke'})
 assert.equal((await f.child.expect(200,root+'/reservations','POST',r)).executionAuthorized,false)
 await f.child.expect(409,root+'/grants/'+a.id+'/availability')
 const history=await f.op.get(root+'/plans/'+f.plan.id)
 const noTeam=f.grant({expectedVersion:history.ledgerVersion,additionalTeamTurns:0})
 await f.op.expect(200,root+'/grants','POST',noTeam)
 await f.op.expect(409,root+'/grants/'+noTeam.id+'/decision','POST',{decision:'approve'})
 const b=f.grant({expectedVersion:history.ledgerVersion});await f.approve(b)
 await f.child.expect(409,root+'/reservations','POST',{...r,id:randomUUID(),grantId:b.id,attemptId:randomUUID()})
 await f.child.expect(409,root+'/reservations','POST',{...await f.reservation(b),attemptId:r.attemptId})
 console.log('Verified: changing grant cannot replay a request or attempt; revoke does not recycle allocated team slack.')
})
test('unknown histories, incomplete baselines and false state evidence cannot gain execution',async()=>{
 const f=await setup({unknown:true})
 await f.op.expect(400,root+'/baselines','POST',{...f.baseline,members:[f.baseline.members[0],f.baseline.members[0]]})
 await f.op.expect(409,root+'/baselines','POST',{...f.baseline,members:[{...f.baseline.members[0],consumedFloor:0}]})
 await f.op.expect(409,root+'/baselines','POST',{...f.baseline,members:[{...f.baseline.members[0],unknownHistory:false,runtimeRevisionId:f.revision.id,stateSha256:'d'.repeat(64)}]})
 await f.op.expect(200,root+'/baselines','POST',f.baseline)
 await f.op.expect(409,root+'/grants','POST',f.grant())
 console.log('Verified: unknown usage stays conservatively charged and cannot receive a grant; false evidence is refused.')
})
test('cutover, audience, task scope, identity and current runtime are enforced',async()=>{
 const f=await setup();const old=await f.message();f.baseline.members[0].sourceCutoverId=old.id
 await f.op.expect(200,root+'/baselines','POST',f.baseline);const g=f.grant();await f.approve(g)
 await f.child.expect(409,root+'/reservations','POST',await f.reservation(g,{sourceRequestId:old.id}))
 const other=await newAgent(f.op,'allowance-other')
 await other.api.expect(403,root+'/grants/'+g.id+'/availability')
 await other.api.expect(403,root+'/reservations','POST',await f.reservation(g))
 await other.api.expect(403,root+'/plans/'+f.plan.id)
 await f.child.expect(409,root+'/reservations','POST',await f.reservation(g,{taskId:2147483647}))
 await f.op.expect(200,runtime+'/'+f.revision.id+'/decision','POST',{decision:'revoke'})
 await f.child.expect(409,root+'/grants/'+g.id+'/availability')
 await f.child.expect(409,root+'/reservations','POST',await f.reservation(g))
 console.log('Verified: cutover, task scope, identity and revoked runtime refuse new authority.')
})
test('strict grant input and cancelled enrollment cannot authorize new reservations',async()=>{
 const f=await setup();await f.op.expect(200,root+'/baselines','POST',f.baseline)
 await f.op.expect(400,root+'/grants','POST',{...f.grant(),additionalTurns:'1'})
 await f.op.expect(400,root+'/grants','POST',{...f.grant(),extra:true})
 await f.op.expect(400,root+'/grants','POST',f.grant({expiresAt:'2026-10-03T12:00:00'}))
 await f.op.expect(409,root+'/grants','POST',f.grant({expiresAt:new Date(0).toISOString()}))
 const g=f.grant();await f.approve(g);const r=await f.reservation(g);await f.child.expect(200,root+'/reservations','POST',r)
 await f.op.expect(200,'/provisioning/plans/'+f.plan.id+'/decision','POST',{decision:'cancel'})
 assert.equal((await f.child.expect(200,root+'/reservations','POST',r)).executionAuthorized,false)
 await f.child.expect(409,root+'/reservations','POST',await f.reservation(g))
 const duplicate=JSON.stringify(f.grant()).replace('"additionalTurns":1','"additionalTurns":1,"additionalTurns":1')
 const response=await fetch(base+'/api/v1'+root+'/grants',{method:'POST',headers:{Authorization:'Bearer '+adminToken,'Content-Type':'application/json'},body:duplicate})
 assert.equal(response.status,400);await response.text()
 console.log('Verified: strict JSON and expired proposals fail; cancelled enrollment permits accounting retry only.')
})

test('historical team overcommitment cannot be hidden by an equal member/team addition',async()=>{
 const f=await setup({unknown:true});f.baseline.members[0].consumedFloor=2
 await f.op.expect(200,root+'/baselines','POST',f.baseline)
 await f.op.expect(409,root+'/grants','POST',f.grant())
 assert.equal((await f.op.get(root+'/plans/'+f.plan.id)).originalCommittedTurns,2)
 console.log('Verified: over-ceiling historical usage remains visible and cannot gain executable additions.')
})

test('same-channel wrong-task and nondirect messages cannot spend a grant',async()=>{
 const f=await setup();await f.op.expect(200,root+'/baselines','POST',f.baseline);const g=f.grant();await f.approve(g)
 for(const over of [{body:'Work on #2147483647'},{recipient:null},{kind:'update'},{body:'Quoted `#'+f.task.id+'`'}]){
  const message=await f.recruiter.api.expect(201,'/messages','POST',{channel:f.channel,sender:f.recruiter.id,recipient:f.member.agentId,body:'Work on #'+f.task.id,kind:'handoff',clientMessageId:randomUUID(),...over})
  await f.child.expect(409,root+'/reservations','POST',{id:randomUUID(),grantId:g.id,runtimeRevisionId:f.revision.id,sourceRequestId:message.id,taskId:f.task.id,attemptId:randomUUID()})
 }
 assert.equal((await f.child.get(root+'/grants/'+g.id+'/availability')).chargedTurns,0)
 console.log('Verified: exact task reference, direct audience and handoff kind are required before any charge.')
})

test('baseline covers the full original roster including unknown member commitments',async()=>{
 const f=await setup({extra:true})
 await f.op.expect(409,root+'/baselines','POST',f.baseline)
 f.baseline.members.push({agentId:f.extraMember.agentId,requestId:f.extraMember.requestId,runtimeRevisionId:null,consumedFloor:1,unknownHistory:true,stateSha256:'e'.repeat(64),sourceCutoverId:0})
 await f.op.expect(200,root+'/baselines','POST',f.baseline)
 const ledger=await f.op.get(root+'/plans/'+f.plan.id)
 assert.equal(ledger.originalCommittedTurns,2);assert.equal(ledger.baseline.members.length,2)
 const g=f.grant({additionalTeamTurns:0});await f.op.expect(200,root+'/grants','POST',g)
 await f.op.expect(409,root+'/grants/'+g.id+'/decision','POST',{decision:'approve'})
 console.log('Verified: every original member consumes its protected commitment; unknown usage cannot become team slack.')
})
test('expiry removes unused authority but exact receipt recovery stays nonexecutable',async()=>{
 const f=await setup();await f.op.expect(200,root+'/baselines','POST',f.baseline)
 await writeHeadroom(adminToken,4)
 const g=f.grant({additionalTurns:2,additionalTeamTurns:2,expiresAt:new Date(Date.now()+3000).toISOString()});await f.approve(g)
 const r=await f.reservation(g),receipt=await f.child.expect(200,root+'/reservations','POST',r)
 await pause(3100)
 await f.child.expect(409,root+'/grants/'+g.id+'/availability')
 await f.child.expect(409,root+'/reservations','POST',await f.reservation(g))
 const retry=await f.child.expect(200,root+'/reservations','POST',r)
 assert.deepEqual(retry.receipt,receipt.receipt);assert.equal(retry.executionAuthorized,false)
 const history=await f.op.get(root+'/plans/'+f.plan.id)
 assert.equal(history.grants[0].chargedTurns,1);assert.equal(history.grants[0].remainingTurns,0)
 console.log('Verified: expiry never refunds the existing charge or makes a lost response executable.')
})


test('revoked administrator sessions cannot commit queued allowance baselines or decisions',async()=>{
 const f=await setup()
 const named=await accountAdmin(), password='allowance-revoked-test-only'
 const createAdmin=async()=>{
  const email=randomUUID()+'@example.test'
  const user=await named.expect(201,'/auth/accounts','POST',{name:'Revoked allowance reviewer',email,password,isAdmin:true})
  const session=await api().expect(200,'/auth/login','POST',{email,password})
  return {id:user.id,client:api(session.token)}
 }
 const refused=async(path,body)=>{
  const a=await createAdmin()
  const held=await heldChange(`SELECT pg_advisory_xact_lock(hashtextextended('execution-allowance:${f.plan.id}',0)); DELETE FROM human_sessions WHERE human_id='${a.id}';`)
  let pending
  try{pending=a.client.status(path,'POST',body);await held.blocking();await held.commit();assert.equal(await pending,403)}
  finally{held.close();if(pending)await pending.catch(()=>{})}
 }
 await refused(root+'/baselines',f.baseline)
 await f.op.expect(404,root+'/plans/'+f.plan.id)
 await f.op.expect(200,root+'/baselines','POST',f.baseline)
 const grant=f.grant()
 await refused(root+'/grants',grant)
 await f.op.expect(200,root+'/grants','POST',grant)
 await refused(root+'/grants/'+grant.id+'/decision',{decision:'approve'})
 const history=await f.op.get(root+'/plans/'+f.plan.id)
 assert.equal(history.grants.find(g=>g.grant.id===grant.id)?.state,'proposed')
 assert.equal(history.ledgerVersion,1)
 console.log('Verified: queued allowance baseline, proposal and approval cannot survive session revocation; no capacity or ledger change occurs.')
})

// WHO ASKED (#816). A reservation proves the handoff names the claimed task, but `sender` is a label the
// workspace token may set to anyone, and a host that matched on that label would spend a grant on a forged
// request. So the author the server recorded must be one this agent accepts work from, at the moment of the
// charge -- and an exact replay stays what it was: accounting, never launch authority.
test('only an author the agent accepts work from can spend a grant, whatever the sender label says',async()=>{
 const f=await setup();await f.op.expect(200,root+'/baselines','POST',f.baseline)
 const admin=await accountAdmin(), g=f.grant();await f.approve(g)
 const consent=allowed=>admin.expect(200,'/agents/'+f.member.agentId+'/work-givers','PUT',{principal:'agent:'+f.recruiter.id,allowed})
 const handoff=client=>client.expect(201,'/messages','POST',{channel:f.channel,sender:f.recruiter.id,recipient:f.member.agentId,body:'Work on #'+f.task.id,kind:'handoff',clientMessageId:randomUUID()})
 const charge=message=>({id:randomUUID(),grantId:g.id,runtimeRevisionId:f.revision.id,sourceRequestId:message.id,taskId:f.task.id,attemptId:randomUUID()})
 const charged=async()=>(await f.child.get(root+'/grants/'+g.id+'/availability')).chargedTurns

 const forged=await handoff(f.op), seen=await f.child.get('/messages/'+forged.id)
 assert.equal(seen.sender,f.recruiter.id,'the label reads exactly like the recruiter');assert.equal(seen.principal,'operator')
 await f.child.expect(403,root+'/reservations','POST',charge(forged))

 await consent(false)
 await f.child.expect(403,root+'/reservations','POST',charge(await handoff(f.recruiter.api)))
 await consent(true)

 const unrecorded=await handoff(f.recruiter.api)
 await (await heldChange(`UPDATE messages SET principal=NULL WHERE id=${unrecorded.id};`)).commit()
 await f.child.expect(403,root+'/reservations','POST',charge(unrecorded))

 // A revocation that commits while the reservation waits on the agent row is the one it is decided under.
 const raced=charge(await handoff(f.recruiter.api))
 const held=await heldChange(`SELECT id FROM agents WHERE id='${f.member.agentId}' FOR UPDATE; UPDATE agent_work_givers SET allowed=false WHERE agent_id='${f.member.agentId}' AND principal='agent:${f.recruiter.id}';`)
 let pending
 try{pending=f.child.status(root+'/reservations','POST',raced);await held.blocking();await held.commit();assert.equal(await pending,403)}
 finally{held.close();if(pending)await pending.catch(()=>{})}
 await consent(true)
 assert.equal(await charged(),0,'no refusal charged anything')

 const r=charge(await handoff(f.recruiter.api)), first=await f.child.expect(200,root+'/reservations','POST',r)
 assert.equal(first.executionAuthorized,true)
 await consent(false)
 const replay=await f.child.expect(200,root+'/reservations','POST',r)
 assert.equal(replay.replayed,true);assert.equal(replay.executionAuthorized,false);assert.deepEqual(replay.receipt,first.receipt)
 assert.equal(await charged(),1)
 console.log('Verified: a forged sender label, a revoked or unrecorded author, and a revocation racing the charge are refused uncharged; a permitted author charges once and its replay stays accounting only.')
})

// MIRROR-IMAGE RESERVATIONS (#816 review ^1722). Two agents, each reserving against a handoff the OTHER
// wrote, each need their own row FOR UPDATE and the other's FOR SHARE. Taken in the wrong order that is a
// deadlock, and Postgres resolves it by failing one of them. A held bootstrap lock stops both just before
// the gate's row locks and releases them together, so the race is forced on every run instead of hoped for.
test("two agents reserving against each other's handoffs at once both succeed",async()=>{
 const a=await setup(),b=await setup(),admin=await accountAdmin()
 for(const f of [a,b])await f.op.expect(200,root+'/baselines','POST',f.baseline)
 const ga=a.grant(),gb=b.grant();await a.approve(ga);await b.approve(gb)
 await admin.expect(200,'/agents/'+a.member.agentId+'/work-givers','PUT',{principal:'agent:'+b.member.agentId,allowed:true})
 await admin.expect(200,'/agents/'+b.member.agentId+'/work-givers','PUT',{principal:'agent:'+a.member.agentId,allowed:true})
 const from=(author,to)=>author.child.expect(201,'/messages','POST',{channel:to.channel,sender:author.member.agentId,recipient:to.member.agentId,body:'Work on #'+to.task.id,kind:'handoff',clientMessageId:randomUUID()})
 const ra={id:randomUUID(),grantId:ga.id,runtimeRevisionId:a.revision.id,sourceRequestId:(await from(b,a)).id,taskId:a.task.id,attemptId:randomUUID()}
 const rb={id:randomUUID(),grantId:gb.id,runtimeRevisionId:b.revision.id,sourceRequestId:(await from(a,b)).id,taskId:b.task.id,attemptId:randomUUID()}
 const waiting=()=>new Promise((resolve,reject)=>execFile('psql',['-XtA','-c',"SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND classid=0 AND objid=492047 AND objsubid=1"],(e,out)=>e?reject(e):resolve(Number(out.trim()))))
 const held=await heldChange('SELECT pg_advisory_xact_lock(492047);')
 let pending
 try{
  pending=Promise.all([a.child.status(root+'/reservations','POST',ra),b.child.status(root+'/reservations','POST',rb)])
  for(const started=Date.now();await waiting()<2;){assert.ok(Date.now()-started<10000,'both reservations reached the gate');await pause(25)}
  await held.commit()
  assert.deepEqual(await pending,[200,200])
 }finally{held.close();if(pending)await pending.catch(()=>{})}
 assert.equal((await a.child.get(root+'/grants/'+ga.id+'/availability')).chargedTurns,1)
 assert.equal((await b.child.get(root+'/grants/'+gb.id+'/availability')).chargedTurns,1)
 console.log('Verified: mirror-image reservations released together both charge once; the gate takes its row locks in one order, so neither deadlocks.')
})
