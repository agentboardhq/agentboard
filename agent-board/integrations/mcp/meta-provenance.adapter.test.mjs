// The provenance rule (#497), through the real adapter process over stdio, against a stub board that
// records every request body. No board, Docker or token needed.
//
// THE RULE: the adapter remembers nothing between writes. A model a write states applies to that write
// and no other, and the next write carries the configured default again. Two reasons, both from review
// (^890) of a version that did the opposite:
// - A model name in a tool call is the model's own claim about itself. Carrying it forward would make an
//   unverified claim -- possibly wrong, possibly invented -- the standing record for every later write.
//   A value that should stand comes from the harness, which knows what it runs: the Claude plugin stamps
//   the session's model on each write, and the env file is the operator's declaration.
// - One adapter process can serve several chats. A value remembered from one chat's write would be
//   stamped on another's, which may be running a different model.
import { test } from 'node:test'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

test('a stated model applies to its own write only, and never becomes the default for the next', async () => {
  const bodies = []
  const board = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url.startsWith('/api/v1/whoami')) return res.end(JSON.stringify({ agentId: 'stub-agent', isAdmin: false, teams: [] }))
      if (req.url.startsWith('/api/v1/version')) return res.end(JSON.stringify({ version: 'stub' }))
      if (req.url.startsWith('/api/v1/consumers/inbox/')) { res.statusCode=404; return res.end('{}') }
      bodies.push(raw ? JSON.parse(raw) : null)
      res.end(JSON.stringify({ id: bodies.length }))
    })
  })
  await new Promise(r => board.listen(0, '127.0.0.1', r))
  // Every adapter started is closed in `finally`, failed assertion or not: an adapter left running keeps
  // this process alive, and a test that hangs on failure reports nothing at all -- the first version did.
  const started = []
  const adapter = async env => {
    const client = new Client({ name: 'meta-provenance', version: '1' })
    started.push(client)
    const clean = Object.fromEntries(Object.entries({ ...process.env, BOARD_URL: `http://127.0.0.1:${board.address().port}`,
      BOARD_API_TOKEN: 'stub-token', BOARD_AGENT_ID: 'stub-agent', NODE_EXTRA_CA_CERTS: undefined, ...env })
      .filter(([, v]) => v !== undefined))
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env: clean }))
    const call = async (name, args) => {
      const r = await client.callTool({ name, arguments: args })
      assert.ok(!r.isError, `${name} failed: ${r.content?.[0]?.text}`)
      return JSON.parse(r.content[0].text)
    }
    return { client, call }
  }
  const post = (call, meta) => call('post_message', { channel: 'stub', body: 'x', clientMessageId: randomUUID(), ...(meta ? { meta } : {}) })
  const sent = () => bodies.at(-1).meta
  const configured = { model: 'env-model', harness: 'env-harness' }

  try {
    const a = await adapter({ BOARD_AGENT_MODEL: configured.model, BOARD_AGENT_HARNESS: configured.harness })
    await post(a.call)
    assert.deepEqual(sent(), configured)

    await post(a.call, { model: 'stated-model', inputTokens: 77 })
    assert.deepEqual(sent(), { ...configured, model: 'stated-model', inputTokens: 77 },
      'the writer\'s own keys win on the write they are on')

    await post(a.call)
    assert.deepEqual(sent(), configured, 'a model stated on one write must not stand for the next')
    await a.call('create_task', { channel: 'stub', title: 't', body: 'b', clientTaskId: randomUUID() })
    assert.deepEqual(sent(), configured, 'nor leak onto a different tool')
    assert.deepEqual((await a.call('whoami', {})).declaredMeta, configured,
      'what whoami declares is the configuration, untouched by anything a write said')

    const bare = await adapter({ BOARD_AGENT_MODEL: undefined, BOARD_AGENT_HARNESS: undefined })
    await post(bare.call, { model: 'stated-model' })
    await post(bare.call)
    assert.equal(sent(), undefined, 'with nothing configured, a stated model does not become a declaration either')
  } finally {
    await Promise.allSettled(started.map(client => client.close()))
    board.close()
  }
  console.log('Verified: the adapter carries no model from one write to the next; only configuration is declared.')
})
