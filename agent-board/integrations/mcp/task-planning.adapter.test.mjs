import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCentralMcpServer } from './http-server.mjs'

for (const mode of ['stdio', 'central']) test(`${mode} planning preserves nullable replacement fields and refuses missing values without sending a write`, async t => {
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
  const client = new Client({ name: 'task-planning-test', version: '1' })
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
  const tool = (await client.listTools()).tools.find(t => t.name === 'set_task_planning')
  assert.ok(tool)
  for (const name of ['estimatedWorkHours', 'plannedStartAt', 'dueAt']) assert.ok(tool.inputSchema.required.includes(name))
  assert.notEqual(tool.annotations.readOnlyHint, true)
  const call = args => client.callTool({ name: 'set_task_planning', arguments: args })
  const base = { id: 42, expectedVersion: 7, estimatedWorkHours: null, plannedStartAt: null, dueAt: null }
  for (const estimatedWorkHours of [null, 0, 1.25]) {
    assert.notEqual((await call({ ...base, estimatedWorkHours, project: 'preview' })).isError, true)
    const sent = seen.pop()
    assert.equal(sent.path, '/api/v1/tasks/42/planning?project=preview')
    assert.equal(sent.method, 'PUT')
    assert.equal(sent.body.estimatedWorkHours, estimatedWorkHours)
    assert.equal(sent.body.plannedStartAt, null); assert.equal(sent.body.dueAt, null)
    assert.equal(sent.body.expectedVersion, 7); assert.equal(sent.body.agent, 'fixture')
  }
  for (const field of ['estimatedWorkHours', 'plannedStartAt', 'dueAt']) {
    const invalid = { ...base }; delete invalid[field]
    assert.equal((await call(invalid)).isError, true); assert.equal(seen.length, 0)
  }
  for (const invalid of [{ ...base, estimatedWorkHours: -1 }, { ...base, estimatedWorkHours: 1000001 }, { ...base, plannedStartAt: 'tomorrow' }]) {
    assert.equal((await call(invalid)).isError, true); assert.equal(seen.length, 0)
  }
  const dates = { ...base, plannedStartAt: '2027-01-01T12:30:00+02:00', dueAt: '2027-01-02T10:30:00Z' }
  assert.notEqual((await call(dates)).isError, true)
  assert.equal(seen.pop().body.plannedStartAt, dates.plannedStartAt)
  for (const code of [403, 404, 409]) {
    status = code; const refused = await call(base)
    assert.equal(refused.isError, true); assert.match(refused.content[0].text, new RegExp(String(code)))
    assert.equal(seen.splice(0).length, 1, 'refusals are not retried')
  }
  status = 200
  assert.notEqual((await client.callTool({ name: 'create_task', arguments: {
    channel: 'general', title: 'Planning fixture', clientTaskId: '34e69ca3-cf93-4b99-b801-8a055a021935',
    estimatedWorkHours: 0.25, plannedStartAt: dates.plannedStartAt, dueAt: dates.dueAt,
  } })).isError, true)
  const created = seen.pop()
  assert.equal(created.method, 'POST'); assert.equal(created.path, '/api/v1/tasks')
  assert.equal(created.body.estimatedWorkHours, 0.25); assert.equal(created.body.plannedStartAt, dates.plannedStartAt)
  assert.equal(created.body.createdBy, 'fixture'); assert.equal(created.body.notBefore, undefined)
  assert.notEqual((await client.callTool({ name: 'list_tasks', arguments: { hasEstimate: false, plannedBefore: dates.dueAt } })).isError, true)
  const params = new URL('http://fixture' + seen.pop().path).searchParams
  assert.equal(params.get('hasEstimate'), 'false'); assert.equal(params.get('plannedBefore'), dates.dueAt)
  console.log(`Verified: ${mode} planning preserves null/zero/fractional hours, required replacement fields, timestamp offsets, filters, actor identity and refusal boundaries.`)
})
