import {test} from 'node:test'
import assert from 'node:assert/strict'
import {inboxHint} from './inbox-hint.mjs'
import {createServer} from 'node:http'
import {fileURLToPath} from 'node:url'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'

test('unavailable or malformed inbox never asserts an empty inbox or exposes response data', async () => {
  for (const fetchImpl of [async()=>{throw Error('secret')}, async()=>({ok:false}),
    async()=>({ok:true,json:async()=>({hasNewMessages:false,secret:'private'})})])
    assert.deepEqual(await inboxHint({base:'http://fixture',token:'test',label:'session',fetchImpl}),{status:'unknown'})
  console.log('Verified: inbox failures are unknown and never expose failed response data.')
})

test('real tool calls carry fresh session hints without acknowledging or replaying task claims', async () => {
  let available=true, broken=false, hanging=false, writes=0
  const labels=[]
  const board=createServer((req,res)=>{
    req.resume();res.setHeader('Content-Type','application/json')
    if(req.url.startsWith('/api/v1/consumers/inbox/')) {
      const label=req.url.split('/').at(-1);labels.push(label)
      if(hanging){res.writeHead(200);res.write('{');return}
      if(broken){res.statusCode=503;return res.end('{"secret":"do-not-copy"}')}
      return res.end(JSON.stringify({status:'known',hasNewMessages:available,consumer:'verified:'+label,
        afterId:0,initialized:false,recipient:'verified',recipientMode:'direct'}))
    }
    if(req.method==='POST')writes++
    res.end(JSON.stringify({id:42,state:'claimed'}))
  })
  await new Promise(r=>board.listen(0,'127.0.0.1',r))
  const clients=[]
  async function start(){
    const client=new Client({name:'inbox-test',version:'1'});clients.push(client)
    const env={...process.env,BOARD_URL:`http://127.0.0.1:${board.address().port}`,BOARD_API_TOKEN:'synthetic',BOARD_AGENT_ID:'wrong-label'}
    delete env.BOARD_INBOX_CONSUMER;delete env.NODE_EXTRA_CA_CERTS
    await client.connect(new StdioClientTransport({command:process.execPath,args:[fileURLToPath(new URL('./server.mjs',import.meta.url))],env}))
    return client
  }
  const call=async(c,args={})=>{
    const r=await c.callTool({name:'claim_task',arguments:{id:42,...args}})
    assert.ok(!r.isError);return JSON.parse(r.content[0].text)
  }
  try {
    const a=await start(),b=await start()
    const first=await call(a);assert.equal(first.inbox.hasNewMessages,true)
    assert.equal(first.inbox.recipient,'verified','identity is returned by the server, not BOARD_AGENT_ID')
    const second=await call(a);assert.equal(first.inbox.consumer,second.inbox.consumer)
    assert.notEqual(first.inbox.consumer,(await call(b)).inbox.consumer,'sessions have independent default labels')
    assert.equal((await call(a,{inboxConsumer:'durable-session',responseMode:'compact'})).inbox.consumer,'verified:durable-session')
    available=false;assert.equal((await call(a)).inbox.hasNewMessages,false)
    broken=true;const receipt=await call(a);assert.equal(receipt.id,42);assert.deepEqual(receipt.inbox,{status:'unknown'})
    broken=false;hanging=true
    const started=Date.now();assert.deepEqual((await call(a)).inbox,{status:'unknown'})
    assert.ok(Date.now()-started<4000,'partial response bodies obey the hint deadline')
    assert.equal(writes,7,'exactly one mutation per call; no hidden ack or retry')
    console.log('Verified: claims retain receipts, hints refresh, sessions separate, explicit labels persist, and enrichment never replays mutations.')
  } finally {await Promise.allSettled(clients.map(c=>c.close()));board.closeAllConnections();await new Promise(r=>board.close(r))}
})
