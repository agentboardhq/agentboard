import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {admin, accountAdmin, api, newAgent, base, adminToken, uid, waitForReady} from './helpers.mjs'

test('direct sessions fence hosts, persist streaming history, and enforce both sender gates', async () => {
 await waitForReady()
 const op=admin(),owner=await accountAdmin(),worker=await newAgent(op,'direct-assistant'),other=await newAgent(op,'direct-other')
 const root='/assistant-sessions',path=root+'/'+worker.id,instanceId=randomUUID()
 const profile={workspace:'C:/test/isolated-workspace',model:'fixture',connected:true,allowedPrincipals:['operator']}
 const exchange=(extra={})=>worker.api.expect(200,root+'/host/exchange','POST',{instanceId,profile,...extra})
 await api().expect(401,root)
 await exchange()
 await worker.api.expect(409,root+'/host/exchange','POST',{instanceId:randomUUID(),profile})
 await op.expect(403,root+'/host/exchange','POST',{instanceId,profile})
 const prompt={requestId:randomUUID(),text:'Inspect the fixture workspace'}
 await op.expect(403,path+'/turns','POST',prompt)
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:true})
 await op.expect(200,path+'/turns','POST',prompt)
 assert.equal((await op.expect(200,path+'/turns','POST',prompt)).duplicate,true)
 await op.expect(409,path+'/turns','POST',{...prompt,text:'different'})
 await op.expect(409,path+'/turns','POST',{requestId:randomUUID(),text:'competing'})
 await other.api.expect(403,path+'/turns','POST',{requestId:randomUUID(),text:'unauthorized'})
 const claim=await exchange();assert.equal(claim.work.id,prompt.requestId);assert.equal(claim.work.newlyClaimed,true)
 assert.equal((await exchange()).work.newlyClaimed,false)
 await other.api.expect(409,root+'/host/exchange','POST',{instanceId:randomUUID(),profile,turnId:prompt.requestId,state:{status:'completed',items:[]}})
 const state={status:'running',items:[{id:'reply',kind:'text',text:'Streaming part one 🌿'}]}
 await exchange({turnId:prompt.requestId,state})
 assert.equal((await op.get(path)).turns[0].state.items[0].text,'Streaming part one 🌿')
 const stream=await fetch(base+'/api/v1'+path+'/stream',{headers:{Authorization:'Bearer '+adminToken},signal:AbortSignal.timeout(5000)})
 const reader=stream.body.getReader();const frame=new TextDecoder().decode((await reader.read()).value);await reader.cancel()
 assert.match(frame,/Streaming part one/);assert.match(stream.headers.get('content-type'),/ndjson/)
 const waiting={status:'waiting',items:[...state.items,{id:'approval',kind:'approval',text:'Run tests?',promptId:'rpc-7'}]}
 await exchange({turnId:prompt.requestId,state:waiting})
 await op.expect(409,path+'/controls','POST',{requestId:randomUUID(),turnId:prompt.requestId,action:'approve',promptId:'wrong'})
 await op.expect(200,path+'/controls','POST',{requestId:randomUUID(),turnId:prompt.requestId,action:'approve',promptId:'rpc-7'})
 assert.equal((await exchange()).controls.length,1)
 const final={status:'completed',items:[{id:'reply',kind:'text',text:'Finished fixture'}]}
 await exchange({turnId:prompt.requestId,state:final})
 await exchange({turnId:prompt.requestId,state:final})
 await worker.api.expect(409,root+'/host/exchange','POST',{instanceId,profile,turnId:prompt.requestId,state})
 assert.equal((await op.get(path)).turns[0].state.status,'completed')
 await op.expect(409,path+'/controls','POST',{requestId:randomUUID(),turnId:prompt.requestId,action:'stop'})
 const cancelled={requestId:randomUUID(),text:'Cancel before dispatch'}
 await op.expect(200,path+'/turns','POST',cancelled)
 await op.expect(200,path+'/controls','POST',{requestId:randomUUID(),turnId:cancelled.requestId,action:'stop'})
 assert.equal((await exchange()).work,null)
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:false})
 await op.expect(403,path+'/turns','POST',{requestId:randomUUID(),text:'revoked'})
 console.log('Verified: host fencing, exact-once prompt retry, Unicode streaming/reconnect, correlated approvals, terminal immutability, pre-dispatch stop and sender revocation.')
})

