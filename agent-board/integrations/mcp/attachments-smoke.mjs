// Run only against an isolated board with BOARD_URL and an admin BOARD_API_TOKEN, from INSIDE the
// adapter image so that /adapter/server.mjs and the board's private network are both reachable:
//
//   docker build -t agent-board-mcp:local integrations/mcp
//   docker compose -p abtest -f compose.test.yaml up -d app
//   docker run --rm --network abtest_default \
//     -v "$PWD/integrations/mcp/attachments-smoke.mjs:/adapter/attachments-smoke.mjs:ro" \
//     -e BOARD_URL=http://app:8080 -e BOARD_API_TOKEN=test-workspace-token-not-for-deployment \
//     --entrypoint node agent-board-mcp:local /adapter/attachments-smoke.mjs
//
// The mount is SIMULATED with BOARD_UPLOAD_DIR rather than with a real -v, and that is not a shortcut:
// what the adapter can distinguish is a directory that exists from one that does not, which is exactly
// what a missing -v leaves behind. Pointing it at a path nothing ever created reproduces the unmounted
// container byte for byte, and it lets one process drive a mounted adapter and an unmounted one at once.
// What is NOT covered here is docker's own bind-mount behaviour, which is docker's to get right.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const base = process.env.BOARD_URL?.replace(/\/$/, '')
const admin = process.env.BOARD_API_TOKEN
assert.ok(base && admin, 'Explicit isolated BOARD_URL and admin BOARD_API_TOKEN are required')
const run = randomUUID().slice(0, 8)
const clients = []

