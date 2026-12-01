// HOST LAUNCH AND CRASH PROBES (#599). outage.adapter.test.mjs pins what the adapter guarantees once it is
// running. These pin the other half: what a host sees when the `docker run` it launches fails before any MCP
// process exists, when the adapter process dies mid-session, and whether a fresh launch -- what a host's
// "Restart"/"Reconnect" does -- recovers. They drive the real launch shape both plugins use (`docker run --rm
// -i --env-file ...`), but never touch the shared daemon: an unreachable daemon is simulated with DOCKER_HOST
// for the probe's own commands only, and the only container ever killed is one this file named itself.
//
// Opt-in, because it needs Docker and an adapter image: `npm run probe:host-launch`. Set PROBE_IMAGE to the
// image to probe (default agent-board-mcp:t599-probe; build it with `docker build -t agent-board-mcp:t599-probe .`).
// Synthetic credentials only; the board URL points at a closed port inside the container.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const exec = promisify(execFile)
const image = process.env.PROBE_IMAGE || 'agent-board-mcp:t599-probe'
const dir = mkdtempSync(join(tmpdir(), 'agentboard-host-probe-'))
const envFile = join(dir, 'probe.env')
// LF only: docker --env-file keeps a trailing CR, which the plugin README warns about.
const credentials = ['BOARD_API_TOKEN=synthetic-probe-token', 'BOARD_AGENT_ID=host-probe', '']
writeFileSync(envFile, ['BOARD_URL=http://127.0.0.1:9', ...credentials].join('\n'))
// A board that accepts a request and never answers, so the crash test's call is genuinely in flight when its
// adapter is killed. An unroutable address does not do this reliably: Docker Desktop refused TEST-NET-1 at once.
// Bound to loopback only; containers reach it as host.docker.internal.
const sink = createServer(() => {})
await new Promise(r => sink.listen(0, '127.0.0.1', r))
const hangingEnvFile = join(dir, 'hanging.env')
writeFileSync(hangingEnvFile, [`BOARD_URL=http://host.docker.internal:${sink.address().port}`, ...credentials].join('\n'))
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

const named = () => 'agentboard-host-probe-' + randomUUID().slice(0, 8)
/// The probe's own docker CLI environment. DOCKER_CONTEXT and DOCKER_HOST are dropped so nothing inherited can
/// point a probe at a different daemon than the one each case names explicitly.
const probeEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'DOCKER_CONTEXT' && k !== 'DOCKER_HOST'))
const launch = args => {
  const transport = new StdioClientTransport({ command: 'docker', args, env: probeEnv(), stderr: 'pipe' })
  let stderr = ''
  transport.stderr?.on('data', d => { stderr += d })
  return { transport, stderr: () => stderr }
}
const runArgs = (extra = [], file = envFile, img = image) => ['run', '--rm', '-i', ...extra, '--env-file', file, img]

/// Connect as a host would; resolves with timing, or with the error the host would have seen. A failed
/// connection still closes its transport, so no docker child outlives the attempt.
async function connect(args) {
  const { transport, stderr } = launch(args)
  const client = new Client({ name: 'host-launch-probe', version: '1' })
  const started = Date.now()
  try {
    await client.connect(transport, { timeout: 60000 })
    return { client, ms: Date.now() - started, stderr }
  } catch (error) {
    await transport.close().catch(() => {})
    return { error, ms: Date.now() - started, stderr }
  }
}
// Only the failure's class, never raw text: docker's messages can echo paths, and a diagnosis needs no more.
// The daemon is tested first: on Windows an unreachable pipe and a missing env file both end in "The system
// cannot find the file specified", and only the daemon case says "error during connect".
const classify = text => /error during connect|Cannot connect to the Docker daemon/i.test(text) ? 'daemon-unreachable'
  : /Unable to find image|pull access denied|No such image/i.test(text) ? 'image-missing'
  : /\.env\b|env-file|env file/i.test(text) ? 'env-file-missing'
  : 'other'