test('remembered command approvals require exact live offered rules and retain sender gates', async () => {
 await waitForReady()
 const op=admin(),owner=await accountAdmin(),worker=await newAgent(op,'rule-assistant'),other=await newAgent(op,'rule-other')
 const root='/assistant-sessions',path=root+'/'+worker.id,instanceId=randomUUID()
 const profile={workspace:'fixture',model:'fixture',connected:true,allowedPrincipals:['operator']}
 const exchange=(extra={})=>worker.api.expect(200,root+'/host/exchange','POST',{instanceId,profile,...extra})
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:true})
 await exchange()
 const turnId=randomUUID();await op.expect(200,path+'/turns','POST',{requestId:turnId,text:'Rule fixture'});await exchange()
 const rule=['git','status'],approval={id:'approval',kind:'approval',text:'Run git status?',promptId:'rpc-rule'}
 const state={status:'waiting',items:[approval]}
 await exchange({turnId,state})
 const control={requestId:randomUUID(),turnId,action:'approveRule',promptId:'rpc-rule',execpolicyAmendment:rule}
 await op.expect(409,path+'/controls','POST',control)
 for(const invalid of [null,[],[''],[' '],['x'.repeat(1025)],Array(33).fill('x'),Array(9).fill('x'.repeat(1024))])
  await op.expect(400,path+'/controls','POST',{...control,requestId:randomUUID(),execpolicyAmendment:invalid})
 await op.expect(400,path+'/controls','POST',{...control,action:'approve'})
 const offered={...approval,execpolicyAmendment:rule};state.items=[offered]
 await exchange({turnId,state})
 assert.deepEqual((await op.get(path)).turns[0].state.items[0].execpolicyAmendment,rule)
 await other.api.expect(403,path+'/controls','POST',control)
 await op.expect(409,path+'/controls','POST',{...control,execpolicyAmendment:['git']})
 await op.expect(200,path+'/controls','POST',control)
 assert.equal((await op.expect(200,path+'/controls','POST',control)).duplicate,true)
 await op.expect(409,path+'/controls','POST',{...control,execpolicyAmendment:['git','diff']})
 const delivered=(await exchange()).controls;assert.equal(delivered.length,1);assert.deepEqual(delivered[0].command.execpolicyAmendment,rule)
 state.items=[{...offered,execpolicyAmendment:['git','diff']}];await exchange({turnId,state})
 await op.expect(409,path+'/controls','POST',{...control,requestId:randomUUID()})
 for(const item of [{...offered,kind:'text'},{...offered,execpolicyAmendment:[]},{...offered,execpolicyAmendment:[' ']}])
  await worker.api.expect(400,root+'/host/exchange','POST',{instanceId,profile,turnId,state:{status:'waiting',items:[item]}})
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:false})
 await op.expect(403,path+'/controls','POST',{...control,requestId:randomUUID(),execpolicyAmendment:['git','diff']})
 await exchange({turnId,state:{status:'completed',items:[]}})
 console.log('Verified: persistent-rule controls require bounded exact current proposals, reject stale/broadened/unauthorized input, preserve idempotency and sender revocation, and transmit the reviewed rule unchanged.')
})

