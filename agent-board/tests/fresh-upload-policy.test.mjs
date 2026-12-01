// A board that has only ever been a fresh install (#671, decision ^1410). Runs first on the fresh board, and
// deliberately creates nothing -- no user, agent or choice -- because the single-user tests after it depend on
// that board being untouched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operatorClient, base, waitForReady } from './helpers.mjs'

const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()

test('a fresh install starts unconfigured, refuses uploads before anyone chooses, and was recognised as fresh by its ledger', async () => {
  await waitForReady()
  const state = await operatorClient().get('/uploads/policy')
  assert.deepEqual([state.state, state.version, state.uploadsAllowed, state.updatedBy], ['unconfigured', 0, false, null])
  const form = new FormData()
  form.append('file', new Blob(['fresh board fixture']), 'fresh.txt')
  const refused = await fetch(base + '/api/v1/attachments', { method: 'POST', body: form,
    headers: { Authorization: 'Bearer ' + process.env.BOARD_API_TOKEN } })
  assert.equal(refused.status, 403)
  assert.equal((await refused.json()).reason, 'uploads-unconfigured')
  assert.equal(await sql('SELECT count(*) FROM attachments'), '0')
  assert.equal(await sql('SELECT count(*) FROM upload_policy_changes'), '0', 'no choice was recorded by anyone')
  // The property migration 054 decides on: one transaction applied the whole ledger, so every row shares its time.
  assert.equal(await sql('SELECT count(DISTINCT applied_at) FROM schema_versions'), '1')
  console.log('Verified: a fresh install reads unconfigured at version 0, refuses the operator\'s upload, and its ledger shows one migration run.')
})
