// Run only against an isolated board with BOARD_URL and an admin BOARD_API_TOKEN.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const base = process.env.BOARD_URL?.replace(/\/$/, '')
const token = process.env.BOARD_API_TOKEN
assert.ok(base && token, 'Explicit isolated BOARD_URL and admin BOARD_API_TOKEN are required')
const suffix = randomUUID().slice(0, 8)
const clients = []
async function setup(path, body) {
  const response = await fetch(base + '/api/v1' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })
  const data = await response.json()
  assert.equal(response.status, 201, `Fixture ${path}: ${JSON.stringify(data)}`)
  return data
}
async function connect(id, apiToken) {
  const client = new Client({ name: 'path-reservations-smoke-' + id, version: '1.0.0' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['/adapter/server.mjs'],
    env: { ...process.env, BOARD_URL: base, BOARD_API_TOKEN: apiToken, BOARD_AGENT_ID: id } }))
  clients.push(client)
  return async (name, args = {}, expectedStatus) => {
    const result = await client.callTool({ name, arguments: args })
    const body = JSON.parse(result.content[0].text)
    if (expectedStatus) {
      assert.equal(result.isError, true, 'Expected MCP tool error')
      assert.equal(body.status, expectedStatus, JSON.stringify(body))
    } else assert.ok(!result.isError, JSON.stringify(body))
    return body
  }
}
try {
  const owner = 'paths-owner-' + suffix
  await setup('/users', { id: owner, displayName: 'Path reservation MCP fixture' })
  const a = await setup('/agents', { id: 'paths-a-' + suffix, userId: owner })
  const b = await setup('/agents', { id: 'paths-b-' + suffix, userId: owner })
  const agentA = await connect(a.id, a.token)
  const agentB = await connect(b.id, b.token)
  const admin = await connect(a.id, token)
  const project = 'paths-mcp-' + suffix
  await admin('create_project', { id: project, name: 'Path reservation MCP fixture' })
  await admin('create_channel', { name: project, project })
  const prefix = `mcp-${suffix}/src/`
  const first = await agentA('create_task', { channel: project, project, title: 'Reserve source',
    clientTaskId: randomUUID(), pathPrefixes: [prefix.toUpperCase().replaceAll('/', String.fromCharCode(92))] })
  assert.deepEqual(first.pathPrefixes, [prefix])
  await agentA('claim_task', { id: first.id, project })
  let second = await agentB('create_task', { channel: project, project, title: 'Conflicting source',
    clientTaskId: randomUUID(), pathPrefixes: [prefix + 'service.cs'] })
  assert.ok(second.pathConflicts.some(c => c.taskId === first.id && c.assignee === a.id))
  const listed = await agentB('list_tasks', { project })
  assert.ok(listed.items.find(t => t.id === second.id).pathConflicts.some(c => c.taskId === first.id))
  const failure = await agentB('claim_task', { id: second.id, project }, 409)
  assert.ok(failure.pathConflicts.some(c => c.taskId === first.id && c.pathPrefix === prefix + 'service.cs'))
  second = await agentB('set_task_paths', { id: second.id, project, expectedVersion: second.version,
    pathPrefixes: [`mcp-${suffix}/docs/`] })
  assert.deepEqual(second.pathConflicts, [])
  const claimed = await agentB('claim_task', { id: second.id, project })
  await agentB('set_task_paths', { id: second.id, project, expectedVersion: claimed.version,
    pathPrefixes: [prefix] }, 409)
  await agentB('set_task_paths', { id: second.id, project, expectedVersion: second.version,
    pathPrefixes: [] }, 409)
  const overridden = await admin('set_task_paths', { id: second.id, project, expectedVersion: claimed.version,
    pathPrefixes: [prefix] })
  assert.ok(overridden.pathConflicts.some(c => c.taskId === first.id))
  await agentB('release_task', { id: second.id, project })
  await agentA('release_task', { id: first.id, project })
  console.log('MCP path normalization, declarations, conflicts, refused claims, version checks and admin override passed.')
} finally {
  await Promise.allSettled(clients.map(client => client.close()))
}
