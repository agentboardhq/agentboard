import test from 'node:test'
import assert from 'node:assert/strict'
import {admin,api,base,newAgent,waitForReady,heldChange} from './helpers.mjs'
import {execFileSync} from 'node:child_process'
const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()
const snapshot=()=>({schemaVersion:1,status:'listening',observedAt:new Date().toISOString(),harness:'codex',mode:'review',taskId:null})
test('status SignalR hints contain no queue data and reconnect reads the latest snapshot',async()=>{
 await waitForReady();const op=admin(),a=await newAgent(op,'life-hint')
 const {ticket}=await op.expect(200,'/hub-ticket','POST')
 const socket=new WebSocket(base.replace('http:','ws:')+'/hubs/board?access_token='+encodeURIComponent(ticket)),frames=[]
 try{
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Status handshake timeout')),5000)
   socket.addEventListener('open',()=>socket.send(JSON.stringify({protocol:'json',version:1})+'\x1e'))
   socket.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('Status socket failed'))})
   socket.addEventListener('message',event=>{
    for(const part of String(event.data).split('\x1e').filter(Boolean)){
     const frame=JSON.parse(part);frames.push(frame)
     if(Object.keys(frame).length===0){clearTimeout(timer);resolve()}
    }
   })
  })
  const initial={...snapshot(),taskQueue:{items:[{taskId:123,state:'waiting'}],total:1,truncated:false}}
  await a.api.expect(200,'/agents/me/worker-status','POST',initial)
  for(let i=0;i<100&&!frames.some(f=>f.target==='workerStatusChanged');i++)await new Promise(resolve=>setTimeout(resolve,20))
  const hint=frames.find(f=>f.target==='workerStatusChanged');assert.ok(hint);assert.deepEqual(hint.arguments,[{}])
  assert.ok(!JSON.stringify(hint).includes(a.id));assert.ok(!JSON.stringify(hint).includes('waiting'))
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Status disconnect timeout')),5000)
   socket.addEventListener('close',()=>{clearTimeout(timer);resolve()},{once:true});socket.close()
  })
  const latest={...snapshot(),taskQueue:{items:[{taskId:123,state:'review'}],total:1,truncated:false}}
  await a.api.expect(200,'/agents/me/worker-status','POST',latest)
  const recovered=await op.get('/agents/'+a.id+'/worker-status')
  assert.deepEqual(recovered.snapshot.taskQueue,latest.taskQueue);assert.equal(recovered.stale,false)
  await a.api.expect(403,'/agents/'+a.id+'/worker-status')
  console.log('Verified: status notifications are payload-free and authenticated reads recover missed queue transitions.')
 }finally{socket.close()}
})
test('task queue preserves mixed states and refuses unbounded or private journal data',async()=>{
 await waitForReady();const op=admin(),a=await newAgent(op,'life-queue'),post='/agents/me/worker-status'
 const taskQueue={items:[{taskId:1,state:'waiting',turnsUsed:2,turnAllowance:10},{taskId:2,state:'review'},{taskId:3,state:'ready',turnsUsed:0}],total:3,truncated:false}
 await a.api.expect(200,post,'POST',{...snapshot(),taskQueue})
 const r=await op.get('/agents/'+a.id+'/worker-status');assert.equal(r.snapshot.status,'listening');assert.deepEqual(r.snapshot.taskQueue,taskQueue)
 for(const invalid of [{...taskQueue,total:2},{...taskQueue,truncated:true},{...taskQueue,items:[null]},
  {items:[{taskId:1,state:'waiting',question:'private'}],total:1,truncated:false},
  {items:[{taskId:1,state:'invented'}],total:1,truncated:false},
  {items:[{taskId:1,state:'ready'},{taskId:1,state:'review'}],total:2,truncated:false},
  {items:Array.from({length:51},(_,i)=>({taskId:i+1,state:'ready'})),total:51,truncated:false}])
   await a.api.expect(400,post,'POST',{...snapshot(),taskQueue:invalid})
 console.log('Verified: task queue is bounded, strictly validated and independent of listener lifecycle.')
})
test('worker lifecycle accepts own reports without recruitment plan and protects administrative reads',async()=>{
 await waitForReady();const op=admin(),a=await newAgent(op,'life'),b=await newAgent(op,'life-other'),post='/agents/me/worker-status',path='/agents/'+a.id+'/worker-status'
 assert.equal((await op.get(path)).snapshot,null)
 await api().expect(401,path);await a.api.expect(403,path);await op.expect(403,post,'POST',snapshot())
 await a.api.expect(200,post,'POST',snapshot());const r=await op.get(path);assert.equal(r.snapshot.status,'listening');assert.equal(r.stale,false)
 assert.equal((await op.get('/agents/'+b.id+'/worker-status')).snapshot,null)
 await op.expect(204,'/agents/'+a.id+'/delegation','PUT',{mayDelegate:true})
 const d=api((await a.api.expect(201,'/subtokens','POST',{label:'lifecycle-reader',expiresInMinutes:10})).token)
 await d.expect(403,post,'POST',snapshot())
 console.log('Verified: approved ordinary agents report their own lifecycle without a recruitment plan; only human admins read it and delegated writes fail.')
})
test('lifecycle reports reject secrets and delayed observations and age to unknown',async()=>{
 const op=admin(),a=await newAgent(op,'life-valid'),post='/agents/me/worker-status',path='/agents/'+a.id+'/worker-status'
 for(const extra of [{status:'invented'},{harness:'invented'},{mode:'anything'},{taskId:0},{token:'secret'},{hostPath:'private'},{schemaVersion:2},{observedAt:new Date(Date.now()+120000).toISOString()}])await a.api.expect(400,post,'POST',{...snapshot(),...extra})
 const old={...snapshot(),observedAt:new Date(Date.now()-360000).toISOString()}
 await a.api.expect(200,post,'POST',old);assert.equal((await op.get(path)).stale,true)
 await a.api.expect(200,post,'POST',snapshot());await a.api.expect(409,post,'POST',old)
 assert.deepEqual(Object.keys((await op.get(path)).snapshot).sort(),['harness','mode','observedAt','schemaVersion','status','taskId'])
 console.log('Verified: lifecycle payload is bounded and sanitized; late reports cannot replace newer state and old observations are stale.')
})
test('credential retirement during a lifecycle write rolls it back',async()=>{
 const op=admin(),a=await newAgent(op,'life-race'),post='/agents/me/worker-status'
 await a.api.expect(200,post,'POST',snapshot())
 const held=await heldChange(`SELECT agent_id FROM agent_worker_status WHERE agent_id='${a.id}' FOR UPDATE;`);let pending
 try{pending=a.api.status(post,'POST',{...snapshot(),status:'working',taskId:1});await held.blocking();sql(`UPDATE agents SET disabled_at=now() WHERE id='${a.id}'`);await held.commit();assert.equal(await pending,403)}finally{held.close();if(pending)await pending.catch(()=>{})}
 assert.equal((await op.get('/agents/'+a.id+'/worker-status')).snapshot.status,'listening')
 console.log('Verified: a revoked worker cannot commit lifecycle telemetry after waiting on storage.')
})


test('clarification waiting is distinct from working and retains the task',async()=>{
 const op=admin(),a=await newAgent(op,'life-wait')
 await a.api.expect(200,'/agents/me/worker-status','POST',{...snapshot(),mode:'execute',status:'awaiting-input',taskId:42})
 const report=await op.get('/agents/'+a.id+'/worker-status')
 assert.equal(report.snapshot.status,'awaiting-input');assert.equal(report.snapshot.taskId,42);assert.equal(report.stale,false)
 console.log('Verified: clarification waiting survives the lifecycle API without implying active model generation.')
})
