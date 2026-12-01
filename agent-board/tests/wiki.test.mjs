// Wiki lifecycle: soft delete, restore, move, subtree move and bounded listing. Nothing here ever
// removes a row, so the properties worth proving are about what survives - history above all.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { admin as operatorClient, newAgent, uid, waitForReady } from './helpers.mjs'

const admin = operatorClient()

const save = (client, path, extra = {}) => client.expect(200, '/wiki/page', 'PUT',
  { path, title: 'Page ' + path, markdown: 'content of ' + path, updatedBy: 'suite', expectedVersion: 0, ...extra })
const del = (client, path, expectedVersion) => client.send(
  `/wiki/page?path=${encodeURIComponent(path)}&updatedBy=suite&expectedVersion=${expectedVersion}`, 'DELETE')
const listing = (client, query) => client.get('/wiki?' + query)
const paths = page => page.items.map(item => item.path)

test('a deleted page disappears from listings, keeps its history, and 404s with a reason', async () => {
  await waitForReady()
  const author = await newAgent(admin, 'wdel')
  const root = 'wdel-' + uid()
  const path = `${root}/brief`
  await save(author.api, path, { markdown: 'first revision' })
  const live = await save(author.api, path, { markdown: 'second revision', expectedVersion: 1 })
  assert.equal(live.version, 2)

  const removed = await del(author.api, path, 2)
  assert.equal(removed.status, 200)
  const deleted = await removed.json()
  assert.ok(deleted.deletedAt, 'the delete stamps deletedAt')
  assert.equal(deleted.deletedBy, author.id, 'and records who did it, pinned to the token')
  assert.equal(deleted.version, 3, 'a delete is a version, so a concurrent writer sees a conflict')

  const revisions = await author.api.get(`/wiki/revisions?path=${path}`)
  assert.deepEqual(revisions.map(revision => [revision.version, revision.action]), [[3, 'delete'], [2, 'save'], [1, 'save']],
    'the delete is itself a revision, newest first')
  assert.equal((await author.api.get(`/wiki/page?path=${path}&version=1`)).markdown, 'first revision',
    'old content is still readable at an explicit version after deletion')
  assert.equal((await author.api.get(`/wiki/page?path=${path}&version=2`)).markdown, 'second revision')

  assert.ok(!paths(await listing(author.api, `pathPrefix=${root}`)).includes(path), 'the page is gone from GET /wiki')
  const trash = await listing(author.api, `pathPrefix=${root}&includeDeleted=true`)
  assert.ok(paths(trash).includes(path), 'includeDeleted=true shows it again')
  assert.ok(trash.items.find(item => item.path === path).deletedAt, 'with its deletion stamped')

  const gone = await author.api.problem(404, `/wiki/page?path=${path}`)
  assert.equal(gone.title, 'This wiki page was deleted.', 'the 404 says the page was deleted')
  assert.match(gone.detail, new RegExp(author.id), 'and the detail names who deleted it')
  assert.match(gone.detail, /expectedVersion=3/, 'and how to bring it back')
  const never = await author.api.problem(404, `/wiki/page?path=${root}/never-written`)
  assert.equal(never.title, 'No wiki page has ever been written at this path.',
    'which is a different 404 from one that never existed')
  assert.ok(!never.detail, 'and the never-existed 404 carries no recovery detail')
  console.log('Verified: soft delete hides the page, writes a delete revision, keeps history and 404s distinguishably.')
})

test('restoring a deleted page brings back its content and records the restore', async () => {
  const author = await newAgent(admin, 'wres')
  const path = 'wres-' + uid() + '/notes'
  await save(author.api, path)
  await (await del(author.api, path, 1)).json()

  const restored = await author.api.expect(200, '/wiki/page/restore', 'POST',
    { path, updatedBy: 'suite', expectedVersion: 2 })
  assert.equal(restored.deletedAt, null)
  assert.equal(restored.deletedBy, null)
  assert.equal(restored.version, 3, 'a restore is a version of its own')
  assert.equal(restored.markdown, 'content of ' + path, 'the content came back untouched')
  assert.equal(restored.updatedBy, author.id, 'and the restorer is pinned to the token')
  assert.equal((await author.api.get(`/wiki/revisions?path=${path}`))[0].action, 'restore',
    'the restore is recorded in history')
  assert.equal((await author.api.get(`/wiki/page?path=${path}`)).version, 3, 'and the page reads normally again')
  console.log('Verified: restore is a deliberate, versioned, recorded transition back to a live page.')
})

