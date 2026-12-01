import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin, api, accountAdmin, heldChange, uid, waitForReady, until, newAgent } from './helpers.mjs'
const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const password = 'live-admin-test-only-password'
async function signedAdmin() {
  const email = uid() + '@example.test'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', {name:'Live authority fixture', email, password, isAdmin:true})
  const session = await api().expect(200, '/auth/login', 'POST', {email, password})
  return {user, email, hash:createHash('sha256').update(session.token).digest('hex').toUpperCase(), api:api(session.token)}
}
async function queued(client, path, method, body, held, afterBlocked = async()=>{}) {
  let pending
  try {
    pending = client.status(path, method, body)
    await held.blocking(); await afterBlocked(); await held.commit()
    assert.equal(await pending, 403)
  } finally { held.close(); if(pending) await pending.catch(()=>{}) }
}

test('all PM administrator writes reject revoked authority after an advisory-lock wait', async()=>{
  await waitForReady()
  const named = await accountAdmin(), local = admin()
  const victim = await local.expect(201, '/pm/admin/humans', 'POST', {name:'Private fixture'})
  const before = await sql(`SELECT token_hash || ':' || enabled FROM pm_humans WHERE id='${victim.id}'`)
  const cases = [
    ['create', '/pm/admin/humans', 'POST', {name:'must-not-exist-'+uid()}, 'disable'],
    ['revoke', '/pm/admin/humans/'+victim.id, 'DELETE', undefined, 'logout'],
    ['rotate', '/pm/admin/humans/'+victim.id+'/rotate', 'POST', undefined, 'demote'],
    ['grant', '/pm/admin/agents/nonexistent-'+uid(), 'PUT', {enabled:true}, 'reset'],
  ]
  for(const [label,path,method,body,change] of cases) {
    const a = await signedAdmin()
    const mutation = change==='disable' ? `UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'; DELETE FROM human_sessions WHERE human_id='${a.user.id}';`
      : change==='demote' ? `UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}';`
      : `DELETE FROM human_sessions WHERE ${change==='logout' ? "token_hash='"+a.hash+"'" : "human_id='"+a.user.id+"'"};`
    await queued(a.api,path,method,body,await heldChange('SELECT pg_advisory_xact_lock(356038); '+mutation))
    assert.equal(await sql(`SELECT token_hash || ':' || enabled FROM pm_humans WHERE id='${victim.id}'`), before, label+' must not change PM credentials')
    if(change==='disable') assert.equal(await sql(`SELECT count(*) FROM pm_humans WHERE name='${body.name}'`),'0')
  }
  await named.expect(201, '/pm/admin/humans', 'POST', {name:'Still valid named administrator'})
  await local.expect(200, '/pm/admin/humans/'+victim.id+'/rotate', 'POST')
  console.log('Verified: all four PM admin writes reject stale account/session authority and preserve live named/local administration.')
})

test('revocation is bound to the presented session and rejects queued account creation', async()=>{
  const a = await signedAdmin()
  const second = await api().expect(200, '/auth/login', 'POST', {email:a.email,password})
  const held = await heldChange(`SELECT pg_advisory_xact_lock(492047); DELETE FROM human_sessions WHERE token_hash='${a.hash}';`)
  const email = uid()+'@example.test'
  await queued(a.api,'/auth/accounts','POST',{name:'Refused successor',email,password,isAdmin:true},held)
  assert.equal(await sql(`SELECT count(*) FROM human_accounts WHERE email='${email}'`),'0')
  await api(second.token).expect(201,'/pm/admin/humans','POST',{name:'Other session remains valid'})
  console.log('Verified: a revoked presented session cannot create a successor admin while another session of the same account still works.')
})

for (const target of ['session', 'PM target']) {
  test(`expiry after an unchanged ${target} row wait refuses and rolls back PM rotation`, async()=>{
    const a = await signedAdmin()
    const victim = await admin().expect(201,'/pm/admin/humans','POST',{name:'Expiry fixture'})
    const before = await sql(`SELECT token_hash FROM pm_humans WHERE id='${victim.id}'`)
    await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    const held = await heldChange(target==='session'
      ? `SELECT token_hash FROM human_sessions WHERE token_hash='${a.hash}' FOR UPDATE;`
      : `SELECT id FROM pm_humans WHERE id='${victim.id}' FOR UPDATE;`)
    await queued(a.api,'/pm/admin/humans/'+victim.id+'/rotate','POST',undefined,held,
      ()=>until('session expiry',async()=>await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`)==='t'))
    assert.equal(await sql(`SELECT token_hash FROM pm_humans WHERE id='${victim.id}'`),before)
    console.log(`Verified: expiry during ${target} row wait returns 403 with unchanged PM token hash.`)
  })
}


test('PM administration takes caller account authority before its own inbox row', async()=>{
  const a = await signedAdmin()
  const held = await heldChange(`SELECT id FROM human_accounts WHERE id='${a.user.id}' FOR UPDATE;`)
  let pending
  try {
    pending = a.api.status('/pm/admin/humans/'+a.user.id,'DELETE')
    await held.blocking()
    // A final-only authority check would already hold this row and deadlock against account
    // disable, which owns the account then updates the inbox. NOWAIT proves the order directly.
    assert.equal(await sql(`SELECT id FROM pm_humans WHERE id='${a.user.id}' FOR UPDATE NOWAIT`),a.user.id)
    await held.commit()
    assert.equal(await pending,204)
  } finally {held.close();if(pending)await pending.catch(()=>{})}
  console.log('Verified: PM administration waits for its account before touching the linked inbox, matching account disable lock order.')
})


test('PM agent grants acquire their agent resource before caller account authority', async()=>{
  const a = await signedAdmin(), target = await newAgent(admin(),'pm-grant-order')
  const held = await heldChange(`SELECT id FROM agents WHERE id='${target.id}' FOR UPDATE;`)
  let pending
  try {
    pending = a.api.status('/pm/admin/agents/'+target.id,'PUT',{enabled:true})
    await held.blocking()
    assert.equal(await sql(`SELECT id FROM human_accounts WHERE id='${a.user.id}' FOR UPDATE NOWAIT`),a.user.id)
    await held.commit(); assert.equal(await pending,204)
  } finally {held.close();if(pending)await pending.catch(()=>{})}
  console.log('Verified: PM grants acquire the agent FK before account authority, matching identity transaction order.')
})
