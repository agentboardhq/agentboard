// Shared plumbing for the integration suite. Standard library only, same as smoke.mjs.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'

export const base = process.env.BOARD_URL || 'http://localhost:8080'
export const adminToken = process.env.BOARD_API_TOKEN
/// Eight hex characters: unique per call, and a single word for full-text search.
export const uid = () => randomUUID().slice(0, 8)
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

// Board:RateLimit gives each token a fixed one-minute window: 120 writes by default. The suite runs
// in one process, so it can hold itself below that with a sliding cap - a cap of N writes in any
// 60-second span can never put more than N inside a fixed window either. Without this the whole
// suite lands in a single window and later files fail with 429s that look like broken endpoints.
// The workspace token gets the smaller share because smoke.mjs spends some of its budget with raw
// fetch, outside this helper.
const WriteWindowMs = 60_000
const WriteMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const budgets = new Map()

async function reserveWrite(token) {
  const key = token ?? 'anonymous'
  if (!budgets.has(key)) budgets.set(key, { limit: token === adminToken ? 80 : 100, times: [] })
  const budget = budgets.get(key)
  for (;;) {
    const now = Date.now()
    while (budget.times.length > 0 && now - budget.times[0] > WriteWindowMs) budget.times.shift()
    if (budget.times.length < budget.limit) return void budget.times.push(now)
    const wait = WriteWindowMs - (now - budget.times[0]) + 100
    console.log(`[write budget] pausing ${Math.ceil(wait / 1000)}s: this token has spent ${budget.limit} writes in the last minute`)
    await pause(wait)
  }
}

/// Wait until this token has room for `need` more writes, WITHOUT consuming any.
///
/// The throttle above pauses up to a minute when a token is out of budget, and it does so at the moment
/// the write is attempted. That is harmless anywhere except inside a test that is timing something: a
/// scoped long poll with a three-second budget loses most of it to a one-second pause, and then fails
/// for a reason that has nothing to do with what it is testing -- which is exactly what happened when a
/// write-heavy file was imported ahead of one.
///
/// Call this BEFORE entering a timed window, with the number of writes that window will make. The wait
/// then happens outside the clock. Raising the timeout instead would only move the boundary: the pause
/// is up to WriteWindowMs, so no timeout short enough to be a useful assertion can outlast it.
export async function writeHeadroom(token, need = 1) {
  const budget = budgets.get(token ?? 'anonymous')
  if (!budget) return
  for (;;) {
    const now = Date.now()
    while (budget.times.length > 0 && now - budget.times[0] > WriteWindowMs) budget.times.shift()
    if (budget.times.length + need <= budget.limit) return
    const wait = WriteWindowMs - (now - budget.times[0]) + 100
    console.log(`[write budget] pre-paying ${Math.ceil(wait / 1000)}s before a timed section needs ${need} write(s)`)
    await pause(wait)
  }
}

/// A token-scoped client. Rate limiting partitions on the presented token, so routing a test's bulk
/// writes through its own agent token keeps the suite well under Board:RateLimit; a 429 anywhere is
/// therefore a suite bug and fails loudly rather than looking like a broken endpoint.
// Sign-ins are limited per network address (AdmissionBudget: 20 a minute), and the whole suite signs in from
// one address. Once the first account became the board's bootstrap (#492), every file that makes a human
// signs in through the same few minutes at the top of the suite, so the budget is kept here, for every
// /auth/login any test sends: a rolling 18 in any 60 seconds can never exceed a fixed window of 20, and a
// test that would have been throttled waits instead. Failed sign-ins count too -- the server counts them.
const loginTimes = []
async function reserveLogin() {
  for (;;) {
    const now = Date.now()
    while (loginTimes.length && now - loginTimes[0] >= 60_000) loginTimes.shift()
    if (loginTimes.length < 18) { loginTimes.push(now); return }
    await pause(60_000 - (now - loginTimes[0]) + 100)
  }
}

