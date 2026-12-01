import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin, api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'
const exec=promisify(execFile), operator=admin()
const sql=async q=>(await exec('psql',['-XtA','-v','ON_ERROR_STOP=1','-c',q])).stdout.trim()
async function human(isAdmin=false) {
  const email=uid()+'@example.test',password='dependency-authority-test-password'
  const u=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{name:'Dependency fixture',email,password,isAdmin})
  const s=await api().expect(200,'/auth/login','POST',{email,password})
  return {api:api(s.token),id:'human:'+u.id,user:u.id,hash:createHash('sha256').update(s.token).digest('hex').toUpperCase()}
}
let f
async function fixture() {
  if(f)return f
  const owner=await newAgent(operator,'dependency-owner'), channel='dependency-authority-'+uid()
  await operator.expect(201,'/channels','POST',{name:channel})
  const task=()=>owner.api.expect(201,'/tasks','POST',{channel,title:'Dependency',createdBy:owner.id,body:'',clientTaskId:randomUUID()})
  return f={owner,task}
}
const state=id=>sql(`SELECT jsonb_build_object('edges',(SELECT jsonb_agg(d ORDER BY depends_on_id) FROM task_dependencies d WHERE task_id=${id}),'events',(SELECT jsonb_agg(e ORDER BY id) FROM task_events e WHERE task_id=${id} AND event IN ('dep_added','dep_removed'))) `)
async function across(lock,during,request) {
  const h=await heldChange(lock);let p
  try { p=request();await h.blocking();await during();await h.commit();return await p }
  finally {h.close();if(p)await p.catch(()=>{})}
}
const request=(a,t,b,remove)=>remove ? a.api.status(`/tasks/${t}/dependencies/${b}?agent=${encodeURIComponent(a.id)}`,'DELETE') : a.api.status(`/tasks/${t}/dependencies`,'POST',{agent:a.id,dependsOnId:b})

test('dependency changes reject former holders and demoted administrators after their actual waits',async()=>{
  await waitForReady();const f=await fixture(),outcomes={}
  for(const how of ['holder','admin']) for(const remove of [false,true]) {
    const a=how==='admin'?await human(true):await newAgent(operator,'dep-holder'),t=await f.task(),b=await f.task()
    if(how==='holder')await a.api.expect(200,`/tasks/${t.id}/claim`,'POST',{agent:a.id,leaseSeconds:600})
    if(remove)await f.owner.api.expect(200,`/tasks/${t.id}/dependencies`,'POST',{agent:f.owner.id,dependsOnId:b.id})
    const before=await state(t.id)
    // Hold the resource and (for DELETE) edge: even the old unlocked authorization reaches a real wait.
    const lock=`SELECT id FROM tasks WHERE id=${t.id} FOR UPDATE; ${how==='holder'?`UPDATE tasks SET assignee='${f.owner.id}' WHERE id=${t.id};`:''} ${remove?`SELECT * FROM task_dependencies WHERE task_id=${t.id} FOR UPDATE;`:''}`
    const status=await across(lock,()=>how==='admin'?sql(`UPDATE human_accounts SET is_admin=false WHERE id='${a.user}'`):Promise.resolve(),()=>request(a,t.id,b.id,remove))
    outcomes[how+' '+remove]=[status,await state(t.id)===before]
  }
  assert.deepEqual(outcomes,Object.fromEntries(Object.keys(outcomes).map(k=>[k,[403,true]])))
  console.log('Verified: dependency edits decide holder/admin authority after waits and leave no edge or event on refusal.')
})

