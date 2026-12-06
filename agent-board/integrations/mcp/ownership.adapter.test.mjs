import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCentralMcpServer } from './http-server.mjs'

for (const mode of ['stdio', 'central']) test(`${mode} ownership preserves scope, authority refusals and uncertain-write recovery`, async t => {
 const seen=[]
 let status=200, drop=false, invalidReceipt=false
 const board=createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json')
  if(req.url==='/api/v1/whoami')return res.end(JSON.stringify({agentId:'fixture'}))
  if(req.url.startsWith('/api/v1/consumers/inbox/'))return res.end('{}')
  let body='';for await(const part of req)body+=part
  const request=body?JSON.parse(body):null;seen.push({method:req.method,path:req.url,body:request})
  if(drop){req.socket.destroy();return}
  res.writeHead(status)
  res.end(invalidReceipt?'not-json':JSON.stringify(status!==200?{title:'Fixture refusal'}:req.url.endsWith('/actors')?[{id:'actor-target',name:'Target',kind:'agent'}]:{kind:'wiki',id:'manual/start',project:'preview',ownerId:request?.ownerId??'actor-source',version:request?8:7,canTransfer:!request,events:[{version:7,reason:'Original assignment'}],historyTruncated:true}))
 })
 await new Promise(resolve=>board.listen(0,'127.0.0.1',resolve))
 let gateway
 const client=new Client({name:'task-parent-test',version:'1'})
 t.after(async()=>{try{await client.close()}finally{for(const server of [gateway,board].filter(Boolean)){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}}})
 const boardUrl=`http://127.0.0.1:${board.address().port}`
 let transport
 if(mode==='stdio')transport=new StdioClientTransport({command:process.execPath,stderr:'ignore',args:[fileURLToPath(new URL('./server.mjs',import.meta.url))],env:{BOARD_URL:boardUrl,BOARD_API_TOKEN:'fixture-token',BOARD_AGENT_ID:'fixture',PATH:process.env.PATH??'',SYSTEMROOT:process.env.SYSTEMROOT??''}})
 else{
  const hosts=['placeholder'];gateway=createCentralMcpServer({boardUrl,allowedHosts:hosts})
  await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve));hosts[0]=`127.0.0.1:${gateway.address().port}`
  transport=new StreamableHTTPClientTransport(new URL(`http://${hosts[0]}/mcp`),{requestInit:{headers:{Authorization:'Bearer fixture-token'}}})
 }
 await client.connect(transport)
 const tools=(await client.listTools()).tools
 for(const name of ['list_ownership_actors','read_item_ownership']) assert.equal(tools.find(t=>t.name===name)?.annotations.readOnlyHint,true)
 const transfer=tools.find(t=>t.name==='transfer_item_ownership');assert.equal(transfer.annotations.idempotentHint,false)
 for(const field of ['kind','id','ownerId','expectedVersion','reason'])assert.ok(transfer.inputSchema.required.includes(field))
 const call=(name,args={})=>client.callTool({name,arguments:args})
 assert.notEqual((await call('list_ownership_actors')).isError,true)
 assert.deepEqual(seen.pop(),{method:'GET',path:'/api/v1/ownership/actors',body:null})
 for(const [kind,id] of [['task','42'],['wiki','manual/start'],['project','preview']]){
  const args={kind,id,project:'preview'}
  const value=JSON.parse((await call('read_item_ownership',args)).content[0].text)
  assert.equal(value.historyTruncated,true);assert.equal(value.events.length,1);assert.equal(value.canTransfer,true)
  const request=seen.pop(),url=new URL(request.path,boardUrl)
  assert.equal(url.pathname,'/api/v1/ownership/'+kind);assert.equal(url.searchParams.get('id'),id);assert.equal(url.searchParams.get('project'),'preview');assert.equal(request.method,'GET')
 }
 const base={kind:'task',id:'42',ownerId:'actor-target',expectedVersion:7,reason:'Reviewed handoff',project:'preview'}
 const value=JSON.parse((await call('transfer_item_ownership',base)).content[0].text)
 assert.equal(value.ownerId,'actor-target');assert.equal(value.version,8);assert.equal(value.canTransfer,false);assert.equal(value.historyTruncated,true);assert.equal(value.events.length,1)
 assert.deepEqual(seen.pop(),{method:'PUT',path:'/api/v1/ownership/task?id=42&project=preview',body:{ownerId:'actor-target',expectedVersion:7,reason:'Reviewed handoff'}})
 assert.notEqual((await call('transfer_item_ownership',{...base,expectedVersion:0})).isError,true);seen.pop()
 for(const bad of [{kind:'other'},{id:'0'},{id:'9223372036854775808'},{id:'42&project=other'},{kind:'wiki',id:'../secret'},{kind:'project',id:'a/b'},{expectedVersion:undefined},{expectedVersion:-1},{ownerId:''},{reason:'   '}]){
  assert.equal((await call('transfer_item_ownership',{...base,...bad})).isError,true);assert.equal(seen.length,0)
 }
 for(const code of [403,404,409]){
  status=code
  for(const name of ['read_item_ownership','transfer_item_ownership']){
   const refused=await call(name,name==='read_item_ownership'?{kind:'task',id:'42'}:base)
   assert.equal(refused.isError,true);assert.match(refused.content[0].text,new RegExp(String(code)));assert.equal(seen.splice(0).length,1)
  }
 }
 status=200;invalidReceipt=true
 let unknown=await call('transfer_item_ownership',base);assert.equal(unknown.isError,true);assert.match(unknown.content[0].text,/unknown/);assert.equal(seen.splice(0).length,1)
 invalidReceipt=false;drop=true
 unknown=await call('transfer_item_ownership',base);assert.equal(unknown.isError,true);assert.match(unknown.content[0].text,/unknown/);assert.equal(seen.splice(0).length,1)
 console.log(`Verified: ${mode} ownership uses independent versions, preserves audit/scope, refuses malformed inputs and never replays denied or uncertain transfers.`)
})
