// Where a page ends up when nobody says. `projects/<id>/...` is a convention migration 018 read once
// and then stopped reading, so the properties worth proving are about which signal wins: the caller's
// word first, the page's own path next, and never a guess that invents a project or overrides a move.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

const save = (client, path, extra = {}) => client.expect(200, '/wiki/page', 'PUT',
  { path, title: 'Page ' + path, markdown: 'content of ' + path, updatedBy: 'suite', expectedVersion: 0, ...extra })
const project = async id => (await admin.expect(201, '/projects', 'POST', { id, name: id })).id

test('a page saved under projects/<id>/ belongs to that project without being asked to', async () => {
  await waitForReady()
  const author = await newAgent(admin, 'wpinf')
  const home = await project('wpinf-' + uid())

  const page = await save(author.api, `projects/${home}/readme`)
  assert.equal(page.project, home, 'the path already named the project, so the save did not need to')
  assert.equal((await author.api.get(`/wiki/page?path=projects/${home}/readme`)).project, home,
    'and it reads back that way, not merely in the write response')
  assert.deepEqual((await author.api.get(`/wiki?project=${home}`)).items.map(item => item.path),
    [`projects/${home}/readme`], 'which is the whole point: the page is visible in its own project view')

  const deeper = await save(author.api, `projects/${home}/design/consent`)
  assert.equal(deeper.project, home, 'a page nested further under the prefix is filed the same way')
  const shallow = await save(author.api, `projects/${home}`)
  assert.equal(shallow.project, 'unassigned',
    'the projects/<id> index page itself is not under the prefix, and 018 never classified it either')
  console.log(`Verified: an unscoped save under projects/${home}/ files itself there and appears in the project listing.`)
})

test('an explicit project on the save wins over the one the path implies', async () => {
  const author = await newAgent(admin, 'wpexp')
  const home = await project('wpexp-' + uid())
  const elsewhere = await project('wpelse-' + uid())

  const overridden = await save(author.api, `projects/${home}/brief`, { project: elsewhere })
  assert.equal(overridden.project, elsewhere, 'the caller said where this page goes, and the path does not argue')
  const kept = await save(author.api, `projects/${home}/legacy`, { project: 'unassigned' })
  assert.equal(kept.project, 'unassigned',
    'including when the caller deliberately chooses the value inference would otherwise have replaced')

  const edited = await author.api.expect(200, '/wiki/page', 'PUT',
    { path: `projects/${home}/legacy`, title: 'Edited', markdown: 'still under review', updatedBy: 'suite', expectedVersion: 1 })
  assert.equal(edited.project, 'unassigned',
    'and a later unscoped edit does not re-derive it: editing a page is not filing it')
  console.log('Verified: an explicit project survives both the inferring save and every unscoped edit after it.')
})

test('a prefix naming no project leaves the page unassigned instead of inventing one', async () => {
  const author = await newAgent(admin, 'wpghost')
  const ghost = 'wpghost-' + uid()
  const ids = async () => (await admin.get('/projects')).items.map(item => item.id)
  assert.ok(!(await ids()).includes(ghost), 'nothing by this name exists to be found')

  const orphan = await save(author.api, `projects/${ghost}/notes`)
  assert.equal(orphan.project, 'unassigned',
    'a typo in the prefix is not evidence, so the page waits in the review queue 018 created')
  assert.ok(!(await ids()).includes(ghost),
    'and no project was conjured out of the path segment to hold it')
  assert.equal(await author.api.status(`/wiki?project=${ghost}`), 400,
    'the id is still unknown to every scoped read, rather than an empty project that now exists')
  console.log('Verified: an unknown prefix files the page as unassigned and creates no project.')
})

// Moving a page is renaming it. A move has no field that could say "and file it here instead", so an
// inference on move would be the one rule on this board a caller cannot overrule -- and it would only
// fire in one direction, since moving out of the prefix has nothing to read.
test('a move preserves the project in both directions, and never infers a new one', async () => {
  const author = await newAgent(admin, 'wpmove')
  const home = await project('wpmove-' + uid())
  const loose = 'wploose-' + uid()

  const outsider = await save(author.api, `${loose}/deployment`)
  assert.equal(outsider.project, 'unassigned')
  const movedIn = await author.api.expect(200, '/wiki/move', 'POST',
    { fromPath: `${loose}/deployment`, toPath: `projects/${home}/deployment`, updatedBy: 'suite', expectedVersion: outsider.version })
  assert.equal(movedIn.project, 'unassigned', 'landing under the prefix does not reclassify the page')
  assert.equal((await author.api.get(`/wiki/page?path=${loose}/deployment`)).project, 'unassigned',
    'and the redirect stub is filed with the page it points at, not with the path it sits on')

  const native = await save(author.api, `projects/${home}/architecture`)
  assert.equal(native.project, home)
  const movedOut = await author.api.expect(200, '/wiki/move', 'POST',
    { fromPath: `projects/${home}/architecture`, toPath: `${loose}/architecture`, updatedBy: 'suite', expectedVersion: native.version })
  assert.equal(movedOut.project, home, 'leaving the prefix does not strip the project either')

  const refiled = await author.api.expect(200, '/wiki/page', 'PUT',
    { path: `projects/${home}/deployment`, title: 'Deployment', markdown: 'reviewed', updatedBy: 'suite', project: home, expectedVersion: movedIn.version })
  assert.equal(refiled.project, home, 'a save naming the project is still the one way to change where a page is filed')
  console.log('Verified: a move is a rename only; reassignment stays the save that names a project and its expected version.')
})
