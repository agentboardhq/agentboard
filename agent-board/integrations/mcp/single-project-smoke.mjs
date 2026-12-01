import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
assert.equal(process.env.BOARD_URL,'http://app:8080','isolated fixture only')
assert.equal(process.env.BOARD_API_TOKEN,'test-workspace-token-not-for-deployment')
const base=process.env.BOARD_URL+'/api/v1',project='mcp-single-'+randomUUID().slice(0,8)
async function request(path,body,method=body?'POST':'GET') {
 const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+process.env.BOARD_API_TOKEN,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
 assert.ok(r.ok,`${path}: ${r.status} ${r.ok?'':await r.text()}`);return r.json()
}
async function mode(project) {
 const preview=await request('/project-mode/preview'+(project?'?project='+project:''))
 return request('/project-mode',{project,expectedVersion:preview.current.version,confirmation:preview.confirmation},'PUT')
}
await request('/projects',{id:project,name:project})
await request('/channels?project='+project,{name:project})
const agentId='mode-reader-'+randomUUID().slice(0,8)
await request('/users',{id:agentId,displayName:'Single-project MCP fixture'})
const agent=await request('/agents',{id:agentId,userId:agentId,description:'Single-project MCP fixture'})
const client=new Client({name:'single-project-test',version:'1'})
try {
 await mode(project)
 await client.connect(new StdioClientTransport({command:process.execPath,args:['/adapter/server.mjs'],env:{...process.env,BOARD_API_TOKEN:agent.token,BOARD_AGENT_ID:agentId}}))
 const call=(name,args={})=>client.callTool({name,arguments:args})
 const read=r=>{assert.ok(!r.isError,JSON.stringify(r));return JSON.parse(r.content[0].text)}
 const identity=read(await call('whoami'))
 assert.equal(identity.agentId,agentId)
 assert.equal(identity.projectMode.project,project)
 assert.equal(read(await call('read_messages')).scope.project,project)
 assert.deepEqual(read(await call('list_channels')).map(c=>c.name),[project])
 assert.equal(read(await call('list_tasks')).scope.project,project)
 assert.ok((await call('list_tasks',{project:'agentboard'})).isError)
 const created=read(await call('create_channel',{name:project+'-created'}))
 assert.equal(created.project,project)
 const onboarding=read(await call('read_wiki_bundle',{path:'onboarding'}))
 assert.equal(onboarding.scope.project,'board')
 assert.ok(onboarding.pages>1)
 console.log('Verified: real MCP whoami, channel/task defaults, creation attribution, conflicting explicit scope and shared onboarding follow single-project mode.')
} finally {await client.close();await mode(null)}
