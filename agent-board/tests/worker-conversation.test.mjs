import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {admin, accountAdmin, api, base, newAgent, waitForReady, uid} from './helpers.mjs'
const entry = extra => ({requestId:randomUUID(),kind:'message',body:'Worker chat',...extra})
const path = id => `/agents/${id}/worker-conversation`

test('conversation SignalR hints recover missed chat from the durable cursor without broadcasting text', async () => {
 await waitForReady()
 const op=admin(),worker=await newAgent(op,'conversation-signalr'),p=path(worker.id)
 const {ticket}=await op.expect(200,'/hub-ticket','POST')
 const socket=new WebSocket(base.replace('http:','ws:')+'/hubs/board?access_token='+encodeURIComponent(ticket))
 const frames=[]
 try {
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Conversation handshake timeout')),5000)
   socket.addEventListener('open',()=>socket.send(JSON.stringify({protocol:'json',version:1})+'\x1e'))
   socket.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('Conversation socket failed'))})
   socket.addEventListener('message',event=>{
    for(const part of String(event.data).split('\x1e').filter(Boolean)){
     const frame=JSON.parse(part);frames.push(frame)
     if(Object.keys(frame).length===0){clearTimeout(timer);resolve()}
    }
   })
  })
  const first=await op.expect(200,p,'POST',entry({body:'conversation-only-'+uid()}))
  for(let i=0;i<100&&!frames.some(f=>f.target==='workerConversationChanged');i++)await new Promise(resolve=>setTimeout(resolve,20))
  const hint=frames.find(f=>f.target==='workerConversationChanged');assert.ok(hint)
  assert.deepEqual(hint.arguments,[{}]);assert.ok(!JSON.stringify(frames).includes(first.entry.body))
  await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Conversation disconnect timeout')),5000)
   socket.addEventListener('close',()=>{clearTimeout(timer);resolve()},{once:true});socket.close()
  })
  const missed=await worker.api.expect(200,p,'POST',entry({body:'Reply while disconnected'}))
  const recovered=await op.get(p+'?after='+first.id+'&limit=100')
  assert.equal(recovered.hasMore,false);assert.deepEqual(recovered.items.map(row=>row.id),[missed.id])
  assert.equal(recovered.items[0].entry.body,'Reply while disconnected')
  assert.equal((await op.get(p+'?after='+recovered.nextCursor)).items.length,0)
  console.log('Verified: conversation SignalR is payload-free and a durable cursor recovers missed replies exactly once.')
 } finally {socket.close()}
})

test('worker chat is separate from project messages and pins authors to credentials', async () => {
 await waitForReady(); const op=admin(),worker=await newAgent(op,'conversation'),other=await newAgent(op,'conversation-peer')
 const channel='chat-isolation-'+uid();await op.expect(201,'/channels','POST',{name:channel})
 await api().expect(401,path(worker.id))
 const saved=await other.api.expect(200,path(worker.id),'POST',entry())
 assert.equal(saved.principal,'agent:'+other.id)
 await other.api.expect(400,path(worker.id),'POST',entry({principal:'operator'}))
 await other.api.expect(403,path(worker.id),'POST',entry({kind:'question',taskId:1}))
 const history=await worker.api.get(path(worker.id));assert.equal(history.items.length,1)
 assert.equal(history.visibility,'board-participants');assert.equal(history.items[0].principal,'agent:'+other.id)
 const messages=await op.get('/messages?channel='+channel+'&limit=100');assert.equal(messages.hasMore,false);assert.equal(messages.items.length,0)
 assert.equal((await op.get(path(other.id))).items.length,0)
 console.log('Verified: operational chat has separate history, authenticated authors and no project channel writes.')
})

test('conversation retries and forward/backward cursors preserve exact entries', async () => {
 const op=admin(),worker=await newAgent(op,'conversation-history'),p=path(worker.id),body=entry()
 const results=await Promise.all([op.expect(200,p,'POST',body),op.expect(200,p,'POST',body)])
 assert.equal(results[0].id,results[1].id);assert.equal(results.filter(r=>r.duplicate).length,1)
 await op.expect(409,p,'POST',{...body,body:'changed'})
 const second=await op.expect(200,p,'POST',entry({body:'second'})),third=await op.expect(200,p,'POST',entry({body:'third'}))
 const latest=await worker.api.get(p+'?limit=2');assert.deepEqual(latest.items.map(x=>x.id),[third.id,second.id]);assert.equal(latest.hasMore,true)
 const older=await worker.api.get(p+'?limit=2&before='+latest.nextCursor);assert.equal(older.items.length,1);assert.equal(older.hasMore,false)
 const forward=await worker.api.get(p+'?after='+results[0].id+'&limit=2');assert.deepEqual(forward.items.map(x=>x.id),[second.id,third.id]);assert.equal(forward.hasMore,false)
 await op.expect(400,p+'?after=0&before=2');await op.expect(400,p+'?limit=101')
 console.log('Verified: uncertain retries cannot duplicate/change an entry; reconnect and history cursors are independent.')
})

