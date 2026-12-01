import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { createCentralMcpServer } from './http-server.mjs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('Remote requests isolate credentials, enforce revocation and omit host filesystem tools', async t => {
  const seen = []
  let revoked = false
  const board = createServer(async (req, res) => {
    const token = req.headers.authorization?.slice(7)
    seen.push({path:req.url, token})
    res.setHeader('Content-Type', 'application/json')
    if (!['alpha', 'beta', 'operator'].includes(token) || (revoked && token === 'alpha')) { res.writeHead(401); res.end('{}'); return }
    if (req.url === '/api/v1/whoami') return res.end(JSON.stringify({agentId:token === 'operator' ? null : token}))
    if (req.url === '/api/v1/projects') {
      await new Promise(resolve => setTimeout(resolve, token === 'alpha' ? 30 : 5))
      return res.end(JSON.stringify([{id:token}]))
    }
    res.end('{}')
  })
  await new Promise(resolve => board.listen(0, '127.0.0.1', resolve))
  const gateway = createCentralMcpServer({boardUrl:`http://127.0.0.1:${board.address().port}`, allowedHosts:['test.local'], maxBodyBytes:1024})
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await Promise.all([new Promise(r => gateway.close(r)), new Promise(r => board.close(r))]) })
  const url = `http://127.0.0.1:${gateway.address().port}/mcp`
  const call = (token, method, params = {}, headers = {}) => new Promise((resolve, reject) => {
    const req = request(url, {method:'POST', headers:{Host:'test.local', Authorization:`Bearer ${token}`, 'Content-Type':'application/json', Accept:'application/json, text/event-stream', ...headers}}, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({status:res.statusCode, headers:new Headers(res.headers), json:async () => JSON.parse(Buffer.concat(chunks).toString())}))
    })
    req.on('error', reject)
    req.end(JSON.stringify({jsonrpc:'2.0', id:1, method, params}))
  })
  const init = await call('alpha', 'initialize', {protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'test', version:'1'}})
  assert.equal(init.status, 200)
  assert.equal(init.headers.get('mcp-session-id'), null)
  const listing = await (await call('alpha','tools/list')).json()
  assert.ok(listing.result.tools.some(x => x.name === 'list_projects'))
  for (const name of ['upload_attachment','provision_team_member','invite_or_create_agent']) assert.ok(!listing.result.tools.some(x => x.name === name))
  const results = await Promise.all(['alpha','beta'].map(async token => {
    const response = await call(token,'tools/call',{name:'list_projects', arguments:{}})
    assert.equal(response.status,200)
    return response.json()
  }))
  assert.deepEqual(results.map(x => JSON.parse(x.result.content[0].text)[0].id), ['alpha','beta'])
  assert.equal((await call('operator','tools/list')).status,403)
  assert.equal((await call('invalid','tools/list')).status,401)
  assert.equal((await call('alpha','tools/list',{}, {Origin:'https://evil.example'})).status,403)
  assert.equal((await call('alpha','tools/list',{}, {Host:'evil.example'})).status,403)
  assert.equal((await call('alpha','tools/list',{padding:'x'.repeat(2000)})).status,413)
  revoked = true
  assert.equal((await call('alpha','tools/list')).status,401)
  assert.equal((await call('beta','tools/list')).status,200)
  assert.ok(seen.filter(x => x.path === '/api/v1/projects').every(x => ['alpha','beta'].includes(x.token)))
  console.log('Verified: concurrent caller isolation, fresh revocation, agent-only authentication, host/origin/body guards and no remote filesystem tools')
})

test('A real Streamable HTTP client discovers tools, survives board downtime and completes long calls', {timeout:30000}, async t => {
  let online = true, slow = false
  const board = createServer(async (req, res) => {
    res.setHeader('Content-Type','application/json')
    if (!online) { res.writeHead(503); return res.end('{}') }
    if (req.url === '/api/v1/whoami') return res.end('{"agentId":"fixture"}')
    if (req.url === '/api/v1/projects') {
      if (slow) await new Promise(r => setTimeout(r,16000))
      return res.end('[{"id":"fixture-project"}]')
    }
    res.end('{}')
  })
  await new Promise(r => board.listen(0,'127.0.0.1',r))
  const hosts = ['placeholder']
  const gateway = createCentralMcpServer({boardUrl:`http://127.0.0.1:${board.address().port}`,allowedHosts:hosts})
  // Use the real ephemeral authority, as normal clients do not override Host.
  await new Promise(r => gateway.listen(0,'127.0.0.1',r))
  hosts[0] = `127.0.0.1:${gateway.address().port}`
  const client = new Client({name:'compatibility-fixture',version:'1'})
  t.after(async () => { await client.close(); await Promise.all([new Promise(r=>gateway.close(r)),new Promise(r=>board.close(r))]) })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://${hosts[0]}/mcp`), {requestInit:{headers:{Authorization:'Bearer fixture'}}}))
  const catalog = await client.listTools()
  assert.ok(catalog.tools.some(tool => tool.name === 'whoami'))
  const read = () => client.callTool({name:'list_projects',arguments:{inboxConsumer:'client-test'}})
  assert.equal(JSON.parse((await read()).content[0].text)[0].id,'fixture-project')
  online = false
  await assert.rejects(read)
  online = true
  assert.equal((await client.listTools()).tools.length,catalog.tools.length)
  slow = true
  assert.equal(JSON.parse((await read()).content[0].text)[0].id,'fixture-project')
  console.log('Verified: SDK initialize/initialized/discovery/call lifecycle, 503 recovery and calls beyond 15 seconds')
})
