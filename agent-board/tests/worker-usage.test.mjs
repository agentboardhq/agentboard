import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {admin,api,newAgent,uid,waitForReady,accountAdmin,heldChange} from './helpers.mjs'
const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()
const snapshot=()=>({schemaVersion:1,status:'available',observedAt:new Date().toISOString(),windows:[{limitId:'codex',windowDurationMins:300,usedPercent:42.5,resetsAt:new Date(Date.now()+3600000).toISOString()}]})

test('task usage reads latest cumulative reports per worker without merging continuation totals or arbitrary metadata',async()=>{
 await waitForReady();const op=admin(),agent=await newAgent(op,'task-usage')
 const channel='task-usage-'+uid();await agent.api.expect(201,'/channels','POST',{name:channel})
 const task=await agent.api.expect(201,'/tasks','POST',{channel,title:'Usage report fixture',createdBy:agent.id,clientTaskId:randomUUID()})
 const route=`/tasks/${task.id}/worker-usage`
 assert.deepEqual((await agent.api.get(route)).items,[])
 for(let turn=1;turn<=2;turn++){
  const payload={channel,sender:agent.id,body:`Task #${task.id} usage fixture`,kind:'update',clientMessageId:randomUUID(),
   meta:{taskId:task.id,workerTaskUsage:{schemaVersion:1,attempt:randomUUID(),turns:turn,reportingTurns:turn,
    attemptTokens:{inputTokens:10,outputTokens:2},totalTokens:{inputTokens:10*turn,outputTokens:2*turn},
    allowance:{status:'unavailable',windows:[]},unrecognizedPrivateField:'must-not-return'}}}
  await agent.api.expect(201,'/messages','POST',payload)
  await agent.api.expect(200,'/messages','POST',payload)
 }
 const result=await agent.api.get(route)
 assert.equal(result.hasMore,false);assert.equal(result.items.length,1)
 assert.equal(result.items[0].sender,agent.id);assert.equal(result.items[0].usage.totalTokens.inputTokens,20)
 assert.equal(result.items[0].usage.turns,2);assert.equal(result.items[0].usage.allowance.status,'unavailable')
 assert.ok(!JSON.stringify(result).includes('must-not-return'))
 assert.equal((await agent.api.get(`/tasks/${task.id}`)).state,'open')
 await api().expect(401,route)
 console.log('Verified: task-scoped latest cumulative report survives idempotent retries, omits arbitrary metadata and never completes the task.')
})

test('worker usage is self-reported by full agents and visible only to current human administrators',async()=>{
 await waitForReady();const op=admin(),agent=await newAgent(op,'usage'),other=await newAgent(op,'usage-other')
 const route='/agents/'+agent.id+'/worker-usage',post='/agents/me/worker-usage',input=snapshot()
 const empty=await op.get(route);assert.equal(empty.snapshot,null);assert.equal(empty.receivedAt,null);assert.equal(empty.stale,true)
 await api().expect(401,route)
 await op.expect(403,post,'POST',input)
 await agent.api.expect(403,route);await other.api.expect(403,route)
 await other.api.expect(404,route,'POST',input)
 input.maskedEmail='lu***@gmail.com'
 const accepted=await agent.api.expect(200,post,'POST',input)
 assert.equal(accepted.accepted,true);assert.ok(accepted.receivedAt)
 const result=await op.get(route)
 assert.equal(result.snapshot.maskedEmail,'lu***@gmail.com');assert.equal(result.schemaVersion,1);assert.equal(result.agentId,agent.id);assert.equal(result.stale,false);assert.equal(result.staleAfterSeconds,300)
 assert.equal(result.snapshot.windows[0].usedPercent,42.5);assert.equal(result.source,'host-reported; not provider-verified')
 assert.equal((await op.get('/agents/'+other.id+'/worker-usage')).snapshot,null)
 await op.expect(204,'/agents/'+agent.id+'/delegation','PUT',{mayDelegate:true})
 const delegated=api((await agent.api.expect(201,'/subtokens','POST',{label:'usage-reader',expiresInMinutes:10})).token)
 await delegated.expect(403,post,'POST',input);await delegated.expect(403,route)
 const pm=await op.expect(201,'/pm/admin/humans','POST',{name:'Usage private identity'})
 await api(pm.token).expect(403,route);await api(pm.token).expect(403,post,'POST',input)
 const named=await accountAdmin();assert.equal((await named.get(route)).snapshot.status,'available')
 sql(`UPDATE agents SET approved_at=NULL WHERE id='${other.id}'`)
 await other.api.expect(403,post,'POST',input);await other.api.expect(403,route)
 console.log('Verified: usage writes are pinned to full agent credentials; delegated, PM-only, pending and operator writes fail, ordinary agent reads fail, and only human administration reads summaries.')
})

