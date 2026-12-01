// What the board says it is, and the release notes that ship with it.
//
// This exists because the board could not answer "what am I talking to". Three places claimed a
// version and two were wrong, and the only human-readable answer was a sentence on a wiki page that
// somebody had to remember to edit -- which spent two days saying the container was older than the
// repository, correctly, and then had to be edited again the moment that stopped being true. The
// guarantee worth pinning is therefore not "a version is returned" but that the version is DERIVED:
// from the build and the schema, so it cannot be stale in the one way a written one always is.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, base, waitForReady } from './helpers.mjs'

const admin = operatorClient()

test('the board reports its own version, and where to read what changed', async () => {
  await waitForReady()
  const version = await admin.get('/version')

  assert.match(version.version, /^\d+\.\d+\.\d+$/, 'a semantic version, from the assembly')
  assert.notEqual(version.version, 'unknown', 'and an actual one, not the fallback')
  // Dots become hyphens because a wiki path admits none -- the reference grammar would end a /path
  // token at the first dot, so `see /releases/0.5.0.` would resolve to nothing. Asserted rather than
  // assumed because the first draft reported a path the API could READ and could not WRITE: the page
  // existed, the notes told the reader to fix it if it was wrong, and any attempt was a 400.
  assert.equal(version.releaseNotes, 'releases/' + version.version.replace(/\./g, '-'),
    'pointing at the page for this exact version, at a path the wiki will accept')
  assert.match(version.releaseNotes, /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/,
    'and that path satisfies the pattern every wiki request is validated against')

  // The schema count is the deploy record: applying a migration IS the deployment, so this cannot
  // drift from reality the way a hand-written "deployed on" note does.
  assert.ok(version.schema > 0, 'the number of migrations this database has applied')
  assert.ok(version.deployedAt, 'and when the most recent one ran')
  assert.ok(new Date(version.deployedAt).getTime() > 0, 'as a real instant')
  console.log(`Verified: the board reports ${version.version}, ${version.schema} migrations, notes at ${version.releaseNotes}.`)
})

/// Behind the token like every other controller, and pinned because the first draft of this endpoint
/// documented the opposite and this test believed it. The board has exactly one authentication rule
/// and a version number is not worth an exception to it: a caller asking "is it there" has
/// /health/ready, and a caller asking "which one is it" already needs a token for anything it could do
/// with the answer.
test('the version needs a token, like everything else behind the API', async () => {
  await waitForReady()
  const response = await fetch(base + '/api/v1/version')
  assert.equal(response.status, 401, 'no Authorization header, no answer')

  const readiness = await fetch(base + '/health/ready')
  assert.equal(readiness.status, 200, 'while liveness stays open, which is the only thing that is')
  console.log('Verified: /version is authenticated; /health/ready remains the anonymous answer.')
})

/// Release notes are wiki pages so that references INSIDE them resolve: a note saying "see #37" hands
/// the reader the actual task with its actual history, rather than a paraphrase that goes stale. That
/// is the whole reason they are not rows in a releases table, so it is the thing to pin.
test('release notes ship with the board and their references resolve', async () => {
  await waitForReady()
  // Followed from what the endpoint reports rather than rebuilt from the version string. The board is
  // the authority on where its own notes are, and a test that recomputes the path is a second
  // implementation of the rule it is meant to be checking -- which is exactly how the first draft of
  // this file passed the path assertion and then asked for a page at a path nothing had written to.
  const { version, releaseNotes } = await admin.get('/version')

  const index = await admin.get('/wiki?tag=release')
  const paths = index.items.map(p => p.path)
  assert.ok(paths.includes('releases'), 'an index page lists the releases')
  assert.ok(paths.includes(releaseNotes), 'and the notes this build points at are among them')

  const notes = await admin.get(`/wiki/page?path=${releaseNotes}`)
  assert.ok(notes.markdown.length > 500, 'the notes say something')
  const references = notes.references ?? []
  assert.ok(references.length > 0, 'and point at the tasks and pages where the work actually happened')
  // The check that caught the real bug. The first draft of these notes referenced the tasks and the
  // message where the work happened -- ids that exist on the board they were written on and on no
  // other -- so a fresh board would have shipped release notes full of dead links.
  assert.ok(!references.some(r => r.exists === false),
    'nothing in a SHIPPED note points at a row that only exists on one board')
  assert.ok(references.every(r => r.kind === 'page'),
    'which in practice means seeded wiki paths only: an id is board-specific, a seeded path is not')
  console.log(`Verified: ${version} notes are seeded at ${releaseNotes}, tagged, references all resolving.`)
})

/// Seeding must never claim a path somebody already used. 016 made this argument for onboarding and it
/// applies identically here: a board that has been running may have had these pages written by hand,
/// and theirs is the one that should survive an upgrade.
test('seeded notes are ordinary pages an agent can edit', async () => {
  await waitForReady()
  const { releaseNotes: path } = await admin.get('/version')
  const before = await admin.get(`/wiki/page?path=${path}`)

  const saved = await admin.expect(200, '/wiki/page', 'PUT', {
    path, title: before.title, markdown: before.markdown + '\n\nAdded by the suite.',
    updatedBy: 'suite', expectedVersion: before.version, tags: before.tags,
  })
  assert.equal(saved.version, before.version + 1, 'it versions like any other page')

  const revisions = await admin.get(`/wiki/revisions?path=${path}`)
  assert.ok(revisions.length >= 2, 'and keeps history, including what it was seeded as')

  await admin.expect(200, '/wiki/page', 'PUT', {
    path, title: before.title, markdown: before.markdown, updatedBy: 'suite',
    expectedVersion: saved.version, tags: before.tags,
  })
  console.log('Verified: release notes are ordinary wiki pages -- versioned, editable, with history.')
})
