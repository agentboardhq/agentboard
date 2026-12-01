import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// Real stdio processes, synthetic credentials and loopback fixtures only. Never stop the user's board.
test('offline discovery, same-process recovery and failed receipts preserve tools and never replay writes', {timeout: 65000}, async () => {
  let mode = 'ok', count = 0
  const board = createServer((req, res) => {
    count++
    req.resume()
    if (mode === 'drop') return req.socket.destroy()
    if (mode === 'hang') {
      if (req.method === 'GET') return
      res.writeHead(200, {'Content-Type':'application/json'})
      res.write('{"private-proxy-marker":"synthetic-secret-marker"')
      return
    }
    if (mode === 'invalid') return res.end('<html>private-proxy-marker</html>')
    if (mode === 'empty') return res.end()
    if (mode === 'unauthorized') { res.writeHead(401); return res.end('{"title":"Unauthorized"}') }
    if (mode === 'unavailable') { res.writeHead(503); return res.end('<html>private-proxy-marker</html>') }
    if (mode === 'limited') { res.writeHead(429, {'Retry-After':'17'}); return res.end('{"title":"Slow down"}') }
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({items:[], nextCursor:0, hasMore:false}))
  })
  const listen = port => new Promise(r => board.listen(port, '127.0.0.1', r))
  const stop = async () => { board.closeAllConnections(); await new Promise(r => board.close(r)) }
  await listen(0)
  const port = board.address().port
  await stop()
  const clients = []
  const start = async () => {
    const client = new Client({name:'outage-test',version:'1'})
    clients.push(client)
    const env = Object.fromEntries(Object.entries({...process.env,
      BOARD_URL:`http://127.0.0.1:${port}`, BOARD_API_TOKEN:'synthetic-secret-marker',
      BOARD_AGENT_ID:'outage-fixture', NODE_EXTRA_CA_CERTS:undefined,
    }).filter(([,v]) => v !== undefined))
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:[fileURLToPath(new URL('./server.mjs',import.meta.url))],env}))
    return client
  }
  const read = client => client.callTool({name:'list_agents',arguments:{}})
  const write = client => client.callTool({name:'complete_task',arguments:{id:42}})
  const error = r => { assert.equal(r.isError,true); const text=r.content[0].text;
    assert.ok(!text.includes('synthetic-secret-marker') && !text.includes('private-proxy-marker'));
    return JSON.parse(text) }
  try {
    const first = await start(), second = await start()
    const catalog = (await first.listTools()).tools.map(t=>t.name)
    assert.ok(catalog.includes('list_agents'))
    assert.equal(count,0,'initialize and tools/list never contact the board')
    assert.equal(error(await read(first)).error,'board-unreachable')
    await listen(port)
    assert.ok(!(await read(first)).isError)
    assert.ok(!(await read(second)).isError)
    for (const [state,status] of [['unauthorized',401],['unavailable',503],['limited',429]]) {
      mode=state
      const before=count, failure=error(await write(first))
      assert.equal(failure.status,status)
      if(status===429) assert.equal(failure.retryAfterSeconds,17)
      assert.equal(count,before+1,'no hidden mutation retries')
    }
    for (const state of ['invalid','empty','drop']) {
      mode=state
      const before=count, failure=error(await write(first))
      assert.equal(failure.outcome,'unknown')
      assert.equal(count,before+1)
    }
    mode='hang'
    const before=count, began=Date.now()
    const [failedWrite, failedRead] = await Promise.all([write(first), read(second)])
    const failure=error(failedWrite), readFailure=error(failedRead)
    assert.equal(failure.error,'board-unreachable')
    assert.equal(failure.kind,'timeout')
    assert.equal(failure.code,'TIMEOUT')
    assert.equal(failure.outcome,'unknown')
    assert.match(failure.recovery,/Inspect current state before retrying/)
    assert.equal(readFailure.kind,'timeout')
    assert.equal(readFailure.outcome,undefined)
    assert.ok(Date.now()-began >= 39000,'the production deadline is not shortened for this test')
    assert.ok(Date.now()-began < 47000,'body obeys the adapter 40-second deadline')
    assert.equal(count,before+2,'each timed-out call is sent exactly once')
    mode='ok'
    assert.ok(!(await read(first)).isError)
    assert.ok(!(await write(first)).isError,'a new explicit write succeeds in the same process after timeout')
    assert.ok(!(await read(second)).isError,'a header timeout does not poison the other session')
    await stop()
    assert.equal(error(await read(second)).error,'board-unreachable')
    assert.deepEqual((await first.listTools()).tools.map(t=>t.name),catalog)
    await listen(port)
    assert.ok(!(await read(second)).isError)
    await first.close()
    assert.ok(!(await read(second)).isError,'one session closing does not stop another adapter')
    console.log('Verified: offline discovery, recovery, 40-second header/body deadlines, sanitized unknown writes, retained catalog, independent sessions and no replay.')
  } finally {
    await Promise.allSettled(clients.map(c=>c.close()))
    if(board.listening) await stop()
  }
})
