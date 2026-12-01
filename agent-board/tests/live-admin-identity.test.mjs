import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin, api, accountAdmin, newAgent, suiteOwner, heldChange, uid, waitForReady, until } from './helpers.mjs'
const exec = promisify(execFile)
const sql = async text => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout.trim()
const password = 'identity-admin-test-only-password'
async function signedAdmin() {
  const email = uid()+'@example.test'
  const user = await (await accountAdmin()).expect(201,'/auth/accounts','POST',{name:'Identity fixture',email,password,isAdmin:true})
  const session = await api().expect(200,'/auth/login','POST',{email,password})
  return {user,api:api(session.token),hash:createHash('sha256').update(session.token).digest('hex').toUpperCase()}
}
async function refused(client,path,method,body,held,afterBlocked=async()=>{}) {
  let pending
  try {
    pending=client.status(path,method,body)
    await held.blocking(); await afterBlocked(); await held.commit()
    assert.equal(await pending,403)
  } finally {held.close();if(pending)await pending.catch(()=>{})}
}
const state=id=>sql(`SELECT json_build_array(encode(token_hash,'hex'),disabled_at,approved_at,approved_by,owner,may_delegate)::text FROM agents WHERE id='${id}'`)

test('every identity administrator mutation rejects revoked authority after its resource wait',async()=>{
  await waitForReady()
  const local=admin(),owner=await suiteOwner(local)
  const cases=[['approve','POST',undefined,'disable'],['rotate','POST',undefined,'session'],['','DELETE',undefined,'demote'],
    ['owner','PUT',{userId:owner},'session'],['delegation','PUT',{mayDelegate:true},'session']]
  for(const [suffix,method,body,change] of cases) {
    const a=await signedAdmin(),target=await newAgent(local,'identity-queued')
    if(suffix==='approve')await sql(`UPDATE agents SET approved_at=NULL,approved_by=NULL WHERE id='${target.id}'`)
    const before=await state(target.id)
    const revoke=change==='disable'?`UPDATE human_accounts SET enabled=false WHERE id='${a.user.id}'`:
      change==='demote'?`UPDATE human_accounts SET is_admin=false WHERE id='${a.user.id}'`:
      `DELETE FROM human_sessions WHERE token_hash='${a.hash}'`
    const held=await heldChange(`SELECT id FROM agents WHERE id='${target.id}' FOR UPDATE; ${revoke};`)
    await refused(a.api,'/agents/'+target.id+(suffix?'/'+suffix:''),method,body,held)
    assert.equal(await state(target.id),before,`${suffix||'disable'} made no identity change`)
  }
  const a=await signedAdmin(),id='identity-new-'+uid()
  const held=await heldChange(`SELECT pg_advisory_xact_lock(492,hashtext('${id}')); DELETE FROM human_sessions WHERE token_hash='${a.hash}';`)
  await refused(a.api,'/agents','POST',{id,userId:owner},held)
  assert.equal(await sql(`SELECT count(*) FROM agents WHERE id='${id}'`),'0')
  console.log('Verified: create, approve, rotate, disable, owner and delegation changes reject stale sessions/account authority after resource waits without modifying identity.')
})

test('expiry during a later subtoken row wait rolls back agent rotation and child revocation',async()=>{
  const a=await signedAdmin(),target=await newAgent(admin(),'identity-expiry')
  await admin().expect(204,`/agents/${target.id}/delegation`,'PUT',{mayDelegate:true})
  const child=await target.api.expect(201,'/subtokens','POST',{label:'expiry-fixture',expiresInMinutes:60})
  const before=await state(target.id)
  await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
  const held=await heldChange(`SELECT id FROM agent_subtokens WHERE parent='${target.id}' FOR UPDATE;`)
  await refused(a.api,`/agents/${target.id}/rotate`,'POST',undefined,held,
    ()=>until('presented session expiry',async()=>await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`)==='t'))
  assert.equal(await state(target.id),before)
  assert.equal(await sql(`SELECT count(*) FROM agent_subtokens WHERE parent='${target.id}' AND revoked_at IS NOT NULL`),'0')
  await target.api.expect(200,'/whoami')
  await api(child.token).expect(200,'/whoami')
  console.log('Verified: expiry during child-row work rolls back both rotation and child revocation; original credentials still authenticate.')
})

test('live named and local administrators retain all identity operations and ordinary agents cannot administer them',async()=>{
  const named=(await signedAdmin()).api
  for(const client of [named,admin()]) {
    const target=await newAgent(client,'identity-control')
    await sql(`UPDATE agents SET approved_at=NULL,approved_by=NULL WHERE id='${target.id}'`)
    await client.expect(204,`/agents/${target.id}/approve`,'POST')
    await client.expect(204,`/agents/${target.id}/delegation`,'PUT',{mayDelegate:true})
    await client.expect(204,`/agents/${target.id}/owner`,'PUT',{userId:await suiteOwner(admin())})
    const rotated=await client.expect(200,`/agents/${target.id}/rotate`,'POST')
    await api(rotated.token).expect(200,'/whoami')
    assert.equal(await api(rotated.token).status(`/agents/${target.id}/delegation`,'PUT',{mayDelegate:false}),403)
    await client.expect(204,`/agents/${target.id}`,'DELETE')
    assert.equal(await api(rotated.token).status('/whoami'),401)
  }
  console.log('Verified: live named/local admin semantics are preserved and ordinary agents cannot administer identity.')
})
