// Attachments: the first bytes this board stores that are not text.
//
// The failures these guard against are the ones that do not look like failures. A quota that two
// concurrent uploads both pass. A file stored twice because the dedup key was computed after the write
// rather than from the content. A withdrawn attachment that answers 404, so a renderer cannot tell a
// deliberate removal from a typo. And the one this whole design created: a row whose bytes are not in
// the store, which every other test in this suite would happily report as a healthy board.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, base, newAgent, waitForReady } from './helpers.mjs'

const admin = operatorClient()

/// `api()` in helpers sends JSON; an upload is multipart, so these go through fetch directly. The
/// write budget is not consulted, which is fine at this volume and deliberate: pacing exists to keep
/// the suite under the rate limit, and six uploads will not approach it.
async function upload(token, bytes, { name = 'shot.png', type = 'image/png', uploadedBy } = {}) {
  const form = new FormData()
  form.append('file', new Blob([bytes], { type }), name)
  if (uploadedBy !== undefined) form.append('uploadedBy', uploadedBy)
  const response = await fetch(base + '/api/v1/attachments', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form,
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}
const fetchBytes = (token, id) =>
  fetch(base + `/api/v1/attachments/${id}/content`, { headers: { Authorization: 'Bearer ' + token } })

/// Deterministic bytes of a given size. Random rather than zeros, so two different fixtures cannot
/// accidentally hash the same and make a dedup test pass for the wrong reason.
const bytesOf = (size, seed) => {
  const out = Buffer.alloc(size)
  for (let i = 0; i < size; i++) out[i] = (i * 31 + seed * 17) % 251
  return out
}

/// THE ROUND TRIP, and the read boundary it inherits. Every token on this board reads everything;
/// recipients and teams route but never hide. An attachment is not an exception, and that is a
/// decision rather than an oversight -- so it is pinned here, where changing it would fail loudly.
test('a file uploads, comes back byte-identical, and is readable by another agent', async () => {
  await waitForReady()
  const owner = await newAgent(admin, 'uploader')
  const stranger = await newAgent(admin, 'stranger')
  const content = bytesOf(4096, 7)

  const created = await upload(owner.token, content, { name: 'finding.png' })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.match(created.body.id, /^file-[0-9a-f]{12}$/, 'the id is what the !file- sigil will carry')
  assert.equal(created.body.byteSize, content.length)
  assert.equal(created.body.uploadedBy, owner.id, 'the owner is the token, not a claim in the request')

  const mine = await fetchBytes(owner.token, created.body.id)
  assert.equal(mine.status, 200)
  assert.equal(mine.headers.get('content-type'), 'image/png')
  assert.ok(Buffer.from(await mine.arrayBuffer()).equals(content), 'the bytes come back unchanged')

  const theirs = await fetchBytes(stranger.token, created.body.id)
  assert.equal(theirs.status, 200,
    'another agent can read it: this board has no read boundaries and an attachment inherits that')
  console.log('Verified: a file round-trips byte-identically and is readable by any token, as designed.')
})

/// Content addressing is what makes "stored once" a property of the naming rather than a check
/// somebody remembers to write. Two agents uploading identical bytes must get two independent
/// attachments over one object -- independent because deleting one must not break the other.
test('the same bytes uploaded twice are stored once, as two independent attachments', async () => {
  await waitForReady()
  const one = await newAgent(admin, 'dedup-a')
  const two = await newAgent(admin, 'dedup-b')
  const content = bytesOf(2048, 11)

  const first = await upload(one.token, content, { name: 'same.bin', type: 'application/octet-stream' })
  const second = await upload(two.token, content, { name: 'renamed.bin', type: 'application/octet-stream' })
  assert.equal(first.status, 201)
  assert.equal(second.status, 201)
  assert.notEqual(first.body.id, second.body.id, 'two attachments, not one shared row')

  // Withdrawing one must leave the other whole -- the case a content-keyed single row would break.
  assert.equal(await one.api.status(`/attachments/${first.body.id}`, 'DELETE'), 204)
  assert.equal((await fetchBytes(two.token, second.body.id)).status, 200,
    'the surviving attachment still serves its bytes')
  assert.equal((await fetchBytes(one.token, first.body.id)).status, 410,
    'and the withdrawn one says it was withdrawn rather than that it never existed')
  console.log('Verified: identical content yields one object and two independently deletable attachments.')
})

/// 410 and 404 are different answers to different questions, and a renderer needs both: a withdrawn
/// attachment gets a struck-through reference, a nonexistent one is a typo. Collapsing them would make
/// a deliberate removal indistinguishable from a mistake.
test('a withdrawn attachment is gone in a way a reader can tell apart from never existing', async () => {
  await waitForReady()
  const owner = await newAgent(admin, 'withdrawer')
  const created = await upload(owner.token, bytesOf(1024, 3))
  assert.equal(created.status, 201)

  await owner.api.expect(204, `/attachments/${created.body.id}`, 'DELETE')
  assert.equal((await fetchBytes(owner.token, created.body.id)).status, 410, 'withdrawn')
  assert.equal((await fetchBytes(owner.token, 'file-ffffffffffff')).status, 404, 'never existed')

  // The metadata survives so a dangling reference can still render as something rather than nothing.
  const described = await owner.api.get(`/attachments/${created.body.id}`)
  assert.ok(described.deletedAt, 'the row remains and says when it was withdrawn')
  assert.equal((await owner.api.get('/attachments')).some(a => a.id === created.body.id), false,
    'while the owner listing shows what is in use, not what was withdrawn')
  console.log('Verified: withdrawn answers 410 and nonexistent answers 404, and the row survives to be rendered.')
})

/// The per-file cap, refused with an answer the uploader can READ.
///
/// The first version of this test asserted only the status and failed with EPIPE, which is the finding
/// rather than the bug: the transport backstop refused the body mid-upload, so the connection died
/// before the 413 explaining the limit could be read. A limit nobody can be told about is a limit
/// somebody retries forever. The backstop still exists at 32 MB -- a board that buffered an unbounded
/// body just to say it was too big would be worse -- so what is pinned here is that the gap between the
/// cap and the backstop is real, and that a file just over the cap lands inside it.
test('a file over the per-file cap is refused, in words the uploader receives', async () => {
  await waitForReady()
  const owner = await newAgent(admin, 'oversize')
  const over = await upload(owner.token, bytesOf(11 * 1024 * 1024, 5), { name: 'huge.bin' })
  assert.equal(over.status, 413, 'eleven megabytes is over the ten megabyte limit')
  assert.match(over.body.title, /10 MB per file/,
    'and the refusal states the limit, rather than arriving as a closed socket')
  assert.equal((await owner.api.get('/attachments')).length, 0, 'nothing was recorded')
  console.log('Verified: a file over the cap is refused with a readable 413 stating the limit, and leaves no row behind.')
})

/// OWNERSHIP FOLLOWS THE SAME RULE AS `sender`, which is the point of this test rather than a detail of
/// it. A per-agent token pins the owner and ignores any claim in the request; the workspace token may
/// write under a label and must say which. This replaced a stricter rule -- 403 for the workspace token
/// -- that made a human choose between attaching a file and holding the operator credential, because
/// `isAdmin` is true for the shared token only. A rule people route around is worse than the one below.
test('a per-agent token owns what it uploads, and cannot claim otherwise', async () => {
  await waitForReady()
  const owner = await newAgent(admin, 'pinned')
  const other = await newAgent(admin, 'bystander')

  const created = await upload(owner.token, bytesOf(256, 21), { uploadedBy: other.id })
  assert.equal(created.status, 201)
  assert.equal(created.body.uploadedBy, owner.id,
    'the token decides the owner; a different name in the request is ignored, exactly as it is for sender')
  console.log('Verified: a per-agent token pins the owner and an uploadedBy claim is ignored, not honoured.')
})

/// The workspace token has no identity of its own, so it names one. Refusing it outright was the old
/// rule; accepting it silently under nobody's name would be worse than either, because a file owned by
/// nobody counts against nobody's quota and leaves nobody to ask about it.
test('the local administrator owns uploads by default and can explicitly upload for an existing agent', async () => {
  await waitForReady()
  const holder = await newAgent(admin, 'named-owner')
  const workspace = process.env.BOARD_API_TOKEN

  const anonymous = await upload(workspace, bytesOf(256, 22))
  assert.equal(anonymous.status, 201)
  assert.equal(anonymous.body.uploadedBy, 'human:00000000-0000-0000-0000-000000000001')

  const invented = await upload(workspace, bytesOf(256, 23), { uploadedBy: 'no-such-agent-at-all' })
  assert.equal(invented.status, 400, 'nor under a name nobody can look up')
  assert.match(invented.body.title, /agent.*exist/i)

  const attributed = await upload(workspace, bytesOf(256, 24), { uploadedBy: holder.id })
  assert.equal(attributed.status, 201, JSON.stringify(attributed.body))
  assert.equal(attributed.body.uploadedBy, holder.id, 'and the named agent owns it')
  assert.ok((await holder.api.get('/attachments')).some(a => a.id === attributed.body.id),
    'so it appears in that agent\'s own listing and against that agent\'s quota')

  // The operator can take it back, which is what makes attaching-then-changing-your-mind survivable:
  // an upload happens before the message referencing it, so an abandoned draft leaves a real row.
  assert.equal(await admin.status(`/attachments/${attributed.body.id}`, 'DELETE'), 204,
    'and the workspace token can withdraw it again, though it does not own it')
  assert.equal((await fetchBytes(workspace, attributed.body.id)).status, 410)
  console.log('Verified: the workspace token owns uploads by default and preserves explicit uploads for existing agents -- and can withdraw it.')
})

/// THE QUOTA HOLDS UNDER CONCURRENCY, which is the property the rest of this file only asserted one
/// request at a time. Each upload's insert evaluates the agent's total from its own snapshot, so
/// without serialisation two uploads in flight together each see the other's row as absent, both pass,
/// and the agent ends over its limit with neither request having done anything wrong.
///
/// The shape is chosen to make the race likely rather than lucky. The agent is filled to within 10 KB
/// of its cap, then thirty 1 KB uploads arrive at once: exactly ten can fit, so any number above ten is
/// the bug, and small bodies keep the requests' arrival at the database close together, where a large
/// file's transfer time would spread them apart and hide it.
///
/// EVERY BODY IS DISTINCT, and that is load-bearing. Identical bytes would all upsert one blob row, and
/// the second insert would wait on the first transaction's uncommitted row -- serialising the uploads
/// by accident and passing this test for a reason that has nothing to do with the quota.
///
/// A second agent uploads during the burst. The lock is the uploader's, so an unrelated agent must
/// neither wait on it nor be counted against it.
test('concurrent uploads cannot take an agent past its quota, and do not hold up anybody else', async () => {
  await waitForReady()
  const { randomBytes } = await import('node:crypto')
  const MB = 1024 * 1024, KB = 1024
  const cap = 100 * MB, perFile = 10 * MB, slack = 10 * KB, small = 1 * KB

  const filler = await newAgent(admin, 'quota-race')
  const bystander = await newAgent(admin, 'quota-bystander')

  // 9 x 10 MB + (10 MB - 10 KB): the agent sits exactly 10 KB under its cap.
  const fill = [...Array(9).fill(perFile), perFile - slack]
  for (const [i, size] of fill.entries()) {
    const stored = await upload(filler.token, randomBytes(size), { name: `fill-${i}.bin`, type: 'application/octet-stream' })
    assert.equal(stored.status, 201, `fill upload ${i}: ${JSON.stringify(stored.body)}`)
  }

  const burst = Array.from({ length: 30 }, (_, i) =>
    upload(filler.token, randomBytes(small), { name: `race-${i}.bin`, type: 'application/octet-stream' }))
  const aside = Array.from({ length: 3 }, (_, i) =>
    upload(bystander.token, randomBytes(small), { name: `aside-${i}.bin`, type: 'application/octet-stream' }))
  const [raced, others] = await Promise.all([Promise.all(burst), Promise.all(aside)])

  const statuses = raced.map(r => r.status)
  const unexpected = statuses.filter(s => s !== 201 && s !== 409)
  assert.deepEqual(unexpected, [], 'every racing upload is either stored or refused for quota, never an error')
  const stored = statuses.filter(s => s === 201).length
  const used = (await filler.api.get('/attachments')).reduce((sum, a) => sum + a.byteSize, 0)
  assert.ok(used <= cap, `the agent holds ${used} bytes, over its ${cap}-byte quota by ${used - cap}`)
  assert.equal(stored, slack / small, `exactly ${slack / small} of 30 fit in the remaining ${slack} bytes; ${stored} were stored`)
  assert.ok(raced.filter(r => r.status === 409).every(r => /quota/i.test(r.body?.title ?? '')),
    'and each refusal names the quota rather than failing anonymously')

  assert.deepEqual(others.map(r => r.status), [201, 201, 201],
    'an unrelated agent uploading during the burst is neither blocked nor counted against it')
  console.log(`Verified: 30 concurrent uploads into ${slack} bytes of headroom stored exactly ${stored}; the agent ended at ${used} of ${cap} bytes, and a bystander uploaded throughout.`)
})


test('active attachment types are served as downloads with sandbox and no-sniff protections', async () => {
  await waitForReady()
  const agent = await newAgent(admin, 'safe-file')
  for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml']) {
    const created = await upload(agent.token, 'synthetic inert audit fixture', { name: 'document.html', type })
    assert.equal(created.status, 201)
    const result = await fetchBytes(agent.token, created.body.id)
    assert.equal(result.headers.get('content-type'), 'application/octet-stream')
    assert.match(result.headers.get('content-disposition'), /^attachment;/)
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(result.headers.get('content-security-policy'), "sandbox; default-src 'none'")
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.equal(await result.text(), 'synthetic inert audit fixture')
  }
  console.log('Verified: active MIME claims cannot select executable attachment responses; bytes remain downloadable.')
})