test('authorized assignments dispatch serially into chat exactly once despite edits and heartbeats', async () => {
 await waitForReady()
 const op=admin(),owner=await accountAdmin(),worker=await newAgent(op,'auto-assistant')
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:true})
 const channel='auto-'+uid(); await op.expect(201,'/channels','POST',{name:channel})
 const root='/assistant-sessions',path=root+'/'+worker.id,instanceId=randomUUID()
 const profile={workspace:'fixture',model:'fixture',connected:true,allowedPrincipals:['operator'],autoStartTasks:false}
 const exchange=(extra={})=>worker.api.expect(200,root+'/host/exchange','POST',{instanceId,profile,...extra})
 await exchange()
 const create=()=>op.expect(201,'/tasks','POST',{channel,title:'Assigned '+uid(),body:'Inspect fixture',createdBy:'operator',clientTaskId:randomUUID(),assignee:worker.id,leaseSeconds:1800})
 const first=await create(),second=await create()
 assert.equal((await exchange()).work,null,'automatic dispatch is opt-in')
 profile.autoStartTasks=true; profile.allowedPrincipals=[]
 assert.equal((await exchange()).work,null,'host must also trust the assigner')
 profile.allowedPrincipals=['operator']
 const run=await exchange(); assert.equal(run.work.taskId,first.id); assert.equal(run.work.newlyClaimed,true)
 assert.equal((await exchange()).work.id,run.work.id)
 await worker.api.expect(200,`/tasks/${first.id}/heartbeat`,'POST',{agent:worker.id,leaseSeconds:1800})
 assert.equal((await exchange()).work.id,run.work.id,'heartbeat cannot create another assignment')
 const history=await op.get(path); assert.equal(history.turns.length,1); assert.equal(history.turns[0].taskId,first.id)
 const next=await exchange({turnId:run.work.id,state:{status:'completed',items:[{id:'reply',kind:'text',text:'First outcome'}]}})
 assert.equal(next.work.taskId,second.id,'next assignment waits for the active chat')
 assert.equal((await op.get(`/tasks/${first.id}`)).state,'claimed','chat completion never completes a task')
 await exchange({turnId:next.work.id,state:{status:'completed',items:[]}})
 assert.equal((await exchange()).work,null,'completed receipts never replay still-held assignments')
 assert.equal((await op.get(path)).turns.length,2)
 console.log('Verified: explicit opt-in, exact host allowlist, assignment-to-chat progress, serial dispatch and persistent per-assignment deduplication.')
})

test('assignment revocation stops a chat and reassignment creates a new dispatch receipt', async () => {
 const op=admin(),owner=await accountAdmin(),worker=await newAgent(op,'auto-revoke')
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:true})
 const channel='auto-revoke-'+uid(); await op.expect(201,'/channels','POST',{name:channel})
 const root='/assistant-sessions',instanceId=randomUUID()
 const profile={workspace:'fixture',model:'fixture',connected:true,allowedPrincipals:['operator'],autoStartTasks:true}
 const exchange=(extra={})=>worker.api.expect(200,root+'/host/exchange','POST',{instanceId,profile,...extra})
 await exchange()
 let task=await op.expect(201,'/tasks','POST',{channel,title:'Revocation fixture',body:'',createdBy:'operator',clientTaskId:randomUUID(),assignee:worker.id,leaseSeconds:1800})
 const first=(await exchange()).work
 task=await op.expect(200,`/tasks/${task.id}/assign`,'POST',{agent:'operator',expectedVersion:task.version,assignee:null})
 assert.equal((await exchange()).work,null)
 assert.equal((await op.get(root+'/'+worker.id)).turns[0].state.status,'interrupted')
 task=await op.expect(200,`/tasks/${task.id}/assign`,'POST',{agent:'operator',expectedVersion:task.version,assignee:worker.id,leaseSeconds:1800})
 const second=(await exchange()).work; assert.notEqual(second.id,first.id)
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:false})
 assert.equal((await exchange()).work,null,'live work-giver revocation stops execution')
 assert.equal((await op.get(root+'/'+worker.id)).turns[1].state.status,'interrupted')
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:true})
 assert.equal((await exchange()).work,null,'restoring permission does not replay interrupted work')
 console.log('Verified: task withdrawal and consent revocation interrupt chat, new assignments receive fresh receipts, and permission restoration cannot replay work.')
})