test('expired holder leases and revoked creator sessions cannot edit dependencies',async()=>{
  const f=await fixture(),outcomes={}
  for(const how of ['lease','session'])for(const remove of [false,true]){
    const a=await human(),t=await f.task(),b=await f.task()
    if(how==='lease')await a.api.expect(200,`/tasks/${t.id}/claim`,'POST',{agent:a.id,leaseSeconds:600})
    else await sql(`UPDATE tasks SET created_by='${a.id}' WHERE id=${t.id}`)
    if(remove)assert.equal(await request({id:f.owner.id,api:operator},t.id,b.id,false),200)
    if(how==='lease')await sql(`UPDATE tasks SET lease_expires_at=clock_timestamp()+interval '3 seconds' WHERE id=${t.id}`)
    const before=await state(t.id)
    const during=how==='session'?()=>sql(`DELETE FROM human_sessions WHERE token_hash='${a.hash}'`):()=>until('holder expires',async()=>await sql(`SELECT lease_expires_at<=clock_timestamp() FROM tasks WHERE id=${t.id}`)==='t',10000,25)
    const status=await across(`SELECT id FROM tasks WHERE id=${t.id} FOR UPDATE; ${remove?`SELECT * FROM task_dependencies WHERE task_id=${t.id} FOR UPDATE;`:''}`,during,()=>request(a,t.id,b.id,remove))
    outcomes[how+' '+remove]=[status,await state(t.id)===before]
  }
  assert.deepEqual(outcomes,Object.fromEntries(Object.keys(outcomes).map(k=>[k,[403,true]])))
  console.log('Verified: dependency authority uses the post-wait lease clock and refuses revoked human creator sessions.')
})

test('live creators holders and administrators retain dependency edits and concurrent cross-links cannot deadlock',async()=>{
  const f=await fixture()
  for(const role of ['creator','holder','admin']){
    const a=role==='creator'?f.owner:role==='admin'?await human(true):await newAgent(operator,'dep-live'),t=await f.task(),b=await f.task()
    if(role==='holder')await a.api.expect(200,`/tasks/${t.id}/claim`,'POST',{agent:a.id,leaseSeconds:600})
    assert.equal(await request(a,t.id,b.id,false),200);assert.equal(await request(a,t.id,b.id,true),200)
  }
  const a=await f.task(),b=await f.task()
  const results=await Promise.all([request(f.owner,a.id,b.id,false),request(f.owner,b.id,a.id,false)])
  assert.deepEqual(results.sort(),[200,409])
  console.log('Verified: live authority remains usable, and concurrent opposite dependency additions preserve acyclicity without a lock-order failure.')
})

test('a holder lease expiring behind the graph lock is rechecked after the graph write', async () => {
  const f=await fixture(), a=await newAgent(operator,'dep-clock'),t=await f.task(),b=await f.task()
  await a.api.expect(200,`/tasks/${t.id}/claim`,'POST',{agent:a.id,leaseSeconds:600})
  await sql(`UPDATE tasks SET lease_expires_at=clock_timestamp()+interval '3 seconds' WHERE id=${t.id}`)
  const before=await state(t.id)
  const result=await across('SELECT pg_advisory_xact_lock(826405);',()=>until('lease expires behind graph lock',async()=>await sql(`SELECT lease_expires_at<=clock_timestamp() FROM tasks WHERE id=${t.id}`)==='t',10000,25),()=>request(a,t.id,b.id,false))
  assert.equal(result,403);assert.equal(await state(t.id),before)
  console.log('Verified: acquiring the task lock before the graph wait does not preserve an expired holder lease.')
})

test('a human holder lease expiring behind the session gate cannot edit dependencies',async()=>{
  const f=await fixture(),a=await human(),t=await f.task(),b=await f.task()
  await a.api.expect(200,`/tasks/${t.id}/claim`,'POST',{agent:a.id,leaseSeconds:600})
  await sql(`UPDATE tasks SET lease_expires_at=clock_timestamp()+interval '3 seconds' WHERE id=${t.id}`)
  const before=await state(t.id)
  const status=await across(`SELECT id FROM human_accounts WHERE id='${a.user}' FOR UPDATE;`,()=>until('lease expires during session wait',async()=>await sql(`SELECT lease_expires_at<=clock_timestamp() FROM tasks WHERE id=${t.id}`)==='t',10000,25),()=>request(a,t.id,b.id,false))
  assert.equal(status,403);assert.equal(await state(t.id),before)
  console.log('Verified: a live session does not preserve a holder lease that expired while session authority was locked.')
})
