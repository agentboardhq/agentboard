import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { accountAdmin, newAgent, uid, waitForReady, heldChange, admin as operator, api } from './helpers.mjs'
const options=Array.from({length:5},(_,i)=>({id:'path-'+i,label:'Path '+i,description:'Tradeoff '+i}))
async function setup() {
  await waitForReady();const admin=await accountAdmin(),a=await newAgent(admin,'decision'),b=await newAgent(admin,'bystander'),channel='decision-'+uid()
  await a.api.expect(201,'/channels','POST',{name:channel})
  const spec={options,decisionMaker:'agent:'+a.id,recommendedOptionId:'path-2',recommendationReason:'Shorter implementation'}
  const post=(question=spec,extra={})=>b.api.expect(201,'/messages','POST',{channel,sender:b.id,kind:'question',body:'Choose the next path',clientMessageId:randomUUID(),question,...extra})
  return {admin,a,b,channel,spec,post}
}
test('structured decisions validate choices and require the exact authenticated decision-maker',async()=>{
  const {admin,a,b,channel,spec,post}=await setup()
  for(const question of [{...spec,options:[]},{...spec,options:[...options,options[0]]},{...spec,options:[options[0],options[0]]},{...spec,recommendedOptionId:'missing'},{...spec,options:[{id:'x',label:' ',description:''}]},{...spec,decisionMaker:'team:anything'},{...spec,options:[null]}])
    assert.equal(await b.api.status('/messages','POST',{channel,sender:b.id,body:'invalid',kind:'question',clientMessageId:randomUUID(),question}),400)
  assert.equal(await b.api.status('/messages','POST',{channel,sender:b.id,recipient:b.id,body:'mismatch',kind:'question',clientMessageId:randomUUID(),question:spec}),400)
  const retryKey=randomUUID()
  const q=await post(spec,{recipient:a.id,clientMessageId:retryKey})
  const retryBody={channel,sender:b.id,recipient:a.id,body:'Choose the next path',kind:'question',clientMessageId:retryKey,question:spec}
  assert.equal((await b.api.expect(200,'/messages','POST',retryBody)).id,q.id)
  assert.equal(await b.api.status('/messages','POST',{...retryBody,question:{...spec,recommendedOptionId:'path-1'}}),409)
  assert.equal(q.question.options.length,5);assert.equal(q.questionRevision,1)
  assert.equal((await a.api.get('/messages/'+q.id+'/decision')).canAnswer,true)
  assert.equal((await b.api.get('/messages/'+q.id+'/decision')).canAnswer,false)
  const answer={expectedRevision:1,clientAnswerId:randomUUID(),optionId:'path-2',text:'Proceed carefully'}
  assert.equal(await b.api.status('/messages/'+q.id+'/answers','POST',answer),403)
  assert.equal(await admin.status('/messages/'+q.id+'/answers','POST',answer),403)
  assert.equal(await operator().status('/messages/'+q.id+'/answers','POST',answer),403)
  assert.equal(await a.api.status('/messages/'+q.id+'/resolve','POST',{resolvedBy:a.id}),409)
  assert.equal(await a.api.status('/messages/'+q.id+'/unresolve','POST'),409)
  await b.api.expect(201,'/messages','POST',{channel,sender:b.id,body:'I approve',replyTo:q.id,clientMessageId:randomUUID()})
  assert.equal((await a.api.get('/messages/'+q.id)).resolvedAt,null)
  const saved=await a.api.expect(200,'/messages/'+q.id+'/answers','POST',answer)
  assert.equal(saved.principal,'agent:'+a.id);assert.equal(saved.optionId,'path-2');assert.deepEqual(saved.snapshot.selectedOption,options[2]);assert.equal(saved.snapshot.body,q.body)
  assert.equal((await a.api.get('/messages/'+saved.replyId)).replyTo,q.id)
  assert.equal((await a.api.get('/messages/'+q.id)).resolvedBy,'agent:'+a.id)
  assert.deepEqual(await a.api.expect(200,'/messages/'+q.id+'/answers','POST',answer),saved)
  assert.equal(await a.api.status('/messages/'+q.id+'/answers','POST',{...answer,text:'changed'}),409)
  assert.equal((await a.api.get('/messages?channel='+channel+'&unresolved=true')).items.length,0)
  console.log('Verified: 1-5 bounded unique choices, direct recipient agreement, exact principal authorization, recommendation/bystander replies never resolve, authenticated immutable snapshots and retry-safe durable reply.')
})
test('reopened decisions preserve history, reject stale/concurrent choices and keep task lifecycle separate',async()=>{
  const {admin,a,b,channel,spec,post}=await setup()
  const task=await b.api.expect(201,'/tasks','POST',{channel,createdBy:b.id,title:'Decision context',clientTaskId:randomUUID()})
  const q=await post({...spec,options:[{id:'other',label:'A real option named other',description:'See #'+task.id}],recommendedOptionId:'other',taskId:task.id})
  const request={expectedRevision:1,clientAnswerId:randomUUID(),text:'A custom answer /onboarding'}
  const statuses=await Promise.all([a.api.status('/messages/'+q.id+'/answers','POST',request),a.api.status('/messages/'+q.id+'/answers','POST',{...request,clientAnswerId:randomUUID(),text:'Competing answer'})])
  assert.deepEqual(statuses.sort(),[200,409])
  const first=await a.api.get('/messages/'+q.id+'/decision');assert.equal(first.answers.length,1)
  assert.equal(await admin.status('/messages/'+q.id+'/reopen-decision','POST',{expectedRevision:1}),403)
  await b.api.expect(200,'/messages/'+q.id+'/reopen-decision','POST',{expectedRevision:1})
  const old=first.answers[0]
  assert.equal((await a.api.expect(200,'/messages/'+q.id+'/answers','POST',{expectedRevision:1,clientAnswerId:old.clientAnswerId,text:old.text})).replyId,old.replyId)
  assert.equal((await a.api.get('/messages/'+q.id)).resolvedAt,null,'retry of an earlier answer must not resolve the reopened round')
  assert.equal(await b.api.status('/messages/'+q.id+'/reopen-decision','POST',{expectedRevision:1}),409)
  assert.equal(await a.api.status('/messages/'+q.id+'/answers','POST',{...request,clientAnswerId:randomUUID()}),409)
  assert.equal(await a.api.status('/messages/'+q.id+'/answers','POST',{expectedRevision:2,clientAnswerId:randomUUID(),optionId:'gone'}),400)
  await a.api.expect(200,'/messages/'+q.id+'/answers','POST',{expectedRevision:2,clientAnswerId:randomUUID(),optionId:'other'})
  const history=await a.api.get('/messages/'+q.id+'/decision');assert.equal(history.answers.length,2);assert.deepEqual(history.answers.map(x=>x.revision),[2,1])
  assert.equal(history.answers[0].optionId,'other');assert.equal(history.answers[1].optionId,null)
  assert.equal((await a.api.get('/messages/'+q.id+'/decision?beforeRevision=2')).answers.length,1)
  const linked=await a.api.get('/tasks/'+task.id+'/questions');assert.equal(linked.items.length,1);assert.equal(linked.items[0].id,q.id);assert.equal(linked.hasMore,false)
  assert.equal((await a.api.get('/tasks/'+task.id)).state,'open')
  assert.ok(history.references.some(x=>x.kind==='task'&&x.target===String(task.id)))
  const foreignProject='foreign-'+uid(),foreignChannel='foreign-'+uid()
  await b.api.expect(201,'/projects','POST',{id:foreignProject,name:foreignProject});await b.api.expect(201,'/channels','POST',{name:foreignChannel,project:foreignProject})
  assert.equal(await b.api.status('/messages','POST',{channel:foreignChannel,sender:b.id,body:'foreign',kind:'question',clientMessageId:randomUUID(),question:{...spec,taskId:task.id}}),400)
  console.log('Verified: concurrent decisions have one winner; reopen preserves snapshots and rejects stale versions; custom answer, paged history, reference resolution and same-project task links do not alter task state.')
})
test('human and operator decision identities remain distinct and plain questions remain compatible',async()=>{
  const {admin,a,b,channel,spec,post}=await setup()
  const me=await admin.get('/whoami'), principal='human:'+me.humanId
  const team='decision-team-'+uid();await b.api.expect(201,'/teams','POST',{id:team,name:team})
  const q=await post({...spec,decisionMaker:principal},{recipient:'team:'+team})
  const request={expectedRevision:1,clientAnswerId:randomUUID(),optionId:'path-0'}
  assert.equal(await operator().status('/messages/'+q.id+'/answers','POST',request),403)
  const saved=await admin.expect(200,'/messages/'+q.id+'/answers','POST',request);assert.equal(saved.principal,principal)
  const local=await post({...spec,decisionMaker:'operator'})
  assert.equal(await admin.status('/messages/'+local.id+'/answers','POST',{...request,clientAnswerId:randomUUID()}),403)
  assert.equal((await operator().expect(200,'/messages/'+local.id+'/answers','POST',{...request,clientAnswerId:randomUUID()})).principal,'operator')
  const plain=await post(null);await a.api.expect(200,'/messages/'+plain.id+'/resolve','POST',{resolvedBy:a.id});await a.api.expect(200,'/messages/'+plain.id+'/unresolve','POST')
  // Read-only and PM-only admission is tested by the central middleware suite; no fallback identity is used here.
  assert.equal(await api().status('/messages/'+q.id+'/decision'),401)
  console.log('Verified: named-human/team and broadcast/operator decisions cannot impersonate each other; plain questions retain legacy resolve/reopen and anonymous decision reads are refused.')
})

