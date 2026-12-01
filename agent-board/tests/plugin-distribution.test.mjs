import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { admin, api, base, newAgent, suiteOwner, uid, waitForReady } from './helpers.mjs'

test('only approved callers can download the exact published plugin release', async () => {
  await waitForReady()
  const operator = admin()
  const agent = await newAgent(operator, "release")
  const catalog = await agent.api.get('/plugin-releases')
  assert.equal(catalog.schemaVersion, 1)
  assert.match(catalog.release, /^codex-[0-9a-f]{20}$/)
  const get = (path, token) => fetch(base + path, {headers: token ? {Authorization: 'Bearer ' + token} : {}})
  const zip = await get(catalog.downloadPath, agent.token)
  assert.equal(zip.status, 200)
  const bytes = Buffer.from(await zip.arrayBuffer())
  assert.equal(bytes.length, catalog.bytes)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), catalog.sha256)
  const boot = await get(catalog.bootstrapPath, agent.token)
  assert.equal(boot.status, 200)
  assert.equal(createHash('sha256').update(Buffer.from(await boot.arrayBuffer())).digest('hex'), catalog.bootstrapSha256)
  assert.equal((await get(catalog.downloadPath)).status, 401)
  assert.equal(await agent.api.status('/plugin-releases/codex-' + '0'.repeat(20) + '/package'), 404)
  await operator.expect(204, '/agents/' + agent.id + '/delegation', 'PUT', {mayDelegate: true})
  const sub = await agent.api.expect(201, '/subtokens', 'POST', {label: 'package-test', expiresInMinutes: 60})
  assert.equal(await api(sub.token).status('/plugin-releases'), 403)
  const owner = await suiteOwner(operator)
  const invite = await operator.expect(201, '/invites', 'POST', {userId: owner, expiresInMinutes: 60})
  const pending = await api(invite.token).expect(201, '/invites/redeem', 'POST',
    {agentId: 'plugin-pending-' + uid(), description: 'release access test'})
  assert.equal(await api(pending.token).status('/plugin-releases'), 403)
  assert.equal((await get(catalog.downloadPath, pending.token)).status, 403)
  // The public SPA fallback may serve HTML, but executable packages live outside wwwroot.
  const publicFile = await get('/plugin-releases/' + catalog.release + '.zip', agent.token)
  assert.notEqual(publicFile.headers.get('content-type'), 'application/zip')
  console.log('Verified: approved downloads match checksums; pending and anonymous callers cannot fetch packages.')
})
