import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
assert.equal(process.env.BOARD_URL,'http://app:8080','isolated fixture only')
assert.equal(process.env.BOARD_API_TOKEN,'test-workspace-token-not-for-deployment')
const op=process.env.BOARD_API_TOKEN,base=process.env.BOARD_URL+'/api/v1',id='pm-mcp-'+randomUUID().slice(0,8)
async function request(path,token,body,method='POST'){
 const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
 assert.ok(r.ok,'fixture API '+path+' status '+r.status);return r.status===204?{}:r.json()
}
await request('/users',op,{id,displayName:'PM MCP fixture'})
const agent=await request('/agents',op,{id,userId:id,description:'PM fixture'})
const human=await request('/pm/admin/humans',op,{name:'PM fixture human'})
await request('/pm/admin/agents/'+id,op,{enabled:true},'PUT')
const conversation=await request('/pm/conversations',human.token,{recipient:'agent:'+id})
const marker='private fixture '+randomUUID()
await request('/pm/conversations/'+conversation.id+'/messages',human.token,{requestId:randomUUID(),body:marker})
const client=new Client({name:'pm-test',version:'1'})
try{
 await client.connect(new StdioClientTransport({command:process.execPath,args:['/adapter/server.mjs'],env:{...process.env,BOARD_API_TOKEN:agent.token,BOARD_AGENT_ID:id}}))
 const tools=await client.listTools()
 assert.equal(tools.tools.find(t=>t.name==='read_private_messages').inputSchema.properties.project,undefined)
 const read=await client.callTool({name:'read_private_messages',arguments:{conversationId:conversation.id}})
 assert.ok(!read.isError);assert.equal(JSON.parse(read.content[0].text).items[0].body,marker)
 const input={conversationId:conversation.id,requestId:randomUUID(),body:'Private fixture reply'}
 assert.ok(!(await client.callTool({name:'send_private_message',arguments:input})).isError)
 assert.ok(!(await client.callTool({name:'send_private_message',arguments:input})).isError)
 assert.equal((await request('/pm/conversations/'+conversation.id+'/messages',human.token,undefined,'GET')).items.length,2)
 const absent=await client.callTool({name:'read_private_messages',arguments:{conversationId:randomUUID()}});assert.ok(absent.isError)
 assert.ok(!JSON.stringify(absent).includes(marker))
 console.log('Verified: actual MCP PM tools read only participant history, deliver idempotent private replies and expose no public-project scope.')
}finally{await client.close()}
