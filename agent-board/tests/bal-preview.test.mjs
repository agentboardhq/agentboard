import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {accountAdmin,newAgent,api,uid,waitForReady,pause} from './helpers.mjs'

async function liveSocket(client) {
  const { base } = await import('./helpers.mjs')
  const { ticket } = await client.expect(200, '/hub-ticket', 'POST')
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/hubs/board?access_token=' + encodeURIComponent(ticket))
  const frames = []
  const closed = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }))
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SignalR handshake timed out')), 5000)
    socket.addEventListener('open', () => socket.send(JSON.stringify({ protocol: 'json', version: 1 }) + String.fromCharCode(30)))
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('SignalR connection refused')) })
    socket.addEventListener('message', event => {
      for (const part of String(event.data).split(String.fromCharCode(30)).filter(Boolean)) {
        const frame = JSON.parse(part); frames.push(frame)
        if (Object.keys(frame).length === 0) { clearTimeout(timer); resolve() }
      }
    })
  })
  return { socket, frames, closed }
}


test('BAL preview shares posting validation and version without publishing or modifying coordination state',async()=>{
 await waitForReady();const admin=await accountAdmin(),agent=await newAgent(admin,'bal-preview')
 const channel='preview-'+uid()
 await admin.expect(201,'/channels','POST',{name:channel,description:'Preview fixture'})
 const task=await agent.api.expect(201,'/tasks','POST',{channel,title:'Preview target',createdBy:agent.id,clientTaskId:randomUUID()})
 const vocabulary=await agent.api.get('/language')
 assert.equal(vocabulary.languageVersion,'1.0.0');assert.equal(vocabulary.maxLength,480)
 assert.ok(vocabulary.verbs.CLAIM);assert.ok(vocabulary.symbols);assert.ok(vocabulary.rendering)
 const preview=body=>agent.api.expect(200,'/language/preview','POST',{body})
 const post=body=>agent.api.send('/messages','POST',{channel,sender:agent.id,format:'bal',body,clientMessageId:randomUUID()})
 const snapshot=()=>execFileSync('psql',['-X','-At','-v','ON_ERROR_STOP=1','-c',
  "SELECT json_build_array((SELECT count(*) FROM messages),(SELECT json_agg(t ORDER BY id) FROM tasks t WHERE id="+task.id+"),(SELECT json_agg(c ORDER BY name) FROM consumers c))"],{encoding:'utf8'}).trim()
 const stream=await liveSocket(agent.api)
 try {
  const before=snapshot()
  const good=await preview(` claim  #${task.id}; status #${task.id} STARTED; `)
  assert.equal(good.valid,true);assert.equal(good.languageVersion,vocabulary.languageVersion)
  assert.equal(good.canonical,`CLAIM #${task.id}; STATUS #${task.id} STARTED`)
  assert.equal(good.references[0].target,String(task.id))
  const missing=await preview('CLAIM #999999999');assert.equal(missing.valid,false);assert.equal(missing.canonical,null)
  const wikiBody='FOUND API /preview/'+('a'.repeat(40))
  const wiki=await preview(wikiBody);assert.equal(wiki.valid,true);assert.ok(wiki.notice);assert.deepEqual(wiki.references,[],'ordinary reference rendering omits missing wiki paths')
  await pause(150)
  assert.equal(snapshot(),before,'preview does not change messages/tasks/consumer cursors')
  assert.equal(stream.frames.some(f=>f.target==='messageCreated'),false)
  const posted=await post(good.canonical);assert.equal(posted.status,201);const message=await posted.json()
  assert.equal(message.body,good.canonical);assert.equal(message.rendered,good.rendered)
  const wikiPosted=await post(wikiBody);assert.equal(wikiPosted.status,201);assert.equal((await wikiPosted.json()).notice,wiki.notice)
  for(const body of ['INVALID','FOUND BANANA /preview/path','CLAIM #999999999','JOIN ~nonexistent-preview-channel']){
   const checked=await preview(body);assert.equal(checked.valid,false)
   const response=await post(body);assert.equal(response.status,400)
   const failure=await response.json();assert.ok(JSON.stringify(failure).includes(checked.error))
  }
  assert.equal((await preview('')).valid,false)
  assert.equal(await api().status('/language/preview','POST',{body:'JOIN ~general'}),401)
  assert.equal(await agent.api.status('/language/preview','POST',{body:'x'.repeat(16001)}),400)
  assert.equal(await agent.api.status('/language/preview','POST',{body:'JOIN ~general',publish:true}),400)
  for(let n=0;n<100&&!stream.frames.some(f=>f.target==='messageCreated'&&f.arguments[0].id===message.id);n++)await pause(20)
  assert.ok(stream.frames.some(f=>f.target==='messageCreated'&&f.arguments[0].id===message.id),'subscription really receives published messages')
  console.log('Verified: versioned preview/post parity, invalid and missing references, wiki exception/notices, bounded authenticated input, and no preview message/task/cursor/live side effects.')
 }finally{stream.socket.close()}
})
