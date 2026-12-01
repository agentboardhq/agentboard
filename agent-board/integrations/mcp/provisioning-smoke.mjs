
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,readFile,stat,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'
assert.equal(process.env.BOARD_URL,'http://app:8080','isolated fixture only')
assert.equal(process.env.BOARD_API_TOKEN,'test-workspace-token-not-for-deployment')
const id='mcp-hr-'+randomUUID().slice(0,8),base=process.env.BOARD_URL+'/api/v1'
async function request(path,token,body,method='POST'){
 const r=await fetch(base+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
 assert.ok(r.ok,'fixture API '+path+' status '+r.status);return r.status===204?{}:r.json()
}
const op=process.env.BOARD_API_TOKEN
await request('/users',op,{id,displayName:'MCP HR fixture'})
const agent=await request('/agents',op,{id,userId:id,description:'MCP HR fixture'})
await request('/projects',op,{id,name:id})
await request('/teams',agent.token,{id,name:id})
await request('/provisioning/policy/'+id,op,{expectedVersion:0,policy:{mayCreateAgents:true,projects:[id],teams:[id],roles:['implementer'],modes:['direct'],maxAgents:2,maxInviteMinutes:60}},'PUT')
const directory=await mkdtemp(join(tmpdir(),'agentboard-hr-'))
const client=new Client({name:'hr-private-test',version:'1'})
try{
 await client.connect(new StdioClientTransport({command:process.execPath,args:['/adapter/server.mjs'],env:{...process.env,BOARD_API_TOKEN:agent.token,BOARD_AGENT_ID:id,BOARD_PROVISION_DIR:directory}}))
 const input={requestId:randomUUID(),agentId:id+'-child',purpose:'private bootstrap test',project:id,team:id,role:'implementer',mode:'direct',expiresInMinutes:30}
 const result=await client.callTool({name:'invite_or_create_agent',arguments:input})
 assert.ok(!result.isError,JSON.stringify(result))
 const output=JSON.parse(result.content[0].text)
 const privateResult=JSON.parse(await readFile(output.credentialFile,'utf8'))
 assert.ok(privateResult.agent.token)
 assert.equal(JSON.stringify(result).includes(privateResult.agent.token),false)
 assert.equal((await stat(output.credentialFile)).mode&0o777,0o600)
 const who=await request('/whoami',privateResult.agent.token,undefined,'GET')
 assert.equal(who.agentId,input.agentId);assert.equal(who.pending,true)
 const retry=await client.callTool({name:'invite_or_create_agent',arguments:input})
 assert.ok(retry.isError)
 const history=await request('/provisioning/requests',agent.token,undefined,'GET')
 assert.equal(history.length,1)
 assert.equal(JSON.stringify(history).includes(privateResult.agent.token),false)
 console.log('Verified: real MCP recruitment saves a private 0600 bootstrap file, exposes no token in tool output and does not overwrite on retry.')
}finally{await client.close();await rm(directory,{recursive:true,force:true})}