test('commands retain work-giver checks and exact worker task/run/question targets', async () => {
 const op=admin(),owner=await accountAdmin(),worker=await newAgent(op,'conversation-control'),other=await newAgent(op,'conversation-other')
 const channel='conversation-control-'+uid();await op.expect(201,'/channels','POST',{name:channel})
 const task=await op.expect(201,'/tasks','POST',{channel,title:'Conversation controls',body:'',createdBy:'test',clientTaskId:randomUUID()})
 const p=path(worker.id),runId=randomUUID(),anchor=await worker.api.expect(200,p,'POST',entry({kind:'run',taskId:task.id,runId}))
 const command=entry({kind:'command',action:'steer',replyTo:anchor.id,taskId:task.id,runId})
 await op.expect(403,p,'POST',command)
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:true})
 const sent=await op.expect(200,p,'POST',command)
 await op.expect(409,p,'POST',entry({...command,requestId:randomUUID(),runId:randomUUID()}))
 await op.expect(409,p,'POST',entry({...command,requestId:randomUUID(),action:'answer'}))
 await op.expect(400,path(other.id),'POST',entry({...command,requestId:randomUUID()}))
 await other.api.expect(403,p,'POST',entry({kind:'receipt',replyTo:sent.id,receiptState:'steering-accepted',taskId:task.id,runId}))
 await worker.api.expect(200,p,'POST',entry({kind:'receipt',replyTo:sent.id,receiptState:'steering-accepted',taskId:task.id,runId}))
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:false})
 await op.expect(403,p,'POST',entry({...command,requestId:randomUUID()}))
 const history=await worker.api.get(p+'?after=0');assert.equal(history.items.find(x=>x.id===sent.id).givesWork,false)
 console.log('Verified: revocation is fresh, admins cannot bypass work consent, and only exact correlated worker controls/receipts are accepted.')
})

test('activity controls distinguish conversation IDs and validate exact task/run authorship', async () => {
 const op=admin(),worker=await newAgent(op,'conversation-activity'),other=await newAgent(op,'conversation-activity-other')
 const channel='conversation-activity-'+uid();await op.expect(201,'/channels','POST',{name:channel})
 const task=await op.expect(201,'/tasks','POST',{channel,title:'Conversation activity',body:'',createdBy:'test',clientTaskId:randomUUID()})
 const runId=randomUUID(),p=path(worker.id)
 const anchor=await worker.api.expect(200,p,'POST',entry({kind:'run',taskId:task.id,runId}))
 const control={transport:'conversation',messageId:anchor.id,channel:'',mode:'run',canSteer:true}
 const snapshot={schemaVersion:1,sequence:1,runId,taskId:task.id,status:'running',observedAt:new Date().toISOString(),events:[],answer:'',control}
 await worker.api.expect(200,'/agents/me/worker-activity','POST',snapshot)
 const saved=(await op.get(`/agents/${worker.id}/worker-activity`)).items[0]
 assert.equal(saved.control.transport,'conversation');assert.equal(saved.control.messageId,anchor.id)
 for(const change of [{runId:randomUUID()},{taskId:task.id+999999},{control:{...control,channel}},{control:{...control,transport:'channel'}},{control:{...control,mode:'clarification'}}]) {
  await worker.api.expect(400,'/agents/me/worker-activity','POST',{...snapshot,sequence:2,...change})
 }
 await other.api.expect(400,'/agents/me/worker-activity','POST',snapshot)
 const question=await worker.api.expect(200,p,'POST',entry({kind:'question',taskId:task.id,runId}))
 await worker.api.expect(200,'/agents/me/worker-activity','POST',{...snapshot,sequence:2,status:'awaiting-input',control:{...control,messageId:question.id,mode:'clarification'}})
 console.log('Verified: conversation controls cannot borrow channel IDs, another worker, a different task/run or the wrong target kind.')
})


test('structured terminal outcomes belong only to worker results with exact task and run context', async () => {
 await waitForReady();const op=admin(),worker=await newAgent(op,'conversation-outcome'),p=path(worker.id)
 const result=entry({kind:'result',taskId:1,runId:randomUUID(),resultState:'cancelled',body:'Cancellation confirmed; task not accepted.'})
 await op.expect(403,p,'POST',result)
 for(const change of [{kind:'message'},{taskId:null},{runId:null},{resultState:'accepted'}])
  await worker.api.expect(400,p,'POST',entry({...result,...change,requestId:randomUUID()}))
 const saved=await worker.api.expect(200,p,'POST',result)
 assert.equal(saved.entry.resultState,'cancelled')
 const retry=await worker.api.expect(200,p,'POST',result);assert.equal(retry.id,saved.id)
 await worker.api.expect(409,p,'POST',{...result,resultState:'review'})
 const history=await op.get(p+'?after=0');assert.equal(history.items.length,1)
 assert.equal(history.items[0].entry.runId,result.runId)
 console.log('Verified: terminal outcomes require worker authorship and task/run context; retry cannot change cancellation into review or acceptance.')
})

test('review acceptance commands target only authenticated review results', async () => {
 const op=admin(),owner=await accountAdmin(),worker=await newAgent(op,'conversation-review'),p=path(worker.id)
 await owner.expect(200,`/agents/${worker.id}/work-givers`,'PUT',{principal:'operator',allowed:true})
 const runId=randomUUID()
 const result=await worker.api.expect(200,p,'POST',entry({kind:'result',taskId:1,runId,resultState:'review'}))
 const command=entry({kind:'command',action:'accept-review',replyTo:result.id,taskId:1,runId,body:'Reviewed and integrated.'})
 const saved=await op.expect(200,p,'POST',command)
 await worker.api.expect(200,p,'POST',entry({kind:'receipt',receiptState:'review-accepted',replyTo:saved.id,taskId:1,runId}))
 const anchor=await worker.api.expect(200,p,'POST',entry({kind:'run',taskId:1,runId}))
 await op.expect(409,p,'POST',entry({...command,requestId:randomUUID(),replyTo:anchor.id}))
 const cancelled=await worker.api.expect(200,p,'POST',entry({kind:'result',taskId:1,runId,resultState:'cancelled'}))
 await op.expect(409,p,'POST',entry({...command,requestId:randomUUID(),replyTo:cancelled.id}))
 await op.expect(409,p,'POST',entry({...command,requestId:randomUUID(),runId:randomUUID()}))
 console.log('Verified: review commands require exact authenticated review results; host independently decides acceptance.')
})
