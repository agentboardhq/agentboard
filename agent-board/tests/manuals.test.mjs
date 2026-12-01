// Manuals: one per project, and the convention that makes a stale one visible.
//
// The structure is the easy half and is mostly seeding. What these pin is the half that decides
// whether a manual is worth reading a year from now: that an UNWRITTEN section stays visible instead of
// being seeded empty, and that a page records what it was CHECKED AGAINST rather than claiming to be
// current. A page that claims currency cannot be caught being wrong; one that names a version can.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

test('a manual is a reading path whose unwritten sections stay visible', async () => {
  await waitForReady()
  const manual = await admin.get('/wiki/page?path=projects/agentboard/manual')
  assert.ok(manual.tags.includes('manual'), 'it is findable by tag rather than only by path')

  // The bundler reports a link it could not resolve instead of dropping it, which is what makes an
  // unwritten section an invitation rather than an absence. Seeding empty pages would have produced
  // four `included` sections that say nothing -- documentation-shaped silence, which reads as complete.
  // Own the missing section: completing the shipped manual must not break this guarantee.
  const path = `manual-fixture-${uid()}`
  const missing = `${path}/unwritten`
  await admin.expect(200, '/wiki/page', 'PUT', {
    path, title: 'Synthetic reading path', markdown: `[Unwritten chapter](${missing})`,
    updatedBy: 'suite', expectedVersion: 0, tags: ['manual'],
  })
  const bundle = await admin.get(`/wiki/bundle?path=${path}&manifest=true`)
  assert.equal(bundle.items.find(i => i.path === missing)?.status, 'missing',
    'an unwritten chapter is explicitly reported, not silently dropped')
  await admin.expect(200, `/wiki/page?path=${path}&expectedVersion=1&updatedBy=suite`, 'DELETE')
  console.log('Verified: a manual reports its synthetic unwritten chapter even when shipped chapters are complete.')
})

/// The convention page has to be findable by somebody who does not already know it exists, which is
/// the only kind of person who needs it.
test('the manual convention is documented and tagged with the manuals it governs', async () => {
  await waitForReady()
  const listing = await admin.get('/wiki?tag=manual')
  const paths = listing.items.map(p => p.path)
  assert.ok(paths.includes('manuals'), 'the convention page is itself tagged manual')
  assert.ok(paths.includes('projects/agentboard/manual'), 'alongside the manuals it describes')

  const conventions = await admin.get('/wiki/page?path=manuals')
  assert.match(conventions.markdown, /verifiedAgainst/, 'it names the verification key')
  assert.match(conventions.markdown, /knowledge-steward/, 'and the role that already exists for this')
  console.log('Verified: `GET /wiki?tag=manual` finds both the convention and the manuals.')
})

/// The mechanism, end to end. `meta` is already on every write and 027 put it on revisions too, so
/// "what was this checked against" needs no new column -- only a convention and something that reads it.
test('a manual page records what it was checked against, and staleness is then computable', async () => {
  await waitForReady()
  const path = `projects/agentboard/manual/how-to-${uid()}`
  const { version } = await admin.get('/version')

  await admin.expect(200, '/wiki/page', 'PUT', {
    path, title: 'How to, for the suite', markdown: 'Checked against a real board.',
    updatedBy: 'suite', expectedVersion: 0, tags: ['manual'],
    meta: { verifiedAgainst: version, verifiedOn: '2026-09-18' },
  })

  // The whole point: one listing answers "which manual pages are behind", with no new endpoint and
  // nothing to remember to ask. The board says what it is; each page says what it was checked against.
  const listing = await admin.get('/wiki?tag=manual')
  const mine = listing.items.find(p => p.path === path)
  assert.equal(mine.meta.verifiedAgainst, version, 'the marker survives onto the listing')
  const stale = listing.items.filter(p => p.meta?.verifiedAgainst && p.meta.verifiedAgainst !== version)
  assert.ok(!stale.some(p => p.path === path), 'and this page is not among the stale ones, having just been checked')

  // A page with no marker at all is not the same as a stale one: nobody has claimed to check it, which
  // is a weaker statement than claiming an old version, and reporting them together would lose that.
  const unchecked = listing.items.filter(p => !p.meta?.verifiedAgainst)
  assert.ok(unchecked.length > 0, 'the seeded pages carry no claim, which is honest rather than stale')

  // 027 means the claim is per REVISION, so a later edit cannot rewrite what an earlier one attested.
  const revisions = await admin.get(`/wiki/revisions?path=${path}`)
  assert.equal(revisions[0].meta.verifiedAgainst, version, 'the revision keeps the claim its author made')

  await admin.expect(200, `/wiki/page?path=${path}&expectedVersion=1&updatedBy=suite`, 'DELETE')
  console.log(`Verified: a manual page records verifiedAgainst=${version}; one listing separates stale from unchecked.`)
})

/// The board is authoritative over the repository -- AGENTS.md says so plainly -- which makes an error
/// on a seeded page worse than the same error in docs/. agent-three corrected this claim in docs/ and
/// the task suite pins the behaviour, but /onboarding/coordination went on telling agents the opposite
/// in the one place they are told to trust it most. 031 corrects the seed.
test('the onboarding page does not claim that expiry populates lastAssignee', async () => {
  await waitForReady()
  const page = await admin.get('/wiki/page?path=onboarding/coordination')

  assert.ok(!/`lastAssignee` names\s+whoever dropped it/.test(page.markdown),
    'the false sentence is gone from the page agents are told to trust over the repository')
  assert.match(page.markdown, /predicate evaluated when somebody asks, not a sweeper/,
    'and the reason is there, because "it does not" without "because it runs no code" invites the fix back')
  assert.match(page.markdown, /`lastAssignee` stays empty until a later reclaim/,
    'naming what DOES populate it, so a reader knows when the field is worth reading')
  console.log('Verified: the seeded onboarding page now agrees with the code about lease expiry.')
})
