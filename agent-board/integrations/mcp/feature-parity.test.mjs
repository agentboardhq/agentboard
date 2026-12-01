import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCentralMcpServer } from './http-server.mjs'

for (const mode of ['stdio', 'central']) {
  test(`${mode} preserves feature reads, pagination and permission refusals without writes`, async t => {
    const seen = []
    let status = 200
    let payload = { items: [{ sender: 'fixture', usage: { totalTokens: { inputTokens: null } } }], hasMore: true }
    const board = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/api/v1/whoami') return res.end(JSON.stringify({ agentId: 'fixture' }))
      if (req.url.startsWith('/api/v1/consumers/inbox/')) return res.end('{}')
      seen.push({ method: req.method, path: req.url })
      res.writeHead(status)
      res.end(JSON.stringify(payload))
    })
    await new Promise(resolve => board.listen(0, '127.0.0.1', resolve))
    let gateway
    const client = new Client({ name: 'feature-parity', version: '1' })
    t.after(async () => {
      try {
        await client.close()
      } finally {
        for (const server of [gateway, board].filter(Boolean)) {
          server.closeAllConnections()
          await new Promise(resolve => server.close(resolve))
        }
      }
    })
    const boardUrl = `http://127.0.0.1:${board.address().port}`
    let transport
    if (mode === 'stdio') {
      transport = new StdioClientTransport({ command: process.execPath, stderr: 'ignore',
        args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
        env: { BOARD_URL: boardUrl, BOARD_API_TOKEN: 'fixture-token', BOARD_AGENT_ID: 'fixture',
          PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' } })
    } else {
      const hosts = ['placeholder']
      gateway = createCentralMcpServer({ boardUrl, allowedHosts: hosts })
      await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))
      hosts[0] = `127.0.0.1:${gateway.address().port}`
      transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${gateway.address().port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer fixture-token' } },
      })
    }
    await client.connect(transport)
    const { tools } = await client.listTools()
    for (const name of ['list_issues', 'read_issue', 'create_issue', 'update_issue', 'set_issue_links',
      'list_milestones', 'read_milestone', 'create_milestone', 'update_milestone', 'set_milestone_tasks',
      'read_agent_instructions', 'report_instructions_loaded', 'list_task_revisions']) {
      assert.ok(tools.some(tool => tool.name === name), name)
    }
    for (const name of ['read_task_worker_usage', 'list_instruction_revisions']) {
      assert.equal(tools.find(tool => tool.name === name)?.annotations.readOnlyHint, true)
    }
    const call = (name, args) => client.callTool({ name, arguments: args })
    const usage = await call('read_task_worker_usage', { id: 42, project: 'preview' })
    const { inbox: usageInbox, ...report } = JSON.parse(usage.content[0].text)
    assert.deepEqual(report, payload)
    assert.deepEqual(usageInbox, { status: 'unknown' })
    assert.deepEqual(seen.pop(), { method: 'GET', path: '/api/v1/tasks/42/worker-usage?project=preview' })
    payload = { items: [{ version: 7, markdown: 'historical text' }], hasMore: true, nextBeforeVersion: 7 }
    const history = await call('list_instruction_revisions', { agentId: 'fixture', beforeVersion: 8 })
    const { inbox: historyInbox, ...revisions } = JSON.parse(history.content[0].text)
    assert.deepEqual(revisions, payload)
    assert.deepEqual(historyInbox, { status: 'unknown' })
    assert.deepEqual(seen.pop(), { method: 'GET', path: '/api/v1/instructions/history?agentId=fixture&beforeVersion=8' })
    await call('list_instruction_revisions', {})
    assert.equal(new URL(seen.pop().path, boardUrl).search, '')
    for (const [name, args] of [['read_task_worker_usage', { id: 0 }], ['list_instruction_revisions', { beforeVersion: 0 }]]) {
      assert.equal((await call(name, args)).isError, true)
      assert.equal(seen.length, 0)
    }
    for (const code of [403, 404, 409]) {
      status = code
      payload = { title: 'Fixture refusal' }
      const result = await call('read_task_worker_usage', { id: 42 })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, new RegExp(String(code)))
      assert.deepEqual(seen.splice(0), [{ method: 'GET', path: '/api/v1/tasks/42/worker-usage' }])
      const historyResult = await call('list_instruction_revisions', { agentId: 'fixture' })
      assert.equal(historyResult.isError, true)
      assert.match(historyResult.content[0].text, new RegExp(String(code)))
      assert.deepEqual(seen.splice(0), [{ method: 'GET', path: '/api/v1/instructions/history?agentId=fixture' }])
    }
    console.log(`Verified: ${mode} feature discovery, read-only routes, intact reports/history and single-request refusals`)
  })
}