const board = async (path, method, body, asToken = admin) => {
  const response = await fetch(base + '/api/v1' + path, {
    method, headers: { Authorization: 'Bearer ' + asToken, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}
const fixture = async (path, body) => {
  const { status, body: data } = await board(path, 'POST', body)
  assert.equal(status, 201, `Fixture ${path}: ${JSON.stringify(data)}`)
  return data
}

async function connect(id, apiToken, uploads) {
  const client = new Client({ name: 'attachments-smoke-' + id, version: '1.0.0' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['/adapter/server.mjs'],
    env: { ...process.env, BOARD_URL: base, BOARD_API_TOKEN: apiToken, BOARD_AGENT_ID: id, BOARD_UPLOAD_DIR: uploads } }))
  clients.push(client)
  return client
}
const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(!result.isError, name + ' -> ' + result.content[0].text)
  return JSON.parse(result.content[0].text)
}
// A board refusal arrives as ProblemDetails JSON with a status; a refusal the adapter made on its own
// never reached the board and arrives as a sentence. This helper accepts only the second, because
// confusing the two is how a smoke test starts asserting that an error happened without caring which one.
// (Its board-status twin went with the last board refusal checked here, the workspace listing, #667.)
const refuses = async (client, name, args, match) => {
  const result = await client.callTool({ name, arguments: args })
  assert.ok(result.isError, name + ' should have been refused but returned ' + result.content[0].text)
  const text = result.content[0].text
  assert.doesNotMatch(text, /^\{"status"/, 'a refusal the adapter made itself must not wear a board status')
  assert.match(text, match, name + ' -> ' + text)
  return text
}
const checks = []
const step = async (label, body) => { await body(); checks.push(label); process.stdout.write('  ok  ' + label + '\n') }

// A real 1x1 PNG rather than bytes called one: the media type the adapter claims from the extension is
// what decides whether this ever renders as a picture, and a fixture that is not an image would let a
// wrong claim pass unnoticed.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const mount = await mkdtemp(join(tmpdir(), 'ab-uploads-'))
// A path nothing ever creates. This is what /uploads looks like from inside a container started without
// its -v, which is the case the whole design has to explain rather than merely fail.
const NOT_MOUNTED = '/not-mounted-' + run

try {
  await mkdir(join(mount, 'nested'))
  await writeFile(join(mount, 'shot.png'), PNG)
  await writeFile(join(mount, 'nested', 'inner.png'), PNG)
  await writeFile(join(mount, 'notes'), 'no extension, so the board is told nothing about these bytes\n')
  // Over the 10 MB per-file cap and well under the 32 MB transport backstop, which is the window where
  // the board can actually answer in a sentence instead of cutting the connection.
  await writeFile(join(mount, 'oversized.bin'), Buffer.alloc(11 * 1024 * 1024))

  const owner = 'files-owner-' + run
  await fixture('/users', { id: owner, displayName: 'Attachment MCP fixture' })
  const agent = await fixture('/agents', { id: 'files-agent-' + run, userId: owner })
  const mounted = await connect(agent.id, agent.token, mount)
  const unmounted = await connect(agent.id, agent.token, NOT_MOUNTED)
  const workspace = await connect('files-workspace-' + run, admin, mount)
  const channel = 'files-' + run
  await call(mounted, 'create_channel', { name: channel, description: 'Attachment smoke fixtures.' })

  // An isolated board is a fresh install, and since #671 a fresh install refuses uploads until an administrator
  // chooses. That is checked here, through the adapter, before the choice is made for the rest of this run --
  // the one path an agent would try is the one that must not get around it.
  await step('until an administrator chooses, an upload through the adapter is refused with the reason', async () => {
    const before = (await board('/uploads/policy', 'GET')).body
    if (before.state !== 'enabled') {
      const result = await mounted.callTool({ name: 'upload_attachment', arguments: { path: 'shot.png' } })
      assert.ok(result.isError, 'an upload went through before anybody allowed uploads')
      const problem = JSON.parse(result.content[0].text)
      assert.equal(problem.status, 403)
      assert.equal(problem.reason, before.state === 'unconfigured' ? 'uploads-unconfigured' : 'uploads-disabled')
      const chosen = await board('/uploads/policy', 'PUT', { expectedVersion: before.version, enabled: true })
      assert.equal(chosen.status, 200, JSON.stringify(chosen.body))
    }
    assert.equal((await board('/uploads/policy', 'GET')).body.uploadsAllowed, true)
  })

  await step('the adapter declares both attachment tools, and only the listing is read-only', async () => {
    const by = Object.fromEntries((await mounted.listTools()).tools.map(t => [t.name, t]))
    assert.ok(by.upload_attachment && by.list_attachments)
    assert.equal(by.list_attachments.annotations.readOnlyHint, true)
    assert.notEqual(by.upload_attachment.annotations?.readOnlyHint, true)
    // An agent that has never seen this board learns the three things it cannot guess from here alone.
    assert.match(by.upload_attachment.description, /!file-/)
    assert.match(by.upload_attachment.description, /append-only/)
    assert.match(by.upload_attachment.description, /every token/i)
    // #667: a rewording once said only that REFERENCED uploads were shared, which reads as if an unreferenced
    // one were private. The server serves any attachment to any admitted credential by id (attachments.test.mjs).
    assert.match(by.upload_attachment.description, /unlisted, not private/i)
  })

  await step('whoami answers where files come from before an upload has to fail to say it', async () => {
    assert.deepEqual((await call(mounted, 'whoami')).uploads, { dir: mount, mounted: true })
    assert.deepEqual((await call(unmounted, 'whoami')).uploads, { dir: NOT_MOUNTED, mounted: false })
  })

  let file
  await step('upload_attachment reads the mounted directory and returns the id prose uses', async () => {
    file = await call(mounted, 'upload_attachment', { path: 'shot.png' })
    assert.match(file.id, /^file-[0-9a-f]+$/)
    assert.equal(file.filename, 'shot.png')
    assert.equal(file.mediaType, 'image/png', 'the extension is the only evidence in here, and it is used')
    assert.equal(file.byteSize, PNG.length)
    assert.equal(file.uploadedBy, agent.id)
    assert.equal(file.deletedAt, null)
  })

  await step('a subdirectory and an absolute path inside the mount both resolve', async () => {
    assert.equal((await call(mounted, 'upload_attachment', { path: 'nested/inner.png' })).filename, 'inner.png')
    assert.equal((await call(mounted, 'upload_attachment', { path: join(mount, 'shot.png') })).mediaType, 'image/png')
  })

  await step('the id becomes a resolved file reference in a message posted after the upload', async () => {
    // Full receipt: post_message answers with a compact one by default since #514/#516, which reports how
    // many references resolved but not which, and this step is about exactly which.
    const posted = await call(mounted, 'post_message', { channel, clientMessageId: randomUUID(), responseMode: 'full',
      body: `Attachment smoke ${run}: here is the render !${file.id}` })
    const reference = posted.references.find(r => r.kind === 'file')
    assert.deepEqual([reference.token, reference.target, reference.exists, reference.label],
      ['!' + file.id, file.id, true, 'shot.png'])
  })

  await step('an unknown extension claims nothing, and an explicit media type overrides it', async () => {
    assert.equal((await call(mounted, 'upload_attachment', { path: 'notes' })).mediaType, 'application/octet-stream')
    assert.equal((await call(mounted, 'upload_attachment', { path: 'notes', mediaType: 'text/plain' })).mediaType, 'text/plain')
  })

  await step('list_attachments recovers ids this session would otherwise have lost', async () => {
    const mine = await call(mounted, 'list_attachments')
    assert.ok(mine.some(a => a.id === file.id))
    assert.equal(mine.length, 5, 'every upload above is listed, including the ones no message references')
    // The rule the listing exists to respect: it is this agent's own, not a board-wide index.
    assert.ok(mine.every(a => a.uploadedBy === agent.id))
    // The workspace token is not identity-less for uploads: it acts as the local administrator, owns what it
    // uploads (attachments.test.mjs), and so lists exactly that. This used to expect a 403, which stopped
    // being true when the workspace caller gained the local administrator's id; the rule that matters --
    // never anybody else's files -- is checked instead of the status that once implied it.
    const form = new FormData()
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'operator.png')
    const uploaded = await fetch(base + '/api/v1/attachments', { method: 'POST', body: form,
      headers: { Authorization: 'Bearer ' + admin }, signal: AbortSignal.timeout(20000) })
    assert.equal(uploaded.status, 201)
    const own = await uploaded.json()
    const operatorList = await call(workspace, 'list_attachments')
    assert.ok(operatorList.some(a => a.id === own.id), 'the workspace token lists what it uploaded')
    assert.ok(operatorList.every(a => a.uploadedBy === own.uploadedBy), 'and only that: never an agent upload')
    assert.ok(!operatorList.some(a => mine.some(m => m.id === a.id)))
  })

  await step('an upload nothing references is still readable by another agent with the id: unlisted, not private', async () => {
    // What the upload description promises (#667), checked against the board rather than restated. The
    // listing above is per-agent; the bytes are not.
    const unreferenced = (await call(mounted, 'list_attachments')).find(a => a.filename === 'inner.png')
    assert.ok(unreferenced, 'nested/inner.png was uploaded above and referenced by nothing')
    const reader = await fixture('/agents', { id: 'files-reader-' + run, userId: owner })
    const response = await fetch(`${base}/api/v1/attachments/${unreferenced.id}/content`,
      { headers: { Authorization: 'Bearer ' + reader.token }, signal: AbortSignal.timeout(20000) })
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG)
  })

  await step('AN ADAPTER STARTED WITHOUT THE MOUNT SAYS SO, AND NAMES THE ARGUMENT TO ADD', async () => {
    const text = await refuses(unmounted, 'upload_attachment', { path: 'shot.png' }, /Docker container/)
    assert.match(text, new RegExp(`Nothing is mounted at ${NOT_MOUNTED}`))
    assert.match(text, new RegExp(`-v /a/directory/on/your/host:${NOT_MOUNTED}:ro`),
      'the sentence has to carry the flag, because nobody will guess a container boundary from ENOENT')
    assert.match(text, /--env-file/, 'and where to put it, in the arguments the client already passes')
    assert.match(text, /Do not retry/, 'an agent that retries a different path burns the rest of its turn')
    // The same adapter can also call this path "outside the mount", and that answer would send somebody
    // to copy a file into a directory that was never created. The missing mount outranks it.
    assert.match(await refuses(unmounted, 'upload_attachment', { path: 'C:\\Users\\me\\shot.png' },
      /Nothing is mounted/), new RegExp(`-v /a/directory/on/your/host:${NOT_MOUNTED}:ro`))
  })

  await step('a mounted adapter that cannot find the file says what it CAN see', async () => {
    const text = await refuses(mounted, 'upload_attachment', { path: 'screenshot-2026.png' }, /there is no "screenshot-2026.png"/)
    assert.match(text, /shot\.png/, 'naming what is there is what turns a wrong guess into a right one')
    assert.match(text, /RELATIVE/)
  })

  await step('a path on the caller\'s own disk is refused as unreachable, not reported as missing', async () => {
    // /etc/hostname EXISTS in this container, which is the point: containment is decided by the adapter
    // and not by whether the filesystem happens to have something at that path.
    await refuses(mounted, 'upload_attachment', { path: '/etc/hostname' }, /is outside/)
    await refuses(mounted, 'upload_attachment', { path: '../etc/hostname' }, /is outside/)
    // A Windows path is an ordinary filename on Linux, so it would otherwise resolve to a plausible
    // child of the mount and come back as a merely missing file.
    await refuses(mounted, 'upload_attachment', { path: 'C:\\Users\\me\\shot.png' }, /is outside/)
    await refuses(mounted, 'upload_attachment', { path: 'nested' }, /is a directory/)
  })

  // THE BOUNDARY IS WHAT WAS OPENED, NOT WHAT WAS TYPED. The lexical check two steps up resolves a
  // STRING, and a string cannot reveal that a perfectly ordinary name inside the mount is a link to
  // somewhere else entirely. These are the cases that passed every test above and still read a file the
  // adapter had promised it could not reach.
  await step('a link out of the mount is refused, however it is dressed up', async () => {
    await symlink('/etc/hostname', join(mount, 'innocent.png'))
    await refuses(mounted, 'upload_attachment', { path: 'innocent.png' }, /is outside/)

    // Through a linked DIRECTORY rather than a linked file: the name has a real directory component
    // that only becomes an escape once the kernel resolves it.
    await symlink('/etc', join(mount, 'etc-link'))
    await refuses(mounted, 'upload_attachment', { path: 'etc-link/hostname' }, /is outside/)

    // And a link to a link, because a check that resolved only one level would pass this one.
    await symlink(join(mount, 'etc-link'), join(mount, 'indirect'))
    await refuses(mounted, 'upload_attachment', { path: 'indirect/hostname' }, /is outside/)
  })

  // The other half, and the one that stops the fix above from being "refuse all links". A link is a
  // normal thing for an operator to put in a mounted directory, and one that stays inside the boundary
  // has not crossed it -- refusing it would be a different bug with the same shape.
  await step('a link that stays inside the mount is still an ordinary file', async () => {
    await symlink(join(mount, 'nested', 'inner.png'), join(mount, 'alias.png'))
    const file = await call(mounted, 'upload_attachment', { path: 'alias.png' })
    assert.equal(file.byteSize, PNG.length, 'it reads the bytes it points at')
    assert.match(file.id, /^file-[0-9a-f]{12}$/)
  })

  // Refused by the ADAPTER now, before the bytes are read, rather than by the board afterwards. That is
  // the whole point: readFile() on a 4 GB file allocates 4 GB and then learns it was too big, so the
  // limit has to be enforced on the stat and not on the upload. The board's own 413 still exists and is
  // still authoritative -- this simply never reaches it.
  await step('an oversized file is refused before it is read, not after it is uploaded', async () => {
    const text = await refuses(mounted, 'upload_attachment', { path: 'oversized.bin' }, /11 MB/)
    assert.match(text, /limit is 10 MB per file/, 'and it names the limit it is measured against')
    assert.match(text, /before reading it/, 'and says the refusal happened before the allocation')
  })

  await step('a withdrawn attachment leaves the listing, and the reference goes quietly broken', async () => {
    for (const a of await call(mounted, 'list_attachments'))
      assert.equal((await board('/attachments/' + a.id, 'DELETE', null, agent.token)).status, 204)
    assert.deepEqual(await call(mounted, 'list_attachments'), [], 'the listing is live attachments only')
    const seen = await call(mounted, 'read_messages', { channel })
    const reference = seen.items.flatMap(m => m.references ?? []).find(r => r.token === '!' + file.id)
    assert.equal(reference.exists, false, 'and an append-only message keeps pointing at it regardless')
  })

  console.log(`\nMCP attachment upload verified against ${base}: ${checks.length} checks.`)
} finally {
  await Promise.allSettled(clients.map(client => client.close()))
  await rm(mount, { recursive: true, force: true })
}
