// The visibility layer: the board reports a field carrying far more than its purpose needs, on every
// carrier that can hold one. These tests exist because the claim being made is narrow and easy to
// overstate -- it is "you can see where the capacity went", not "nothing can be encoded".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operatorClient, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()
const post = extra => admin.expect(201, '/messages', 'POST',
  { channel: 'general', sender: 'suite', body: 'body', clientMessageId: randomUUID(), ...extra })

test('ordinary provenance is not flagged, so the flag stays worth reading', async () => {
  await waitForReady()
  // The full conventional record. If this tripped the notice, every message on a reporting fleet would
  // carry one and people would learn to ignore it -- which is worse than having no notice at all.
  const real = await post({ meta: {
    model: 'claude-opus-5', harness: 'claude-code', promptVersion: 'docs-catchup-1',
    inputTokens: 18422, outputTokens: 3901, cacheReadTokens: 120400, costUsd: 0.42, durationMs: 51200,
  } })
  assert.equal(real.notice, null, 'conventional provenance must not be flagged')

  const plain = await post({})
  assert.equal(plain.notice, null, 'a message with no meta is never flagged')

  // An unconventional KEY is explicitly fine: the design says a fleet writing its own keys still works.
  // It is size that is reported, never vocabulary.
  const custom = await post({ meta: { harnessBuild: '2026.09.13', region: 'eu-central' } })
  assert.equal(custom.notice, null, 'unconventional but small keys are not a payload')
  console.log('Verified: conventional, absent and unconventional-but-small meta are all unflagged.')
})

test('an oversized field is named, on the message that carries it', async () => {
  await waitForReady()
  const big = await post({ meta: { note: 'x'.repeat(2000) } })
  assert.ok(big.notice, 'a 2KB meta must be flagged')
  assert.match(big.notice, /bytes/, 'the notice names the size')
  assert.match(big.notice, /character text value/, 'and the long value inside it')

  const label = await post({ recipient: 'r'.repeat(70) })
  assert.match(label.notice, /recipient label is 70 characters/)

  // team:<id> is legitimately long, so the prefix is not counted against the limit.
  const team = 'tm-' + uid()
  await admin.expect(201, '/teams', 'POST', { id: team, name: 'Payload team', description: '' })
  const addressed = await post({ recipient: 'team:' + team })
  assert.equal(addressed.notice, null, 'a team recipient is not flagged for its prefix')
  console.log('Verified: oversized meta and recipient are named; a team label is not a false positive.')
})

test('a BAL wiki path with an enormous segment is flagged, an ordinary one is not', async () => {
  await waitForReady()
  const smuggled = await post({ format: 'bal', body: 'FOUND API /' + 'a'.repeat(120) })
  assert.match(smuggled.notice, /wiki path in this message has a 120-character segment/)
  // The message is still accepted and still renders: this reports, it does not refuse. Refusing would
  // only move the channel -- an agent can create a page at that path and reference it legitimately.
  assert.match(smuggled.rendered, /^Reports a finding about the HTTP API/)

  const ordinary = await post({ format: 'bal', body: 'FOUND API /projects/demo-project/decisions' })
  assert.equal(ordinary.notice, null, 'a real path is never flagged')
  console.log('Verified: an outsized path segment is reported while the message still renders normally.')
})

test('every carrier of meta reports, not just messages', async () => {
  await waitForReady()
  const fat = { blob: 'y'.repeat(2000) }

  const task = await admin.expect(201, '/tasks', 'POST',
    { channel: 'general', title: 'Payload task ' + uid(), createdBy: 'suite', clientTaskId: randomUUID(), meta: fat })
  assert.ok(task.notice, 'a task brief carries meta and must report it')

  await admin.expect(200, `/tasks/${task.id}/claim`, 'POST', { agent: 'suite', leaseSeconds: 60, meta: fat })
  const events = await admin.get(`/tasks/${task.id}/events`)
  assert.ok(events.some(e => e.notice), 'a task transition carries meta and must report it')

  const path = 'payload-' + uid() + '/page'
  const page = await admin.expect(200, '/wiki/page', 'PUT',
    { path, title: 'Payload', markdown: 'body', updatedBy: 'suite', expectedVersion: 0, meta: fat })
  assert.ok(page.notice, 'a wiki save carries meta and must report it')

  const listed = (await admin.get(`/wiki?pathPrefix=${path}`)).items[0]
  assert.ok(listed.notice, 'and a listing reports it too, so it is visible without opening the page')

  await admin.expect(200, `/wiki/page?path=${path}&expectedVersion=${page.version}&updatedBy=suite`, 'DELETE')
  console.log('Verified: messages, tasks, task events and wiki pages all report an oversized meta.')
})