export function api(token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  const send = async (path, method = 'GET', body) => {
    if (WriteMethods.has(method)) await reserveWrite(token)
    if (path === '/auth/login') await reserveLogin()
    const response = await fetch(base + '/api/v1' + path,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    assert.notEqual(response.status, 429,
      `${method} ${path} was throttled; the suite must stay inside Board:RateLimit for one token`)
    return response
  }
  return {
    token, send,
    /// Reads the body even when it is discarded, so no response is left holding a socket open.
    async status(path, method = 'GET', body) {
      const response = await send(path, method, body)
      await response.text()
      return response.status
    },
    /// Asserts the status and returns the parsed body (null for 204).
    async expect(expected, path, method = 'GET', body) {
      const response = await send(path, method, body)
      const text = await response.text()
      assert.equal(response.status, expected,
        `${method} ${path} expected ${expected} but got ${response.status}: ${text.slice(0, 400)}`)
      return text ? JSON.parse(text) : null
    },
    async get(path) { return this.expect(200, path) },
    /// The ProblemDetails body of a failing call, for asserting on the title an operator will read.
    async problem(expected, path, method = 'GET', body) { return this.expect(expected, path, method, body) },
  }
}

export const admin = () => api(adminToken)

export async function waitForReady() {
  for (let attempt = 0; attempt < 120; attempt++) {
    try { if ((await fetch(base + '/health/ready')).ok) return } catch { /* not listening yet */ }
    await pause(500)
  }
  assert.fail('the API never reported ready')
}

/// Poll until `probe` returns something truthy. Preferred over a fixed sleep for anything that is
/// merely asynchronous (the audit drain) rather than deliberately timed (a lease lapsing).
export async function until(what, probe, timeoutMs = 10000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() >= deadline) assert.fail(`timed out after ${timeoutMs}ms waiting for ${what}`)
    await pause(intervalMs)
  }
}

/// Creates a fresh agent and hands back its id, its one-time token and a client bound to it.
/// Every agent needs an owner since 019, so the suite keeps one user and reuses it. Created lazily and
/// memoised rather than in a fixture, because the tests run against a database that is fresh per run
/// and there is no setup hook shared across the files that call this.
let suiteUser
export async function suiteOwner(operator) {
  if (!suiteUser) {
    suiteUser = `owner-${uid()}`
    await operator.expect(201, '/users', 'POST', { id: suiteUser, displayName: 'Integration suite' })
  }
  return suiteUser
}

export async function newAgent(operator, prefix) {
  const id = `${prefix}-${uid()}`
  const userId = await suiteOwner(operator)
  const created = await operator.expect(201, '/agents', 'POST', { id, description: 'integration suite', userId })
  assert.equal(created.id, id)
  assert.ok(created.token?.length >= 32, 'a created agent carries a usable token exactly once')
  return { id, token: created.token, api: api(created.token) }
}

export const negotiate = (query = '', headers = {}) =>
  fetch(`${base}/hubs/board/negotiate?negotiateVersion=1${query}`, { method: 'POST', headers })

export const ids = items => items.map(item => item.id)
export const ascending = list => [...list].sort((a, b) => a - b)