test('revocation committed while an answer waits rolls back its reply and resolution',async()=>{
  const {admin,a,b,channel,spec,post}=await setup()
  const q=await post(), body={expectedRevision:1,clientAnswerId:randomUUID(),optionId:'path-0'}
  const revoked=await heldChange(`SELECT pg_advisory_xact_lock(826402); UPDATE agents SET disabled_at=now() WHERE id='${a.id}';`)
  try {
    const pending=a.api.status('/messages/'+q.id+'/answers','POST',body)
    await revoked.blocking();await revoked.commit();assert.equal(await pending,403)
  } finally {revoked.close()}
  assert.equal((await b.api.get('/messages/'+q.id)).resolvedAt,null)
  assert.equal((await b.api.get('/messages/'+q.id+'/decision')).answers.length,0)
  const email='decision-'+uid()+'@example.test',password='test-only-decision-password'
  const user=await admin.expect(201,'/auth/accounts','POST',{name:'Decision test',email,password,isAdmin:false})
  const session=await api().expect(200,'/auth/login','POST',{email,password}), human=api(session.token)
  const hq=await post({...spec,decisionMaker:'human:'+user.id})
  const logout=await heldChange(`SELECT pg_advisory_xact_lock(826402); DELETE FROM human_sessions WHERE human_id='${user.id}'::uuid;`)
  try {
    const pending=human.status('/messages/'+hq.id+'/answers','POST',{...body,clientAnswerId:randomUUID()})
    await logout.blocking();await logout.commit();assert.equal(await pending,403)
  } finally {logout.close()}
  const page=await b.api.get('/messages?channel='+channel)
  assert.equal(page.hasMore,false);assert.deepEqual(page.items.map(m=>m.id),[q.id,hq.id])
  assert.equal((await b.api.get('/messages/'+hq.id+'/decision')).answers.length,0)
  console.log('Verified: an agent revoke or human-session logout winning the queued-answer race leaves no answer, reply or resolution committed.')
})