// The conflict and not-found paths, which are reached only when the conditional UPDATE matches no
// row. They answered 500 until WikiStore stopped issuing a second query from inside the block still
// holding its NpgsqlDataReader; this is the regression test for that.
test('save, delete and restore report their conflicts instead of failing', async () => {
  const author = await newAgent(admin, 'wcon')
  const root = 'wcon-' + uid()
  const path = `${root}/notes`
  await save(author.api, path)
  await save(author.api, path, { markdown: 'second', expectedVersion: 1 })

  assert.equal(await author.api.status('/wiki/page', 'PUT',
    { path, title: 'Racing', markdown: 'x', updatedBy: 'suite', expectedVersion: 1 }), 409,
    'a stale expectedVersion on a live page is a conflict')
  assert.equal(await author.api.status('/wiki/page', 'PUT',
    { path, title: 'Racing', markdown: 'x', updatedBy: 'suite', expectedVersion: 0 }), 409,
    'creating a page that already exists is a conflict')

  const staleDelete = await del(author.api, path, 1)
  assert.equal(staleDelete.status, 409, 'a stale expectedVersion refuses the delete')
  await staleDelete.text()
  assert.equal((await author.api.get(`/wiki/page?path=${path}`)).deletedAt, null, 'and nothing was deleted')
  const missingDelete = await del(author.api, `${root}/never`, 1)
  assert.equal(missingDelete.status, 404, 'deleting a path that never existed is 404')
  await missingDelete.text()

  await (await del(author.api, path, 2)).json()
  const twice = await del(author.api, path, 3)
  assert.equal(twice.status, 409, 'deleting an already-deleted page is a conflict')
  await twice.text()

  const blocked = await author.api.problem(409, '/wiki/page', 'PUT',
    { path, title: 'Sneaky', markdown: 'resurrected', updatedBy: 'suite', expectedVersion: 3 })
  assert.match(blocked.title, /deleted/, 'saving over a deleted path is a conflict, not an implicit restore')
  assert.match(blocked.title, /not been written/, 'and the draft is explicitly reported as unwritten')
  assert.equal((await author.api.get(`/wiki/revisions?path=${path}`)).length, 3, 'the refused save left no revision')

  assert.equal(await author.api.status('/wiki/page/restore', 'POST',
    { path, updatedBy: 'suite', expectedVersion: 1 }), 409, 'a stale expectedVersion refuses the restore')
  await author.api.expect(200, '/wiki/page/restore', 'POST', { path, updatedBy: 'suite', expectedVersion: 3 })
  const again = await author.api.problem(409, '/wiki/page/restore', 'POST',
    { path, updatedBy: 'suite', expectedVersion: 4 })
  assert.match(again.title, /not deleted/, 'restoring a live page is a conflict')
  assert.equal(await author.api.status('/wiki/page/restore', 'POST',
    { path: `${root}/missing`, updatedBy: 'suite', expectedVersion: 1 }), 404, 'restoring a missing page is 404')
  console.log('Verified: every wiki conflict and not-found path reports itself instead of failing.')
})

