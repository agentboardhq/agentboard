// Run against an isolated board with BOARD_URL and BOARD_API_TOKEN in the environment.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const client = new Client({name:'projects-smoke',version:'1.0.0'})
await client.connect(new StdioClientTransport({command:process.execPath,args:['/adapter/server.mjs'],env:process.env}))
try {
  const call = async (name,args={}) => {
    const result=await client.callTool({name,arguments:args})
    assert.ok(!result.isError, JSON.stringify(result))
    return JSON.parse(result.content[0].text)
  }
  const p='mcp-project-'+randomUUID().slice(0,8)
  await call('create_project',{id:p,name:'MCP project'})
  assert.ok((await call('list_projects')).items.some(item=>item.id===p))
  await call('create_channel',{name:p,project:p})
  const sent=await call('post_message',{channel:p,project:p,body:'MCP scoped message',clientMessageId:randomUUID()})
  const read=await call('read_messages',{project:p})
  assert.equal(read.items[0].id,sent.id)
  assert.equal(read.scope.project,p)
  const path='projects/'+p+'/readme'
  await call('save_wiki_page',{path,project:p,title:'Project',markdown:'Scoped page',expectedVersion:0})
  assert.equal((await call('read_wiki_page',{path,project:p})).project,p)
  const manifest=await call('read_wiki_bundle',{path,project:p,manifestOnly:true})
  const full=await call('read_wiki_bundle',{path,project:p,manifestOnly:false})
  assert.equal(manifest.mode,'manifest')
  assert.equal(Object.hasOwn(manifest,'markdown'),false)
  assert.equal(full.mode,'full')
  assert.ok(full.markdown.includes('Scoped page'))
  assert.deepEqual(manifest.items,full.items)
  assert.deepEqual(manifest.tokens,full.tokens)
  assert.deepEqual(manifest.scope,full.scope)

  const wrong=await client.callTool({name:'read_wiki_page',arguments:{path,project:'board'}})
  assert.equal(JSON.parse(wrong.content[0].text).status,404)
  const task=await call('create_task',{channel:p,project:p,title:'MCP project task',clientTaskId:randomUUID()})
  assert.equal((await call('list_tasks',{project:p})).items[0].id,task.id)
  await call('assign_channel_project',{name:p,expectedProject:p,targetProject:'unassigned'})
  assert.equal((await call('read_messages',{project:p})).items.length,0)
  console.log('MCP project discovery, creation, message/task/wiki scoping, manifest/full parity and channel reassignment passed.')
} finally { await client.close() }