test('history pages are bounded, chronological and stable across tied timestamps and new turns', async () => {
 await waitForReady()
 const op=admin(),worker=await newAgent(op,'history'),other=await newAgent(op,'history-other')
 const root='/assistant-sessions',path=root+'/'+worker.id
 const profile={workspace:'history-fixture',model:'fixture',connected:true,allowedPrincipals:[]}
 for(const agent of [worker,other]) await agent.api.expect(200,root+'/host/exchange','POST',{instanceId:randomUUID(),profile})
 assert.deepEqual(await op.get(path+'/history'),{agentId:worker.id,items:[],hasMore:false,nextBeforeTurnId:null})
 // These rows belong only to this disposable worker. Equal creation timestamps force the UUID
 // tie-breaker across page boundaries rather than relying on the database's incidental row order.
 const ids=Array.from({length:73},()=>randomUUID()).sort()
 const foreign=randomUUID()
 const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()
 const values=ids.map(id=>`('${id}','${worker.id}','operator','History fixture','{"status":"completed","items":[]}', '2026-01-01T00:00:00Z')`)
 values.push(`('${foreign}','${other.id}','operator','Other history','{"status":"completed","items":[]}', '2026-01-01T00:00:00Z')`)
 sql('INSERT INTO assistant_turns(id,agent_id,principal,prompt,state,created_at) VALUES '+values.join(','))
 const newest=await op.get(path+'/history')
 assert.equal(newest.items.length,50);assert.equal(newest.hasMore,true)
 assert.deepEqual(newest.items.map(t=>t.id),ids.slice(-50))
 assert.equal(newest.nextBeforeTurnId,ids[23])
 assert.deepEqual((await op.get(path)).turns,newest.items,'snapshot and history use the same stable order and turn shape')
 const first=await other.api.get(path+'/history?limit=17')
 assert.deepEqual(first.items.map(t=>t.id),ids.slice(-17),'full participants can read without send permission')
 const inserted=randomUUID()
 sql(`INSERT INTO assistant_turns(id,agent_id,principal,prompt,state,created_at) VALUES ('${inserted}','${worker.id}','operator','New live turn','{"status":"running","items":[]}',clock_timestamp())`)
 let page=first,all=[...first.items],requests=1
 while(page.hasMore){
  assert.equal(page.nextBeforeTurnId,page.items[0].id)
  page=await op.get(path+'/history?limit=17&beforeTurnId='+page.nextBeforeTurnId)
  assert.ok(page.items.length<=17)
  all=[...page.items,...all]
  assert.ok(++requests<=5,'paging must terminate at this fixture boundary')
 }
 assert.equal(page.nextBeforeTurnId,null)
 assert.equal(requests,5)
 assert.deepEqual(all.map(t=>t.id),ids,'interleaved new turns cause no gaps, duplicates or shifts in older history')
 assert.equal(new Set(all.map(t=>t.id)).size,73)
 const one=await op.get(path+'/history?limit=1')
 assert.deepEqual(one.items.map(t=>t.id),[inserted]);assert.equal(one.nextBeforeTurnId,inserted)
 assert.deepEqual((await op.get(path+'/history?limit=1&beforeTurnId='+inserted)).items.map(t=>t.id),ids.slice(-1))
 const empty=await op.get(path+'/history?beforeTurnId='+ids[0])
 assert.deepEqual(empty,{agentId:worker.id,items:[],hasMore:false,nextBeforeTurnId:null})
 for(const query of ['limit=0','limit=51','limit=-1','limit=no','limit=1.5','limit=','beforeTurnId=no','beforeTurnId=']) await op.expect(400,path+'/history?'+query)
 await op.expect(404,path+'/history?beforeTurnId='+randomUUID())
 await op.expect(404,path+'/history?beforeTurnId='+foreign)
 await op.expect(404,root+'/missing-'+uid()+'/history')
 console.log('Verified: 73 tied-timestamp turns page chronologically without gaps or duplicates; new inserts, bounds, empty pages and scoped cursors preserve the history contract.')
})

test('history preserves participant authorization and immediately rejects revoked credentials', async()=>{
 const op=admin(),owner=await accountAdmin(),worker=await newAgent(op,'history-auth'),reader=await newAgent(op,'history-reader')
 const root='/assistant-sessions',path=root+'/'+worker.id+'/history'
 await worker.api.expect(200,root+'/host/exchange','POST',{instanceId:randomUUID(),profile:{workspace:'fixture',model:'fixture',connected:true,allowedPrincipals:[]}})
 await api().expect(401,path)
 await reader.api.expect(200,path)
 await owner.expect(200,path)
 await op.expect(204,`/agents/${reader.id}/delegation`,'PUT',{mayDelegate:true})
 const sub=await reader.api.expect(201,'/subtokens','POST',{label:'history denied',expiresInMinutes:10})
 await api(sub.token).expect(403,path)
 const pm=await op.expect(201,'/pm/admin/humans','POST',{name:'History private identity'})
 await api(pm.token).expect(403,path)
 await op.expect(204,'/agents/'+reader.id,'DELETE')
 await reader.api.expect(401,path)
 console.log('Verified: authenticated full participants retain history reads; anonymous, delegated, PM-only and revoked credentials cannot gain access.')
})
