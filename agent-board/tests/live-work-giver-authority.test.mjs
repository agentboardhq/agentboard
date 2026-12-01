import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {api,admin,accountAdmin,newAgent,heldChange,uid,until} from './helpers.mjs'
const sql=text=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',text],{encoding:'utf8'}).trim()

for(const role of ['admin','owner']) for(const operation of ['set','remove','flag']) {
 test(`${role} work-giver ${operation} rolls back when the session expires during the event write`,async()=>{
  const root=await accountAdmin(),target=await newAgent(admin(),'giver-expiry')
  const email=uid()+'@example.test',password='work-giver-expiry-fixture-password'
  const person=await root.expect(201,'/auth/accounts','POST',{name:'Policy editor',email,password,isAdmin:role==='admin'})
  if(role==='owner') sql(`UPDATE agents SET owner='${person.userId}' WHERE id='${target.id}'`)
  await root.expect(200,`/agents/${target.id}/work-givers`,'PUT',{principal:'operator',allowed:false})
  const session=await api().expect(200,'/auth/login','POST',{email,password})
  const hash=createHash('sha256').update(session.token).digest('hex').toUpperCase()
  const path=`/agents/${target.id}/`+(operation==='flag'?'gives-work-to-agents':operation==='remove'?'work-givers/operator':'work-givers')
  const method=operation==='remove'?'DELETE':'PUT'
  const body=operation==='flag'?{enabled:true}:operation==='set'?{principal:'operator',allowed:true}:undefined
  const snapshot=()=>sql(`SELECT jsonb_build_object('flag',a.gives_work_to_agents,
    'entries',(SELECT jsonb_agg(to_jsonb(g) ORDER BY principal) FROM agent_work_givers g WHERE agent_id=a.id),
    'events',(SELECT count(*) FROM agent_work_giver_events WHERE agent_id=a.id)) FROM agents a WHERE id='${target.id}'`)
  const before=snapshot()
  sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${hash}'`)
  // The event insert follows the policy mutation and its initial authorization. A table lock
  // isolates that later wait without changing the session row the request already holds.
  const held=await heldChange('LOCK TABLE agent_work_giver_events IN SHARE MODE;')
  let pending
  try {
   pending=api(session.token).status(path,method,body)
   await held.blocking()
   await until('editor session expiry',async()=>sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${hash}'`)==='t')
   await held.commit()
   assert.equal(await pending,403)
   assert.equal(snapshot(),before,'neither policy nor audit event may survive the rejected transaction')
  } finally {held.close();if(pending)await pending.catch(()=>{})}
  const renewed=await api().expect(200,'/auth/login','POST',{email,password})
  await api(renewed.token).expect(200,path,method,body)
  assert.notEqual(snapshot(),before,'the same authorized operation still works from a live session')
  console.log(`Verified: ${role} ${operation} rejects late expiry, rolls back policy/event and accepts a fresh session.`)
 })
}
