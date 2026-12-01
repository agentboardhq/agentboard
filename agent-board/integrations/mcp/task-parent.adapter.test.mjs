import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCentralMcpServer } from './http-server.mjs'

for (const mode of ['stdio', 'central']) test(`${mode} task parent changes preserve explicit null, versions and refusals`, async t => {
 const seen=[]
 let status=200, drop=false
 const board=createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json')
  if(req.url==='/api/v1/whoami')return res.end(JSON.stringify({agentId:'fixture'}))
  if(req.url.startsWith('/api/v1/consumers/inbox/'))return res.end('{}')
  let body='';for await(const part of req)body+=part
  const request=JSON.parse(body);seen.push({method:req.method,path:req.url,body:request})
  if(drop){req.socket.destroy();return}
  res.writeHead(status)
  res.end(JSON.stringify(status===200?{id:42,state:'open',version:8,parentId:request.parentId,depth:request.parentId===null?0:1,body:'unchanged brief'}:{title:'Fixture refusal',parentId:5}))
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
 const tool=(await client.listTools()).tools.find(item=>item.name==='set_task_parent')
 assert.ok(tool);assert.ok(tool.inputSchema.required.includes('parentId'));assert.notEqual(tool.annotations.readOnlyHint,true)
 const call=args=>client.callTool({name:'set_task_parent',arguments:args})
 const base={id:42,expectedVersion:7,parentId:null,reason:'Independent deliverable'}
 for(const parentId of [null,5]){
  const result=await call({...base,parentId,project:'preview'})
  assert.notEqual(result.isError,true)
  const value=JSON.parse(result.content[0].text)
  assert.equal(value.parentId,parentId);assert.equal(value.version,8);assert.ok(value.omittedFields.includes('body'));assert.equal(value.body,undefined)
  const request=seen.pop();assert.equal(request.method,'POST');assert.equal(request.path,'/api/v1/tasks/42/parent?project=preview')
  assert.equal(request.body.parentId,parentId);assert.equal(request.body.expectedVersion,7);assert.equal(request.body.reason,base.reason)
  assert.equal(request.body.responseMode,undefined)
 }
 const full=JSON.parse((await call({...base,responseMode:'full'})).content[0].text);assert.equal(full.body,'unchanged brief');seen.pop()
 for(const invalid of [{...base,parentId:undefined},{...base,parentId:0},{...base,reason:'   '},{...base,expectedVersion:0}]){
  assert.equal((await call(invalid)).isError,true);assert.equal(seen.length,0)
 }
 for(const code of [403,404,409]){
  status=code;const refused=await call(base);assert.equal(refused.isError,true);assert.match(refused.content[0].text,new RegExp(String(code)))
  assert.equal(seen.splice(0).length,1)
 }
 drop=true;assert.equal((await call(base)).isError,true);assert.equal(seen.splice(0).length,1)
 console.log(`Verified: ${mode} parent/detach tool preserves explicit clearing and hierarchy receipts, validates inputs, and never retries refused or uncertain writes.`)
})
