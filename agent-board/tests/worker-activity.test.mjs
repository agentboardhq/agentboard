import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {admin,api,newAgent,waitForReady,base} from './helpers.mjs'
const snapshot=()=>({schemaVersion:1,runId:randomUUID(),sequence:1,taskId:null,status:'running',observedAt:new Date().toISOString(),events:[{kind:'status',text:'Model started',at:null}],answer:''})

test('activity history is administrator-only and writers cannot impersonate another worker',async()=>{
 await waitForReady(); const op=admin(),a=await newAgent(op,'activity'),b=await newAgent(op,'activity-other')
 const post='/agents/me/worker-activity',path='/agents/'+a.id+'/worker-activity',s=snapshot()
 await api().expect(401,path);await a.api.expect(403,path);await op.expect(403,post,'POST',s)
 await a.api.expect(400,post,'POST',{...s,agentId:b.id})
 await a.api.expect(200,post,'POST',s)
 await a.api.expect(400,post,'POST',{...s,sequence:2,taskId:1,control:{messageId:1,channel:'general',mode:'run',canSteer:true}})
 assert.equal((await op.get(path)).items[0].runId,s.runId)
 assert.equal((await op.get('/agents/'+b.id+'/worker-activity')).items.length,0)
 await op.expect(204,'/agents/'+a.id+'/delegation','PUT',{mayDelegate:true})
 const d=api((await a.api.expect(201,'/subtokens','POST',{label:'activity-reader',expiresInMinutes:10})).token)
 await d.expect(403,post,'POST',s)
 console.log('Verified: activity writers are pinned to their identity and private history requires human administrator authority.')
})

test('activity retries are idempotent and older updates cannot replace completed history',async()=>{
 const op=admin(),a=await newAgent(op,'activity-seq'),post='/agents/me/worker-activity',path='/agents/'+a.id+'/worker-activity',s=snapshot()
 await a.api.expect(200,post,'POST',s)
 assert.equal((await a.api.expect(200,post,'POST',s)).duplicate,true)
 await a.api.expect(409,post,'POST',{...s,answer:'conflicting retry'})
 await a.api.expect(200,post,'POST',{...s,sequence:2,status:'completed',answer:'Finished'})
 await a.api.expect(409,post,'POST',s)
 const page=await op.get(path);assert.equal(page.items.length,1);assert.equal(page.items[0].answer,'Finished')
 for(const extra of [{events:Array(61).fill({kind:'status',text:'x'})},{events:[null]},{events:[{kind:'analysis',text:'hidden'}]},{answer:'x'.repeat(16001)},{sequence:0},{runId:'00000000-0000-0000-0000-000000000000'},{observedAt:new Date(Date.now()+120000).toISOString()}])await a.api.expect(400,post,'POST',{...snapshot(),...extra})
 console.log('Verified: bounded activity snapshots reject invalid/private event types and preserve the latest sequence across retries.')
})

test('history paging uses stable run cursors while older runs receive updates',async()=>{
 const op=admin(),a=await newAgent(op,'activity-page'),post='/agents/me/worker-activity',path='/agents/'+a.id+'/worker-activity'
 const runs=[snapshot(),snapshot(),snapshot()]
 for(const s of runs)await a.api.expect(200,post,'POST',s)
 const first=await op.get(path+'?limit=2');assert.equal(first.items.length,2);assert.equal(first.hasMore,true)
 await a.api.expect(200,post,'POST',{...runs[0],sequence:2,status:'completed'})
 const older=await op.get(path+'?limit=2&before='+first.nextBefore)
 assert.equal(older.items.length,1);assert.equal(older.items[0].runId,runs[0].runId);assert.equal(older.items[0].sequence,2);assert.equal(older.hasMore,false)
 await op.expect(400,path+'?before=nope');await op.expect(400,path+'?limit=51')
 console.log('Verified: concurrent run updates do not move history cursors or duplicate runs between pages.')
})

test('SignalR activity hints contain no private output and reconnect reads recover saved state',async()=>{
 const op=admin(),a=await newAgent(op,'activity-live')
 const {ticket}=await op.expect(200,'/hub-ticket','POST')
 const socket=new WebSocket(base.replace('http:','ws:')+'/hubs/board?access_token='+encodeURIComponent(ticket))
 const frames=[]
 try {
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Handshake timeout')),5000)
   socket.addEventListener('open',()=>socket.send(JSON.stringify({protocol:'json',version:1})+'\x1e'))
   socket.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('Socket failed'))})
   socket.addEventListener('message',event=>{
    for(const part of String(event.data).split('\x1e').filter(Boolean)){
     const frame=JSON.parse(part);frames.push(frame)
     if(Object.keys(frame).length===0){clearTimeout(timer);resolve()}
    }
   })
  })
  const s={...snapshot(),answer:'private-model-output'}
  await a.api.expect(200,'/agents/me/worker-activity','POST',s)
  for(let i=0;i<100&&!frames.some(f=>f.target==='workerActivityChanged');i++)await new Promise(resolve=>setTimeout(resolve,20))
  const hint=frames.find(f=>f.target==='workerActivityChanged');assert.ok(hint)
  assert.deepEqual(hint.arguments,[{}]);assert.ok(!JSON.stringify(frames).includes(s.answer))
  socket.close()
  await a.api.expect(200,'/agents/me/worker-activity','POST',{...s,sequence:2,status:'completed'})
  const recovered=await op.get('/agents/'+a.id+'/worker-activity');assert.equal(recovered.items[0].sequence,2)
  console.log('Verified: live SignalR notifications contain no private payload; authenticated history recovers updates missed while disconnected.')
 } finally {socket.close()}
})
