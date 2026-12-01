import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin, api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'
const exec = promisify(execFile)
const sql = async q => (await exec('psql', ['-XtA', '-v', 'ON_ERROR_STOP=1', '-c', q])).stdout.trim()
const operator = admin()
async function human(isAdmin = false) {
  const email = uid() + '@example.test', password = 'revoked-session-test-password'
  const user = await (await accountAdmin()).expect(201, '/auth/accounts', 'POST', { name: 'Session fixture', email, password, isAdmin })
  const session = await api().expect(200, '/auth/login', 'POST', { email, password })
  return { api: api(session.token), actor: 'human:' + user.id, id: user.id, hash: createHash('sha256').update(session.token).digest('hex').toUpperCase() }
}
let channel
async function task(a, extra = {}) {
  if (!channel) { channel = 'session-writes-' + uid(); await operator.expect(201, '/channels', 'POST', { name: channel }) }
  return a.api.expect(201, '/tasks', 'POST', { channel, title: 'Session task', body: '', createdBy: a.actor, clientTaskId: randomUUID(), ...extra })
}
async function across(lockSql, during, request) {
  const held = await heldChange(lockSql)
  let pending
  try { pending = request(); await held.blocking(); await during(); await held.commit(); return await pending }
  finally { held.close(); if (pending) await pending.catch(() => {}) }
}
const snapshot = id => sql(`SELECT jsonb_build_object('row',to_jsonb(t),'events',(SELECT jsonb_agg(e ORDER BY id) FROM task_events e WHERE task_id=t.id),'revisions',(SELECT jsonb_agg(r) FROM task_revisions r WHERE task_id=t.id),'deps',(SELECT jsonb_agg(d) FROM task_dependencies d WHERE task_id=t.id)) FROM tasks t WHERE id=${id}`)
const logout = a => sql(`DELETE FROM human_sessions WHERE token_hash='${a.hash}'`)

test('ordinary human task writes roll back their rows and history after logout during a row wait', async () => {
  await waitForReady()
  const outcomes = {}
  for (const route of ['priority', 'content', 'paths', 'claim', 'heartbeat', 'complete', 'release', 'cancel', 'create']) {
    const a = await human(), t = await task(a)
    if (['heartbeat','complete','release'].includes(route)) await a.api.expect(200, `/tasks/${t.id}/claim`, 'POST', { agent: a.actor, leaseSeconds: 600 })
    const before = await snapshot(t.id), childId = randomUUID()
    const edits = { priority: { priority:'high', expectedVersion:t.version }, content:{ title:'must roll back', expectedVersion:t.version }, paths:{ pathPrefixes:['session-'+uid()+'/'],expectedVersion:t.version } }
    const status = await across(`SELECT id FROM tasks WHERE id=${t.id} FOR UPDATE;`, () => logout(a), () => route === 'create'
      ? a.api.status('/tasks','POST',{ channel,title:'Revoked child',body:'',createdBy:a.actor,parentId:t.id,clientTaskId:childId })
      : a.api.status(`/tasks/${t.id}/${route}`, edits[route] ? 'PUT':'POST', { agent:a.actor,leaseSeconds:600,...edits[route] }))
    outcomes[route] = [status, (await snapshot(t.id)) === before, await sql(`SELECT count(*) FROM tasks WHERE client_task_id='${childId}'`)]
  }
  assert.deepEqual(outcomes, Object.fromEntries(Object.keys(outcomes).map(k => [k,[403,true,'0']])))
  console.log('Verified: every ordinary-human task transition refuses a logged-out session and preserves rows, revisions, events and children.')
})

test('disabled or expired human sessions cannot change priority or transfer their owned project', async () => {
  const outcomes = {}, target = await newAgent(operator,'session-target')
  for (const how of ['disable','expiry','logout']) for (const resource of ['task','project']) {
    const a = await human()
    let id, path, body, lock, before, read
    if (resource==='task') {
      const t=await task(a); id=t.id; path=`/tasks/${id}/priority`;body={agent:a.actor,priority:'high',expectedVersion:t.version}; lock=`SELECT id FROM tasks WHERE id=${id} FOR UPDATE;`;read=()=>snapshot(id)
    } else {
      id='session-project-'+uid(); await operator.expect(201,'/projects','POST',{id,name:id})
      path='/ownership/project?id='+id
      await operator.expect(200,path,'PUT',{ownerId:a.actor,expectedVersion:0,reason:'fixture'})
      body={ownerId:target.id,expectedVersion:1,reason:'must roll back'}; lock=`SELECT id FROM projects WHERE id='${id}' FOR UPDATE;`
      read=()=>sql(`SELECT jsonb_build_object('owner',owner_id,'version',ownership_version,'events',(SELECT jsonb_agg(e ORDER BY version) FROM item_ownership_events e WHERE resource_key=p.ownership_key)) FROM projects p WHERE id='${id}'`)
    }
    before=await read()
    if(how==='expiry') await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${a.hash}'`)
    const revoke = how==='disable' ? ()=>sql(`UPDATE human_accounts SET enabled=false WHERE id='${a.id}'`) : how==='logout' ? ()=>logout(a)
      : ()=>until('session expires',async()=>await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${a.hash}'`)==='t',10000,25)
    const status=await across(lock,revoke,()=>a.api.status(path,'PUT',body))
    outcomes[how+' '+resource]=[status,await read()===before]
  }
  assert.deepEqual(outcomes,Object.fromEntries(Object.keys(outcomes).map(k=>[k,[403,true]])))
  console.log('Verified: disabled, expired and logged-out humans cannot use creator or owner rights after waiting.')
})

test('live ordinary human sessions retain task transitions and ownership transfers',async()=>{
  const a=await human(),target=await newAgent(operator,'live-session-target')
  let t=await task(a)
  t=await a.api.expect(200,`/tasks/${t.id}/priority`,'PUT',{agent:a.actor,priority:'high',expectedVersion:t.version})
  t=await a.api.expect(200,`/tasks/${t.id}/content`,'PUT',{agent:a.actor,title:'Allowed',expectedVersion:t.version})
  t=await a.api.expect(200,`/tasks/${t.id}/paths`,'PUT',{agent:a.actor,pathPrefixes:['allowed-'+uid()+'/'],expectedVersion:t.version})
  await a.api.expect(200,`/tasks/${t.id}/claim`,'POST',{agent:a.actor,leaseSeconds:600})
  await a.api.expect(200,`/tasks/${t.id}/heartbeat`,'POST',{agent:a.actor,leaseSeconds:600})
  await a.api.expect(200,`/tasks/${t.id}/release`,'POST',{agent:a.actor})
  await a.api.expect(200,`/tasks/${t.id}/claim`,'POST',{agent:a.actor,leaseSeconds:600})
  await a.api.expect(200,`/tasks/${t.id}/complete`,'POST',{agent:a.actor})
  t=await task(a);await a.api.expect(200,`/tasks/${t.id}/cancel`,'POST',{agent:a.actor})
  const id='live-session-project-'+uid();await operator.expect(201,'/projects','POST',{id,name:id})
  const route='/ownership/project?id='+id
  await operator.expect(200,route,'PUT',{ownerId:a.actor,expectedVersion:0,reason:'fixture'})
  await a.api.expect(200,route,'PUT',{ownerId:target.id,expectedVersion:1,reason:'allowed'})
  console.log('Verified: live ordinary human sessions keep creator, holder and owner actions without administrator rights.')
})