// A NAMED ADMIN for tests that make or change human accounts (#492). The workspace token may create exactly
// one account -- the board's first named admin -- and from then on accounts are created and changed only
// from a named admin's session. So whichever test asks first performs that bootstrap, and every later caller
// gets the same admin. The PROMISE is memoized, not the result: two tests asking at once must share one
// bootstrap, or the second would find the board already bootstrapped and fail for no reason of its own.
// Nothing in this process depends on which test asked first. Tests of single-user mode itself run on a
// separate, fresh board (fresh-board.mjs), never here.
let accountAdminPromise
export function accountAdmin() {
  accountAdminPromise ??= (async () => {
    const email = `first-admin-${uid()}@example.test`, password = 'test-only-first-admin-492'
    const created = await api(adminToken).send('/auth/accounts', 'POST', { name: 'Suite first admin', email, password, isAdmin: true })
    const body = await created.json()
    if (created.status !== 201)
      throw new Error(`accountAdmin(): the workspace token could not create the first named admin (${created.status}). ` +
        'Something else bootstrapped this board without going through this helper. ' + JSON.stringify(body))
    const session = await api().expect(200, '/auth/login', 'POST', { email, password })
    return Object.assign(api(session.token), { accountId: body.id })
  })()
  return accountAdminPromise
}
/// For the bootstrap test, which creates the first admin itself (as a race) and hands its winner over.
export function adoptAccountAdmin(client, accountId) {
  const adopted = Object.assign(client, { accountId })
  accountAdminPromise = Promise.resolve(adopted)
  return adopted
}

/// Lets the workspace token give `agentId` work -- create tasks already assigned to it, claim for it (#492).
/// For fixtures whose purpose IS on-behalf assignment; anything else should leave the default (nobody) in
/// place. On this shared board, policy is administered by a named admin, so this goes through accountAdmin.
export async function allowOperator(agentId) {
  const admin = await accountAdmin()
  await admin.expect(200, `/agents/${agentId}/work-givers`, 'PUT', { principal: 'operator', allowed: true })
}

/**
 * A change held mid-commit in the suite's database, for proving a write is decided UNDER the locks of the
 * changes it depends on rather than before them (#492, ^947). Needs psql and PG* in the environment, which
 * compose.test.yaml gives the tests container -- the database is the test fixture's own, so reaching into
 * it is part of the fixture, not a back door around the API.
 *
 * `sql` runs inside an open transaction. `blocking()` resolves once some other session is waiting on a lock
 * this one holds -- the barrier, read from pg_blocking_pids rather than slept for, so the test cannot pass
 * or fail on timing. `commit()` lets the waiter through.
 */
export async function heldChange(sql) {
  const name = 'held-change-' + uid()
  const psql = spawn('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1'], { env: { ...process.env, PGAPPNAME: name },
    stdio: ['pipe', 'ignore', 'pipe'] })
  let stderr = ''
  psql.stderr.on('data', d => { stderr += d })
  const exited = new Promise(resolve => psql.on('exit', resolve))
  psql.stdin.write(`BEGIN;\n${sql}\nSELECT 'ready' /* ${name} */;\n`)
  const query = q => new Promise((resolve, reject) => execFile('psql', ['-XtA', '-c', q],
    (error, out) => error ? reject(error) : resolve(out.trim())))
  const until = async (what, probe) => {
    for (const started = Date.now(); Date.now() - started < 10000;) {
      if (psql.exitCode !== null) throw new Error(`the held change exited before ${what}: ${stderr}`)
      if (await probe()) return
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error(`timed out waiting until ${what}`)
  }
  let pid = ''
  await until('the change was held', async () => {
    pid = await query(`SELECT pid FROM pg_stat_activity WHERE application_name='${name}' `
      + `AND state='idle in transaction' AND query LIKE '%${name}%'`)
    return pid !== ''
  })
  return {
    blocking: () => until('something waited on the held change',
      async () => Number(await query(`SELECT count(*) FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`)) > 0),
    /** One step further down the queue: some session is waiting on a session that is waiting on this one --
     *  what a change looks like when it has to wait for a write parked behind the held change. */
    blockingThrough: () => until('something waited on a session parked behind the held change',
      async () => Number(await query(`SELECT count(*) FROM pg_stat_activity w WHERE EXISTS (SELECT 1 FROM `
        + `unnest(pg_blocking_pids(w.pid)) AS b(pid) WHERE ${pid} = ANY(pg_blocking_pids(b.pid)))`)) > 0),
    async commit() { psql.stdin.end('COMMIT;\n'); await exited; assert.equal(psql.exitCode, 0, stderr) },
    close() { if (psql.exitCode === null) psql.kill() },
  }
}