test('worker usage accepts only sanitized bounded fields and prevents delayed data appearing fresh',async()=>{
 const op=admin(),agent=await newAgent(op,'usage-bounds'),post='/agents/me/worker-usage',route='/agents/'+agent.id+'/worker-usage',input=snapshot()
 for(const over of [{email:'private@example.test'},{maskedEmail:'private@example.test'},{maskedEmail:'lu**@gmail.com'},{token:'secret'},{raw:{anything:true}},{agentId:'someone-else'},{schemaVersion:2},{status:'invalid'},{observedAt:'2026-01-01T12:00:00'},{observedAt:new Date(Date.now()+120000).toISOString()},{windows:Array(9).fill(input.windows[0])},{windows:[{...input.windows[0],usedPercent:101}]},{windows:[{...input.windows[0],usedPercent:'42'}]},{windows:[{...input.windows[0],limitId:'private@example.test'}]},{windows:[{...input.windows[0],raw:'secret'}]},{status:'signed-out'}])
  await agent.api.expect(400,post,'POST',{...input,...over})
 const stale={...input,observedAt:new Date(Date.now()-360000).toISOString(),windows:[{...input.windows[0],resetsAt:null}]}
 await agent.api.expect(200,post,'POST',stale)
 assert.equal((await op.get(route)).stale,true)
 await agent.api.expect(409,post,'POST',{...stale,observedAt:new Date(Date.now()-420000).toISOString()})
 const signedOut={schemaVersion:1,status:'signed-out',observedAt:new Date().toISOString(),windows:[]}
 await agent.api.expect(200,post,'POST',signedOut)
 const latest=await op.get(route);assert.equal(latest.snapshot.status,'signed-out');assert.deepEqual(latest.snapshot.windows,[]);assert.equal(latest.stale,false)
 assert.deepEqual(Object.keys(latest.snapshot).sort(),['observedAt','schemaVersion','status','windows'])
 assert.equal(sql(`SELECT count(*) FROM agent_worker_usage WHERE agent_id='${agent.id}'`),'1')
 sql(`UPDATE agent_worker_usage SET received_at=clock_timestamp()-interval '6 minutes' WHERE agent_id='${agent.id}'`)
 assert.equal((await op.get(route)).stale,true)
 console.log('Verified: credentials, raw payloads, unbounded windows and malformed values are rejected; one sanitized snapshot survives, older observations cannot replace it, and staleness uses observation and receipt age.')
})

test('worker usage refuses credentials revoked while waiting for its stored row',async()=>{
 const op=admin(),agent=await newAgent(op,'usage-race'),post='/agents/me/worker-usage',initial=snapshot()
 await agent.api.expect(200,post,'POST',initial)
 const held=await heldChange(`SELECT agent_id FROM agent_worker_usage WHERE agent_id='${agent.id}' FOR UPDATE;`);let pending
 try{
  pending=agent.api.status(post,'POST',{...snapshot(),status:'unsupported',windows:[]})
  await held.blocking();sql(`UPDATE agents SET disabled_at=now() WHERE id='${agent.id}'`);await held.commit()
  assert.equal(await pending,403)
 }finally{held.close();if(pending)await pending.catch(()=>{})}
 assert.equal((await op.get('/agents/'+agent.id+'/worker-usage')).snapshot.status,'available')
 console.log('Verified: agent revocation during storage wait rolls back the usage report rather than attributing new data to a retired credential.')
})