test('a launch that fails before the adapter exists gives the host no MCP server at all, quickly and with a classifiable reason', { timeout: 180000 }, async () => {
  const cases = {
    // --pull=never keeps this local and deterministic. A real launch would first try the registry and fail
    // the same way, only later and depending on the network.
    'image-missing': runArgs(['--pull=never'], envFile, 'agent-board-mcp:does-not-exist-' + randomUUID().slice(0, 8)),
    'env-file-missing': runArgs([], join(dir, 'absent.env')),
    // Docker Desktop not started yet, without stopping anything shared: an explicit --host, which overrides any
    // context, sends only this probe's CLI to a pipe that does not exist.
    'daemon-unreachable': ['--host', process.platform === 'win32' ? 'npipe:////./pipe/agentboard-probe-absent' : 'unix:///nonexistent/agentboard-probe.sock', ...runArgs()],
  }
  const seen = {}
  for (const [expected, args] of Object.entries(cases)) {
    const result = await connect(args)
    assert.ok(result.error, expected + ': the host must see a failed connection, not a server')
    seen[expected] = { class: classify(result.stderr()), ms: result.ms }
  }
  for (const [expected, { class: got }] of Object.entries(seen)) assert.equal(got, expected, JSON.stringify(seen))
  console.log('Verified: each pre-launch failure closes the connection with no MCP server, in ms:', JSON.stringify(seen))
})

test('a launched adapter initializes and lists its tools with the board unreachable, in docker as in-process', { timeout: 120000 }, async () => {
  const result = await connect(runArgs())
  assert.ifError(result.error)
  try {
    const tools = (await result.client.listTools()).tools
    assert.ok(tools.length >= 50, `expected the full catalog, got ${tools.length}`)
    const call = await result.client.callTool({ name: 'whoami', arguments: {} })
    assert.equal(call.isError, true, 'an unreachable board is a tool error, not a dead server')
    assert.ok(!JSON.stringify(call).includes('synthetic-probe-token'), 'the token never appears in an error')
    console.log(`Verified: docker launch initialized in ${result.ms} ms with ${tools.length} tools; an unreachable board is an isError call.`)
  } finally { await result.client.close() }
})

test('an adapter killed with a call in flight fails that call and closes; a fresh launch -- a host restart -- recovers, and other sessions are untouched', { timeout: 180000 }, async () => {
  const [crashName, otherName] = [named(), named()]
  let crashing, other, restarted
  try {
    crashing = await connect(runArgs(['--name', crashName], hangingEnvFile))
    assert.ifError(crashing.error)
    other = await connect(runArgs(['--name', otherName]))
    assert.ifError(other.error)
    let closed = false
    crashing.client.onclose = () => { closed = true }
    // Genuinely in flight: whoami goes to the sink, which accepts and never answers (the adapter's own deadline is 40 s).
    let settled = null
    const inFlight = crashing.client.callTool({ name: 'whoami', arguments: {} }, undefined, { timeout: 120000 })
      .then(() => { settled = 'answered' }, () => { settled = 'rejected' })
    await new Promise(r => setTimeout(r, 1500))
    assert.equal(settled, null, 'the call must still be outstanding when the adapter is killed, or this proves nothing')
    const killedAt = Date.now()
    await exec('docker', ['kill', crashName], { env: probeEnv() })
    await inFlight
    const afterKillMs = Date.now() - killedAt
    assert.equal(settled, 'rejected', 'a killed adapter cannot answer; its in-flight call is rejected')
    assert.ok(afterKillMs < 10000, `the in-flight call settled ${afterKillMs} ms after the kill, not at its own deadline`)
    assert.equal(closed, true, "the connection reports closed, which is the host's cue to offer a restart")
    // The other session's adapter is an independent process.
    assert.ok((await other.client.listTools()).tools.length >= 50)
    assert.equal((await other.client.callTool({ name: 'whoami', arguments: {} })).isError, true)
    // A host restart is a fresh launch with the same configuration: it recovers without reinstalling anything.
    restarted = await connect(runArgs())
    assert.ifError(restarted.error)
    assert.ok((await restarted.client.listTools()).tools.length >= 50)
    console.log(`Verified: a call in flight when its adapter is killed is rejected ${afterKillMs} ms later and the connection closes; a fresh launch recovers; an independent session keeps working.`)
  } finally {
    for (const session of [crashing, other, restarted]) await session?.client?.close().catch(() => {})
    await exec('docker', ['rm', '-f', crashName, otherName], { env: probeEnv() }).catch(() => {})
    sink.closeAllConnections(); sink.close()
  }
})
