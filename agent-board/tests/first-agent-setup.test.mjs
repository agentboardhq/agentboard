import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin as operator, api, accountAdmin, newAgent, heldChange, uid, waitForReady } from './helpers.mjs'
const sql = async text => (await promisify(execFile)('psql',['-XtA','-v','ON_ERROR_STOP=1','-c',text])).stdout.trim()
const path='/first-agent-setup'

test('setup persists explicit verified identity, rejects stale and unauthorized changes, and never treats seeded agents as verified',async()=>{
  await waitForReady()
  const admin=await accountAdmin(), agent=await newAgent(admin,'setup'), local=operator()
  const original=await admin.get(path)
  assert.equal(original.state,'pending','fresh migration does not infer completion from agents or imported wiki')
  assert.equal(await agent.api.status(path),403)
  assert.equal(await api().status(path),401)
  const reopened=await admin.expect(200,path,'PUT',{expectedVersion:original.version,action:'reopen'})
  assert.equal(reopened.state,'pending')
  assert.equal(await agent.api.status(path,'PUT',{expectedVersion:reopened.version,action:'skip'}),403)
  const unseen=await newAgent(admin,'unseen-setup')
  assert.equal(await admin.status(path,'PUT',{expectedVersion:reopened.version,action:'verify',agentId:unseen.id}),409)
  assert.equal(await admin.status(path,'PUT',{expectedVersion:reopened.version,action:'verify'}),400)
  await agent.api.get('/whoami')
  const verified=await admin.expect(200,path,'PUT',{expectedVersion:reopened.version,action:'verify',agentId:agent.id})
  assert.equal(verified.state,'complete');assert.equal(verified.agentId,agent.id)
  assert.equal(verified.updatedBy,'human:'+admin.accountId)
  assert.deepEqual(await local.get(path),verified,'progress is stored on the board, not in one session')
  assert.equal(await admin.status(path,'PUT',{expectedVersion:reopened.version,action:'skip'}),409)
  assert.equal(await admin.status(path,'PUT',{expectedVersion:verified.version,action:'skip',agentId:agent.id}),400)
  const skipped=await local.expect(200,path,'PUT',{expectedVersion:verified.version,action:'skip'})
  assert.equal(skipped.state,'skipped');assert.equal(skipped.updatedBy,'operator');assert.equal(skipped.agentId,null)
  assert.deepEqual(await admin.get(path),skipped)
  console.log('Verified: explicit observed agent only, durable skip/complete state, exact admin attribution and optimistic concurrency; agent and anonymous changes refused.')
})

test('setup save revalidates administrator authority after waiting',async()=>{
  const admin=await accountAdmin(),email=uid()+'@example.test',password='setup-revocation-test-password'
  const human=await admin.expect(201,'/auth/accounts','POST',{name:'Setup revocation fixture',email,password,isAdmin:true})
  const session=await api().expect(200,'/auth/login','POST',{email,password}),reader=api(session.token)
  const before=await admin.get(path)
  const held=await heldChange('SELECT * FROM first_agent_setup WHERE singleton FOR UPDATE;')
  let pending
  try {
    pending=reader.status(path,'PUT',{expectedVersion:before.version,action:'reopen'})
    await held.blocking()
    await sql(`UPDATE human_accounts SET is_admin=false WHERE id='${human.id}'`)
  } finally {held.close()}
  assert.equal(await pending,403)
  assert.deepEqual(await admin.get(path),before)
  console.log('Verified: demotion while waiting prevents setup write; no progress or version changes persist.')
})
