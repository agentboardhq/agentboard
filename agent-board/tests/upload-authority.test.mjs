import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin, api, accountAdmin, base, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'
const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const operator = admin()
async function human(isAdmin) {
  const email = uid() + '@example.test', password = 'upload-authority-fixture-password'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', {name:'Upload fixture',email,password,isAdmin})
  const session = await api().expect(200, '/auth/login', 'POST', {email,password})
  return {user,token:session.token,actor:'human:'+user.id,hash:createHash('sha256').update(session.token).digest('hex').toUpperCase()}
}
async function upload(token, owner) {
  const body = new FormData()
  body.append('file', new Blob(['upload authority '+uid()]), 'fixture.txt')
  if(owner) body.append('uploadedBy', owner)
  const response = await fetch(base+'/api/v1/attachments', {method:'POST', headers:{Authorization:'Bearer '+token},body})
  const data = await response.json()
  return {status:response.status,data}
}
const count = owner => sql(`SELECT count(*) FROM attachments WHERE uploaded_by='${owner}'`)
// The real quota lock parks the request after authentication and object storage, without test-only server hooks.
async function behind(owner, change, action) {
  const held = await heldChange(`SELECT pg_advisory_xact_lock(826407, hashtext('${owner}'));`)
  let pending
  try {
    pending=action()
    await held.blocking()
    await change()
    await held.commit()
    return await pending
  } finally {held.close(); if(pending) await pending.catch(()=>{})}
}
test('human uploads revoked after admission publish no attachment, for ordinary and admin sessions', async()=>{
  await waitForReady()
  const outcomes={}
  for(const isAdmin of [false,true]) for(const how of ['logout','disable','expiry']) {
    const h=await human(isAdmin)
    if(how==='expiry') await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '4 seconds' WHERE token_hash='${h.hash}'`)
    const change=()=>how==='expiry'
      ? until('session expired',async()=>await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${h.hash}'`)==='t',10000,50)
      : sql(how==='logout' ? `DELETE FROM human_sessions WHERE token_hash='${h.hash}'` : `UPDATE human_accounts SET enabled=false WHERE id='${h.user.id}'`)
    const result=await behind(h.actor,change,()=>upload(h.token))
    outcomes[isAdmin+' '+how]=[result.status,await count(h.actor)]
  }
  assert.deepEqual(Object.values(outcomes),Array(6).fill([403,'0']),JSON.stringify(outcomes))
  console.log('Verified: ordinary/admin logout, disable and expiry after admission publish no attachment rows.')
})
test('agent uploads recheck the exact approved credential after quota waits',async()=>{
  const outcomes={}
  for(const how of ['disable','rotate','pending']) {
    const a=await newAgent(operator,'upload-authority')
    const change=()=>sql(how==='disable' ? `UPDATE agents SET disabled_at=clock_timestamp() WHERE id='${a.id}'`
      : how==='rotate' ? `UPDATE agents SET token_hash=decode(repeat('ab',32),'hex') WHERE id='${a.id}'`
      : `UPDATE agents SET approved_at=NULL WHERE id='${a.id}'`)
    const result=await behind(a.id,change,()=>upload(a.token))
    outcomes[how]=[result.status,await count(a.id)]
  }
  assert.deepEqual(outcomes,{disable:[403,'0'],rotate:[403,'0'],pending:[403,'0']})
  console.log('Verified: revoked, rotated and unapproved agent credentials cannot finish publishing queued uploads.')
})
test('live agent and human uploads keep verified ownership and a demoted human keeps upload rights',async()=>{
  const a=await newAgent(operator,'upload-live'), h=await human(true)
  const agent=await upload(a.token,'spoof-owner')
  assert.equal(agent.status,201); assert.equal(agent.data.uploadedBy,a.id)
  const demoted=await behind(h.actor,()=>sql(`UPDATE human_accounts SET is_admin=false WHERE id='${h.user.id}'`),()=>upload(h.token,a.id))
  assert.equal(demoted.status,201); assert.equal(demoted.data.uploadedBy,h.actor)
  const op=await upload(process.env.BOARD_API_TOKEN,a.id)
  assert.equal(op.status,201); assert.equal(op.data.uploadedBy,a.id)
  console.log('Verified: live identities retain uploads, labels cannot spoof ownership, demotion is not logout, operator on-behalf still works.')
})
