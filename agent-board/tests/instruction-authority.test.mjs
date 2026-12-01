import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { api, accountAdmin, heldChange, newAgent, uid, until, waitForReady } from './helpers.mjs'
const exec=promisify(execFile)
const sql=async text=>(await exec('psql',['-XtA','-v','ON_ERROR_STOP=1','-c',text])).stdout.trim()

test('expired instruction editors cannot publish board edits, agent edits or restores after a revision wait',async()=>{
 await waitForReady()
 const admin=await accountAdmin(), outcomes={}
 for(const mode of ['board','agent','restore']) {
  const a=await newAgent(admin,'instruction-expiry')
  const query=mode==='board'?'':'?agentId='+a.id
  let bundle=await admin.get('/instructions/effective'+query)
  if(mode==='restore') {
   await admin.expect(200,'/instructions'+query,'PUT',{expectedVersion:0,expectedSharedVersion:bundle.shared.version,markdown:'First version'})
   await admin.expect(200,'/instructions'+query,'PUT',{expectedVersion:1,expectedSharedVersion:bundle.shared.version,markdown:'Second version'})
   bundle=await admin.get('/instructions/effective'+query)
  }
  const document=mode==='board'?bundle.shared:bundle.agent
  const history=await admin.get('/instructions/history'+query)
  const email=uid()+'@example.test',password='instruction-expiry-fixture-password'
  await admin.expect(201,'/auth/accounts','POST',{name:'Expiring editor',email,password,isAdmin:true})
  const session=await api().expect(200,'/auth/login','POST',{email,password}),editor=api(session.token)
  const hash=createHash('sha256').update(session.token).digest('hex').toUpperCase()
  await sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '4 seconds' WHERE token_hash='${hash}'`)
  // This is a real possible late wait: history maintenance holds the revision table while the
  // editor already holds account/session locks. Only elapsed time changes its authority.
  const held=await heldChange('LOCK TABLE instruction_revisions IN SHARE MODE;')
  let pending,status
  try {
   pending=editor.status('/instructions'+query,'PUT',{expectedVersion:document.version,expectedSharedVersion:bundle.shared.version,...(mode==='restore'?{restoreVersion:1}:{markdown:'Should roll back'})})
   await held.blocking()
   await until('editor expired',async()=>await sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${hash}'`)==='t',10000,50)
   await held.commit();status=await pending
  } finally {held.close();if(pending)await pending.catch(()=>{})}
  const after=await admin.get('/instructions/effective'+query)
  outcomes[mode]=[status,JSON.stringify(mode==='board'?after.shared:after.agent)===JSON.stringify(document),JSON.stringify(await admin.get('/instructions/history'+query))===JSON.stringify(history)]
 }
 assert.deepEqual(outcomes,{board:[403,true,true],agent:[403,true,true],restore:[403,true,true]})
 console.log('Verified: expiry during revision waits rolls back board edits, agent edits and restores, including history/version changes.')
})