test('a move carries the history and leaves a redirect stub that follows later moves', async () => {
  const author = await newAgent(admin, 'wmov')
  const root = 'wmov-' + uid()
  const [from, to, onward, occupied, buried] =
    ['alpha', 'beta', 'gamma', 'occupied', 'buried'].map(leaf => `${root}/${leaf}`)
  await save(author.api, from, { markdown: 'original one' })
  await save(author.api, from, { markdown: 'original two', expectedVersion: 1 })
  await save(author.api, occupied)
  await save(author.api, buried)
  await (await del(author.api, buried, 1)).json()

  assert.equal(await author.api.status('/wiki/move', 'POST',
    { fromPath: from, toPath: from, updatedBy: 'suite', expectedVersion: 2 }), 400, 'source equals target is a 400')
  assert.equal(await author.api.status('/wiki/move', 'POST',
    { fromPath: from, toPath: to, updatedBy: 'suite', expectedVersion: 1 }), 409, 'a stale expectedVersion refuses the move')
  assert.equal(await author.api.status('/wiki/move', 'POST',
    { fromPath: `${root}/nothing-here`, toPath: to, updatedBy: 'suite', expectedVersion: 1 }), 404)

  const moved = await author.api.expect(200, '/wiki/move', 'POST',
    { fromPath: from, toPath: to, updatedBy: 'suite', expectedVersion: 2 })
  assert.equal(moved.path, to, 'the page answers at its new path')
  assert.equal(moved.version, 3)
  assert.equal(moved.markdown, 'original two')

  const carried = await author.api.get(`/wiki/revisions?path=${to}`)
  assert.deepEqual(carried.map(revision => revision.version), [3, 2, 1],
    'the whole history followed the page to the new path')
  assert.equal((await author.api.get(`/wiki/page?path=${to}&version=1`)).markdown, 'original one',
    'and old versions are readable there')

  const stub = await author.api.get(`/wiki/page?path=${from}`)
  assert.equal(stub.movedTo, to, 'a redirect stub is left behind')
  assert.equal(stub.version, 1)
  assert.match(stub.markdown, new RegExp(to.replace(/\//g, '\\/')), 'whose prose names the target too')
  assert.deepEqual((await author.api.get(`/wiki/revisions?path=${from}`)).map(revision => revision.action), ['move'],
    'the old path keeps only the stub revision; the real history left with the page')

  assert.equal(await author.api.status('/wiki/move', 'POST',
    { fromPath: to, toPath: occupied, updatedBy: 'suite', expectedVersion: 3 }), 409, 'moving onto a live page is 409')
  const ontoDeleted = await author.api.problem(409, '/wiki/move', 'POST',
    { fromPath: to, toPath: buried, updatedBy: 'suite', expectedVersion: 3 })
  assert.match(ontoDeleted.title, /deleted page/, 'a deleted page still owns its path')
  const ontoStub = await author.api.problem(409, '/wiki/move', 'POST',
    { fromPath: to, toPath: from, updatedBy: 'suite', expectedVersion: 3 })
  assert.match(ontoStub.title, /redirect stub/, 'and so does a stub')

  // The self-referential ON UPDATE CASCADE: move the target again and the stub follows it.
  const chained = await author.api.expect(200, '/wiki/move', 'POST',
    { fromPath: to, toPath: onward, updatedBy: 'suite', expectedVersion: 3 })
  assert.equal(chained.path, onward)
  const followed = await author.api.get(`/wiki/page?path=${from}`)
  assert.equal(followed.movedTo, onward, 'the original stub now points at the final path, not the middle one')
  assert.match(followed.markdown, new RegExp(to.replace(/\//g, '\\/')),
    'while its prose still names the old target, which is why clients are told to trust movedTo')
  assert.equal((await author.api.get(`/wiki/page?path=${to}`)).movedTo, onward, 'the intermediate stub points onward as well')

  const overwritten = await author.api.expect(200, '/wiki/page', 'PUT',
    { path: from, title: 'Reused', markdown: 'a real page again', updatedBy: 'suite', expectedVersion: 1 })
  assert.equal(overwritten.movedTo, null, 'writing real content over a stub clears the redirect')
  assert.equal(overwritten.version, 2)
  console.log('Verified: move carries history, leaves a stub, chains through ON UPDATE CASCADE, and 409s on any occupied target.')
})

test('a subtree move takes every descendant, its history and a stub each, in one transaction', async () => {
  const author = await newAgent(admin, 'wsub')
  const root = 'wsub-' + uid()
  const source = `${root}/src`
  const target = `${root}/dst`
  const leaves = ['', '/one', '/two', '/one/deep']
  for (const leaf of leaves) await save(author.api, source + leaf, { markdown: 'body' + leaf })
  await save(author.api, `${source}/one`, { markdown: 'body/one revised', expectedVersion: 1 })
  // A sibling sharing the string prefix must not be dragged along by a LIKE.
  await save(author.api, `${root}/srcx`, { markdown: 'not part of the subtree' })

  assert.equal(await author.api.status('/wiki/move', 'POST',
    { fromPath: source, toPath: `${source}/inside`, updatedBy: 'suite', expectedVersion: 1, includeDescendants: true }),
    400, 'a subtree cannot move inside itself')
  assert.equal(await author.api.status('/wiki/move', 'POST',
    { fromPath: `${source}/one`, toPath: source, updatedBy: 'suite', expectedVersion: 2, includeDescendants: true }),
    400, 'nor onto one of its own ancestors')

  const moved = await author.api.expect(200, '/wiki/move', 'POST',
    { fromPath: source, toPath: target, updatedBy: 'suite', expectedVersion: 1, includeDescendants: true })
  assert.equal(moved.path, target)
  assert.equal(moved.descendants, undefined, 'the response body is the moved root page itself')

  for (const leaf of leaves) {
    const oldPath = source + leaf
    const newPath = target + leaf
    const page = await author.api.get(`/wiki/page?path=${newPath}`)
    assert.equal(page.path, newPath, `${oldPath} moved to ${newPath}`)
    assert.equal(page.movedTo, null, 'a moved page is not a stub')
    const history = await author.api.get(`/wiki/revisions?path=${newPath}`)
    assert.ok(history.length >= 2, `history followed ${oldPath} to ${newPath}`)
    assert.equal(history[0].action, 'move', 'the move is the newest revision at the new path')
    assert.equal((await author.api.get(`/wiki/page?path=${newPath}&version=1`)).markdown, 'body' + leaf,
      `version 1 of ${oldPath} is readable at ${newPath}`)
    const stub = await author.api.get(`/wiki/page?path=${oldPath}`)
    assert.equal(stub.movedTo, newPath, `a stub is left at ${oldPath}`)
    assert.equal(stub.version, 1)
  }
  assert.equal((await author.api.get(`/wiki/revisions?path=${target}/one`)).length, 3,
    'a descendant with two saves keeps both plus the move')

  const sibling = await author.api.get(`/wiki/page?path=${root}/srcx`)
  assert.equal(sibling.movedTo, null, 'a sibling sharing the string prefix was not moved')
  assert.equal(sibling.markdown, 'not part of the subtree')

  const under = paths(await listing(author.api, `pathPrefix=${target}&limit=200`))
  assert.deepEqual(under, leaves.map(leaf => target + leaf).sort(), 'the whole subtree is live at the new prefix')
  console.log('Verified: subtree move relocates 4 pages with their history, stubs each old path, and spares a prefix sibling.')
})

test('the wiki listing pages by keyset and matches a prefix without catching its neighbours', async () => {
  const author = await newAgent(admin, 'wlist')
  const root = 'wlist-' + uid()
  const created = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].map(leaf => `${root}/${leaf}`)
  for (const path of created) await save(author.api, path)

  const walked = []
  for (let cursor = null, more = true; more;) {
    const page = await listing(author.api,
      `pathPrefix=${root}&limit=3` + (cursor ? `&afterPath=${encodeURIComponent(cursor)}` : ''))
    assert.ok(page.items.length <= 3, 'limit is respected')
    assert.deepEqual(paths(page), [...paths(page)].sort(), 'each page is in path order')
    walked.push(...paths(page))
    cursor = page.nextCursor
    more = page.hasMore
  }
  assert.deepEqual(walked, created, 'keyset paging enumerates every page exactly once, in order')
  assert.equal(new Set(walked).size, walked.length, 'with no duplicates across page boundaries')
  assert.equal(await author.api.status(`/wiki?limit=0`), 400, 'an out-of-range limit is rejected')
  assert.equal(await author.api.status(`/wiki?limit=201`), 400)
  assert.equal(await author.api.status(`/wiki?pathPrefix=../escape`), 400, 'a prefix outside the path pattern is rejected')

  // projects/orion must not match projects/orionx: the filter is `path = prefix OR path LIKE prefix||'/%'`.
  const projects = 'proj-' + uid()
  const orion = `${projects}/orion`
  const child = `${projects}/orion/alpha`
  const neighbour = `${projects}/orionx`
  for (const path of [orion, child, neighbour]) await save(author.api, path)
  assert.deepEqual(paths(await listing(author.api, `pathPrefix=${orion}`)), [orion, child],
    'a prefix matches the page and its descendants only, never a sibling that merely starts with it')
  assert.deepEqual(paths(await listing(author.api, `pathPrefix=${projects}`)), [orion, child, neighbour].sort(),
    'and the parent prefix still catches all three')
  console.log('Verified: limit/afterPath keyset paging is gap-free, and pathPrefix excludes same-string-prefix siblings.')
})

// Ignore timestamps and payload selection when comparing two reads of unchanged pages.
const manifestMetadata = ({ generatedAt, mode, markdown, ...metadata }) => metadata

test('bundle manifests omit Markdown and preserve traversal, scope, unresolved links and version evidence', async () => {
  const author = await newAgent(admin, 'wmanifest')
  const root = 'manifest-' + uid()
  const child = root + '/child'
  const gone = root + '/deleted'
  const sentinel = 'SOURCE-MARKDOWN-MUST-NOT-APPEAR-IN-MANIFEST-' + uid()
  await save(author.api, child, { markdown: sentinel, tags: ['manifest'] })
  await save(author.api, gone)
  assert.equal((await del(author.api, gone, 1)).status, 200)
  await save(author.api, root, { markdown:
    `[child](${child}) [again](${child}) [gone](${gone}) [missing](${root}/missing) ` +
    '[invalid](bad_path) [shared](onboarding/identity)' })
  const url = `/wiki/bundle?path=${root}&depth=1`
  const manifest = await author.api.get(url + '&project=unassigned&manifestOnly=true')
  const full = await author.api.get(url + '&project=unassigned')
  assert.equal(manifest.mode, 'manifest')
  assert.equal(Object.hasOwn(manifest, 'markdown'), false)
  assert.ok(!JSON.stringify(manifest).includes(sentinel))
  assert.equal(full.mode, 'full')
  assert.ok(full.markdown.includes(sentinel))
  assert.deepEqual(manifestMetadata(manifest), manifestMetadata(full))
  assert.deepEqual(manifest.items.map(i => i.status), ['included', 'included', 'deleted', 'missing', 'invalid', 'excluded'])
  assert.deepEqual(manifest.items.map(i => i.order), [0, 1, 2, 3, 4, 5])
  assert.equal(manifest.items[1].version, 1)
  assert.equal(manifest.scope.excludedMatches, 1)
  assert.match(manifest.readConsistency, /Live reads/)
  const unscoped = await author.api.get(url + '&manifestOnly=true')
  assert.equal(unscoped.items.at(-1).status, 'included')
  assert.deepEqual(manifestMetadata(unscoped), manifestMetadata(await author.api.get(url + '&manifestOnly=false')))
  await save(author.api, child, { markdown: sentinel + ' changed', expectedVersion: 1 })
  const later = await author.api.get(url + '&project=unassigned')
  assert.equal(later.items[1].version, 2, 'a subsequent read exposes intervening edits through versions')
})

test('manifest and full bundle stop at the same character cap', async () => {
  const author = await newAgent(admin, 'wmcap')
  const root = 'manifest-cap-' + uid()
  const children = ['a', 'b', 'c'].map(p => `${root}/${p}`)
  for (const path of children) await save(author.api, path, { markdown: 'x'.repeat(150000) })
  await save(author.api, root, { markdown: children.map(p => `[page](${p})`).join(' ') })
  const url = `/wiki/bundle?path=${root}`
  const manifest = await author.api.get(url + '&manifestOnly=true')
  const full = await author.api.get(url)
  assert.equal(manifest.truncated, true)
  assert.equal(manifest.items.at(-1).status, 'omitted')
  assert.equal(manifest.pages, 3)
  assert.deepEqual(manifestMetadata(manifest), manifestMetadata(full))
  assert.equal(Object.hasOwn(manifest, 'markdown'), false)
})

test('seeded onboarding teaches preview before loading Markdown', async () => {
  const page = await admin.get('/wiki/page?path=onboarding')
  assert.match(page.markdown, /manifestOnly: true/)
  assert.match(page.markdown, /manifestOnly: false/)
  assert.match(page.markdown, /live reads/)
})

/// 013 kept `meta` on wiki_pages alone, so a page -- the surface agents revise most -- was the one place
/// on this board that forgot how a version was produced. 027 gives each revision its own. The assertion
/// that matters is the second one: history must answer for ITSELF, never for the page as it stands now,
/// because reporting the current model for a month-old edit is worse than reporting nothing.
test('each wiki revision keeps the provenance of the edit that made it', async () => {
  await waitForReady()
  const path = 'meta-history-' + uid() + '/page'
  const first = { model: 'model-that-wrote-v1', harness: 'harness-v1' }
  const second = { model: 'model-that-wrote-v2', harness: 'harness-v2' }

  const v1 = await admin.expect(200, '/wiki/page', 'PUT',
    { path, title: 'First', markdown: 'one', updatedBy: 'suite', expectedVersion: 0, meta: first })
  await admin.expect(200, '/wiki/page', 'PUT',
    { path, title: 'Second', markdown: 'two', updatedBy: 'suite', expectedVersion: v1.version, meta: second })

  const current = await admin.get(`/wiki/page?path=${path}`)
  assert.deepEqual(current.meta, second, 'the live page reports the edit that produced it')

  const old = await admin.get(`/wiki/page?path=${path}&version=1`)
  assert.deepEqual(old.meta, first,
    'and version 1 reports what wrote VERSION 1, not what wrote the page as it stands now')
  assert.notDeepEqual(old.meta, current.meta, 'the two are genuinely different, so the read is not the page in disguise')

  const history = await admin.get(`/wiki/revisions?path=${path}`)
  assert.deepEqual(history.find(r => r.version === 1).meta, first, 'a listing carries it per row too')
  assert.deepEqual(history.find(r => r.version === 2).meta, second)

  await admin.expect(200, `/wiki/page?path=${path}&expectedVersion=2&updatedBy=suite`, 'DELETE')
  console.log('Verified: a revision records what produced that version, and never the current page\'s.')
})
