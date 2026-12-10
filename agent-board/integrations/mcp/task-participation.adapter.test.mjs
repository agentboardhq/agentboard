import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCentralMcpServer } from './http-server.mjs'

for (const mode of ['stdio', 'central']) test(`${mode} participation preserves explicit replacements, filters and audit reads`, async t => {
  const seen = []; let status = 200
  const board = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/v1/whoami') return res.end(JSON.stringify({ agentId: 'fixture' }))
    if (req.url.startsWith('/api/v1/consumers/inbox/')) return res.end('{}')
    let raw = ''; for await (const part of req) raw += part
    const body = raw ? JSON.parse(raw) : null
    seen.push({ method: req.method, path: req.url, body })
    res.writeHead(status)
    res.end(JSON.stringify(status === 200 ? { id: 42, version: 8, ...body } : { title: 'Fixture refusal' }))
  })
  await new Promise(resolve => board.listen(0, '127.0.0.1', resolve))
  let gateway
  const client = new Client({ name: 'task-participation-test', version: '1' })
  t.after(async () => { try { await client.close() } finally { for (const server of [gateway, board].filter(Boolean)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } } })
  const boardUrl = `http://127.0.0.1:${board.address().port}`
  let transport
  if (mode === 'stdio') transport = new StdioClientTransport({ command: process.execPath, stderr: 'ignore', args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env: { BOARD_URL: boardUrl, BOARD_API_TOKEN: 'fixture-token', BOARD_AGENT_ID: 'fixture', PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' } })
  else {
    const hosts = ['placeholder']; gateway = createCentralMcpServer({ boardUrl, allowedHosts: hosts })
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve)); hosts[0] = `127.0.0.1:${gateway.address().port}`
    transport = new StreamableHTTPClientTransport(new URL(`http://${hosts[0]}/mcp`), { requestInit: { headers: { Authorization: 'Bearer fixture-token' } } })
  }
  await client.connect(transport)
  const tools = (await client.listTools()).tools
  const write = tools.find(t => t.name === 'set_task_participation')
  assert.ok(write)
  for (const key of ['actorIds','teamIds','leadActorId','expectedVersion','reason']) assert.ok(write.inputSchema.required.includes(key))
  for (const name of ['read_task_participation','read_task_participation_history']) assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,true)
  assert.notEqual(write.annotations.readOnlyHint,true)
  const base={id:936,expectedVersion:3,actorIds:[],teamIds:[],leadActorId:null,reason:'Clear reviewed selections',meta:{promptVersion:'participation-mcp'}}
  const call=args=>client.callTool({name:'set_task_participation',arguments:args})
  assert.notEqual((await call({...base,project:'preview'})).isError,true)
  const sent=seen.pop()
  assert.equal(sent.method,'PUT');assert.equal(sent.path,'/api/v1/tasks/936/participation?project=preview')
  assert.deepEqual(sent.body,{expectedVersion:3,actorIds:[],teamIds:[],leadActorId:null,reason:base.reason,meta:base.meta,project:'preview'})
  for(const field of ['actorIds','teamIds','leadActorId']){
    const missing={...base};delete missing[field]
    assert.equal((await call(missing)).isError,true);assert.equal(seen.length,0)
  }
  for(const invalid of [{...base,actorIds:Array(101).fill('actor')},{...base,teamIds:['bad team']},{...base,expectedVersion:0}]){
    assert.equal((await call(invalid)).isError,true);assert.equal(seen.length,0)
  }
  for(const code of [403,404,409]){
    status=code;assert.equal((await call(base)).isError,true)
    assert.equal(seen.splice(0).length,1,'refusals never trigger blind retries')
  }
  status=200
  await client.callTool({name:'read_task_participation',arguments:{id:936}})
  assert.equal(seen.pop().path,'/api/v1/tasks/936/participation')
  await client.callTool({name:'read_task_participation_history',arguments:{id:936,afterId:12}})
  assert.equal(seen.pop().path,'/api/v1/tasks/936/participation/history?afterId=12')
  await client.callTool({name:'list_tasks',arguments:{participantActor:'human:fixture',participantTeam:'design'}})
  const params=new URL('http://fixture'+seen.pop().path).searchParams
  assert.equal(params.get('participantActor'),'human:fixture');assert.equal(params.get('participantTeam'),'design')
  const create={channel:'general',title:'Initial participants',clientTaskId:'5adafb53-ec54-44b3-adfc-b585170cc962',
    participation:{actorIds:['human:fixture','worker'],teamIds:['design'],leadActorId:'human:fixture'}}
  assert.notEqual((await client.callTool({name:'create_task',arguments:create})).isError,true)
  const creation=seen.pop();assert.equal(creation.path,'/api/v1/tasks');assert.equal(creation.method,'POST')
  assert.deepEqual(creation.body.participation,create.participation)
  assert.equal((await client.callTool({name:'create_task',arguments:{...create,participation:{actorIds:[],teamIds:[]}}})).isError,true)
  assert.equal(seen.length,0)
  assert.equal(tools.find(t=>t.name==='read_task_participation_notices').annotations.readOnlyHint,true)
  assert.equal(tools.find(t=>t.name==='acknowledge_task_participation_notice').annotations.idempotentHint,true)
  await client.callTool({name:'read_task_participation_notices',arguments:{taskId:936,afterId:12,unreadOnly:false,project:'preview'}})
  const noticeQuery=new URL('http://fixture'+seen.pop().path).searchParams
  assert.equal(noticeQuery.get('taskId'),'936');assert.equal(noticeQuery.get('afterId'),'12')
  assert.equal(noticeQuery.get('unreadOnly'),'false');assert.equal(noticeQuery.get('project'),'preview')
  await client.callTool({name:'acknowledge_task_participation_notice',arguments:{eventId:12,meta:{promptVersion:'ack'}}})
  const receipt=seen.pop();assert.equal(receipt.path,'/api/v1/tasks/participation-notices/12/acknowledge')
  assert.equal(receipt.method,'POST');assert.deepEqual(receipt.body,{meta:{promptVersion:'ack'}})
  console.log(`Verified: ${mode} participation preserves explicit null/arrays, version, reason, provenance, scope, filters, initial creation, read annotations and refusal boundaries.`)
})
