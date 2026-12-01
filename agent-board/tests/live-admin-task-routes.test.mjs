// Task routes widen their creator/holder/member rules for administrators: priority, content and paths in C#,
// claim (team and path gates), heartbeat (path gate) and cancel in their SQL predicates, and subtask creation
// under someone else's parent (#529). All of them were handed the administrator flag read at authentication,
// so a named administrator demoted, disabled, logged out or expired while one of these writes waited kept the
// widening (#531, #613). Each test parks a named administrator's write on the task row it really locks,
// takes the administration away meanwhile, and requires the admin-only part to be refused -- while a demoted
// administrator who is ALSO the creator keeps the right it has without administration.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = operatorClient()
const password = 'live-admin-task-routes-test-only-password'

async function admin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Task route fixture', email, password, isAdmin: true })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { user, actor: 'human:' + user.id, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase(), api: api(session.token) }
}
const demote = a => sql(`UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}'`)
const expire = async a => {
  await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
  return () => until('the session expired', async () =>
    await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`) === 't', 10000, 50)
}

/// The request is parked once some API backend touching tasks is lock-waiting -- not psql, not this probe.
const parked = () => until('the task write is waiting on a lock', async () => Number(await sql(`
  SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock' AND application_name NOT LIKE 'held-change-%'
    AND application_name <> 'psql' AND query ~ 'tasks'`)) > 0, 10000, 25)

/// Parks `request` behind a lock on task `id`, runs `during`, releases, and returns the status.
async function behind(id, during, request) {
  const held = await heldChange(`SELECT id FROM tasks WHERE id=${id} FOR UPDATE;`)
  let pending
  try {
    pending = request()
    await parked()
    await during()
    await held.commit()
    return await pending
  } finally { held.close(); if (pending) await pending.catch(() => {}) }
}

let fixtureState
async function fixture() {
  if (fixtureState) return fixtureState
  const channel = 'task-routes-' + uid(), owner = await newAgent(operator, 'route-owner')
  await operator.expect(201, '/channels', 'POST', { name: channel })
  const task = async (over = {}) => owner.api.expect(201, '/tasks', 'POST',
    { channel, title: 'Route fixture', body: '', clientTaskId: randomUUID(), createdBy: owner.id, ...over })
  return fixtureState = { channel, owner, task }
}
const row = async id => sql(`SELECT state || ':' || priority || ':' || version || ':' || title || ':' || array_to_string(path_prefixes, ',') FROM tasks WHERE id=${id}`)

test('a demoted administrator cannot change priority, content or paths of a task it neither created nor holds', async () => {
  await waitForReady()
  const f = await fixture(), outcomes = {}
  for (const [route, body] of [
    ['priority', t => ({ priority: 'urgent', expectedVersion: t.version })],
    ['content', t => ({ title: 'must not apply', expectedVersion: t.version })],
    ['paths', t => ({ pathPrefixes: ['route-' + uid() + '/'], expectedVersion: t.version })],
  ]) {
    const a = await admin(), t = await f.task(), before = await row(t.id)
    const status = await behind(t.id, () => demote(a),
      () => a.api.status(`/tasks/${t.id}/${route}`, 'PUT', { agent: a.actor, ...body(t) }))
    // Collected rather than asserted one by one, so a failure reports every route at once.
    outcomes[route] = [status, (await row(t.id)) === before]
  }
  assert.deepEqual(outcomes, { priority: [403, true], content: [403, true], paths: [403, true] })
  console.log('Verified: priority, content and paths no longer carry an administrator widening past a demotion.')
})

test('a session that expires while a priority change waits loses the widening, though no row changed', async () => {
  const f = await fixture(), a = await admin(), t = await f.task(), before = await row(t.id)
  const expired = await expire(a)
  const status = await behind(t.id, expired, () => a.api.status(`/tasks/${t.id}/priority`, 'PUT', { agent: a.actor, priority: 'urgent', expectedVersion: t.version }))
  assert.notEqual(status, 200)
  assert.equal(await row(t.id), before)
  console.log('Verified: the widening is decided on the database clock at commit, not at authentication.')
})

test('a demoted administrator cannot cancel, claim a team task, or add a subtask under a foreign parent', async () => {
  const f = await fixture()
  // Cancel: anyone but the holder or the creator of an open task needs administration.
  const outcomes = {}
  let a = await admin(), t = await f.task()
  outcomes.cancel = [await behind(t.id, () => demote(a), () => a.api.status(`/tasks/${t.id}/cancel`, 'POST', { agent: a.actor })),
    (await row(t.id)).split(':')[0]]
  // Claim: the team gate is skipped for administrators only.
  const team = 'route-team-' + uid()
  await f.owner.api.expect(201, '/teams', 'POST', { id: team, name: team })
  a = await admin(); t = await f.task({ assigneeTeam: team })
  outcomes.claim = [await behind(t.id, () => demote(a), () => a.api.status(`/tasks/${t.id}/claim`, 'POST', { agent: a.actor, leaseSeconds: 600 })),
    (await row(t.id)).split(':')[0]]
  // Subtask: #529 lets only the creator, a live holder or an administrator attach a board child.
  a = await admin(); t = await f.task()
  const child = randomUUID()
  outcomes.subtask = [await behind(t.id, () => demote(a), () => a.api.status('/tasks', 'POST',
    { channel: f.channel, title: 'Foreign child', body: '', clientTaskId: child, createdBy: a.actor, parentId: t.id })),
    await sql(`SELECT count(*) FROM tasks WHERE client_task_id='${child}'`)]
  assert.deepEqual(outcomes, { cancel: [409, 'open'], claim: [403, 'open'], subtask: [403, '0'] })
  console.log('Verified: cancel, team claims and foreign subtasks no longer carry a widening past a demotion.')
})

test('a demoted administrator holding a conflicting claim cannot renew past the path gate', async () => {
  const f = await fixture(), prefix = 'route-shared-' + uid() + '/'
  const reserved = await f.task({ pathPrefixes: [prefix] })
  await f.owner.api.expect(200, `/tasks/${reserved.id}/claim`, 'POST', { agent: f.owner.id, leaseSeconds: 3600 })
  const a = await admin()
  const mine = await a.api.expect(201, '/tasks', 'POST', { channel: f.channel, title: 'Admin overlap', body: '', clientTaskId: randomUUID(), createdBy: a.actor, pathPrefixes: [prefix + 'x'] })
  await a.api.expect(200, `/tasks/${mine.id}/claim`, 'POST', { agent: a.actor, leaseSeconds: 60 })   // allowed only by administration
  const lease = await sql(`SELECT lease_expires_at FROM tasks WHERE id=${mine.id}`)
  assert.equal(await behind(mine.id, () => demote(a), () => a.api.status(`/tasks/${mine.id}/heartbeat`, 'POST', { agent: a.actor, leaseSeconds: 3600 })), 409)
  assert.equal(await sql(`SELECT lease_expires_at FROM tasks WHERE id=${mine.id}`), lease, 'the lease must not be extended')
  console.log('Verified: a renewal that needed administration to pass the path gate is refused once it is gone.')
})

test('creator rights survive a demotion mid-write, and live named and local administrators keep the widening', async () => {
  const f = await fixture(), a = await admin()
  const own = await a.api.expect(201, '/tasks', 'POST', { channel: f.channel, title: 'Admin-created', body: '', clientTaskId: randomUUID(), createdBy: a.actor })
  // Demoted while waiting, but it created the task: the creator rule alone allows this.
  assert.equal(await behind(own.id, () => demote(a), () => a.api.status(`/tasks/${own.id}/priority`, 'PUT', { agent: a.actor, priority: 'high', expectedVersion: own.version })), 200)
  const live = await admin()
  let t = await f.task()
  await live.api.expect(200, `/tasks/${t.id}/priority`, 'PUT', { agent: live.actor, priority: 'low', expectedVersion: t.version })
  t = await f.task()
  await live.api.expect(200, `/tasks/${t.id}/cancel`, 'POST', { agent: live.actor })
  t = await f.task()
  await operator.expect(200, `/tasks/${t.id}/content`, 'PUT', { agent: f.owner.id, title: 'Operator edit', expectedVersion: t.version })
  console.log('Verified: a demoted creator keeps creator rights, and live named and local administrators keep administration.')
})

// REVIEW ^1153. Losing administration and losing the session are different things. A demoted administrator
// whose session is still live keeps what it has without administration -- its own task. A disabled account,
// a logged-out or an expired session has no authority at all, and must not commit through a retry that
// falls back to ordinary rights, however the write it made is otherwise allowed.
test('a revoked session cannot commit a queued write on its own task through the ordinary-rights retry', async () => {
  const f = await fixture(), outcomes = {}
  for (const how of ['disable', 'logout', 'expiry']) for (const [route, body] of [
    ['priority', t => ({ priority: 'urgent', expectedVersion: t.version })],
    ['content', t => ({ title: 'must not apply', expectedVersion: t.version })],
  ]) {
    const a = await admin()
    const own = await a.api.expect(201, '/tasks', 'POST', { channel: f.channel, title: 'Own task', body: '', clientTaskId: randomUUID(), createdBy: a.actor })
    const before = await row(own.id)
    const revoke = how === 'expiry' ? await expire(a)
      : () => sql(how === 'disable'
        ? `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`
        : `DELETE FROM human_sessions WHERE token_hash='${a.hash}';`)
    const status = await behind(own.id, revoke, () => a.api.status(`/tasks/${own.id}/${route}`, 'PUT', { agent: a.actor, ...body(own) }))
    outcomes[how + ' ' + route] = [status, (await row(own.id)) === before]
  }
  assert.deepEqual(outcomes, Object.fromEntries(['disable', 'logout', 'expiry'].flatMap(how =>
    ['priority', 'content'].map(route => [how + ' ' + route, [403, true]]))))
  console.log('Verified: disable, logout and expiry refuse a queued write even on the caller\'s own task; only demotion falls back.')
})

// A named account never acts under another label: BoardCaller.Resolve gives it its own actor id whatever it
// asks for, so there is no on-behalf identity for a retry to carry past a demotion.
test('a named administrator asking to act as another agent still acts as itself, before and after demotion', async () => {
  const f = await fixture(), a = await admin(), t = await f.task()
  const changed = await a.api.expect(200, `/tasks/${t.id}/priority`, 'PUT', { agent: f.owner.id, priority: 'high', expectedVersion: t.version })
  assert.equal(await sql(`SELECT actor FROM task_events WHERE task_id=${t.id} AND event='priority_updated' ORDER BY id DESC LIMIT 1`), a.actor)
  assert.equal(await behind(t.id, () => demote(a), () => a.api.status(`/tasks/${t.id}/priority`, 'PUT', { agent: f.owner.id, priority: 'low', expectedVersion: changed.version })), 403)
  console.log('Verified: a named administrator is recorded as itself, and a demoted one gains no other identity to fall back on.')
})

// THE RETRY'S OWN GATE (review ^1163). A demoted caller with a live session is retried without administration,
// and that retry waits on the task row again. A session revoked during THAT wait must be refused by the
// retry's gate -- the first attempt already saw a live session and cannot have refused it. To make the retry
// wait on its own, a second transaction queues on the task row behind the first attempt: PostgreSQL hands a
// row lock to waiters in arrival order, so when the first hold is released the first attempt runs, finds the
// demotion and rolls back, the queued transaction takes the row, and the retry parks behind it.
test('a session revoked while the ordinary-rights retry waits is refused by the retry gate', async () => {
  await waitForReady()
  const f = await fixture(), a = await admin()
  const own = await a.api.expect(201, '/tasks', 'POST', { channel: f.channel, title: 'Retry wait', body: '', clientTaskId: randomUUID(), createdBy: a.actor })
  const before = await row(own.id), name = 'retry-queue-' + uid()
  const first = await heldChange(`SELECT id FROM tasks WHERE id=${own.id} FOR UPDATE;`)
  const queue = spawn('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1'], { env: { ...process.env, PGAPPNAME: name }, stdio: ['pipe', 'ignore', 'pipe'] })
  const exited = new Promise(resolve => queue.on('exit', resolve))
  // The write's backend: lock-waiting behind `blocker`, and not one of the test's own sessions.
  const writeWaitingOn = async blocker => Number(await sql(`SELECT count(*) FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))
    AND application_name NOT LIKE 'held-change-%' AND application_name NOT LIKE 'retry-queue-%' AND application_name <> 'psql'`)) > 0
  let pending
  try {
    pending = a.api.status(`/tasks/${own.id}/priority`, 'PUT', { agent: a.actor, priority: 'urgent', expectedVersion: own.version })
    await parked()
    await demote(a)   // still a live session: the first attempt will retry, not refuse
    queue.stdin.write(`BEGIN;\nSELECT id FROM tasks WHERE id=${own.id} FOR UPDATE;\n`)
    let queuePid = ''
    await until('the second transaction queued behind the write', async () => {
      queuePid = await sql(`SELECT pid FROM pg_stat_activity WHERE application_name='${name}' LIMIT 1`)
      return queuePid !== '' && await sql(`SELECT wait_event_type FROM pg_stat_activity WHERE pid=${queuePid}`) === 'Lock'
    }, 10000, 25)
    await first.commit()
    // The first attempt ran, rolled back on the demotion, and its retry is now behind the queued transaction.
    await until('the retry is waiting behind the queued transaction', () => writeWaitingOn(queuePid), 10000, 25)
    await sql(`DELETE FROM human_sessions WHERE token_hash='${a.hash}'`)
    queue.stdin.end('COMMIT;\n')
    await exited
    assert.equal(await pending, 403, "the retry's gate must refuse a session revoked during the retry's wait")
  } finally { first.close(); if (queue.exitCode === null) queue.kill(); if (pending) await pending.catch(() => {}) }
  assert.equal(await row(own.id), before, 'the creator-rights retry must not commit for a dead session')
  console.log("Verified: the retry carries its own session gate: revocation during the retry's wait is refused at its commit.")
})
