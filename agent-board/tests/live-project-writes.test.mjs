import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {admin,api,accountAdmin,heldChange,uid,until,waitForReady} from './helpers.mjs'
const operator=admin()
const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()
async function human(){
 const email=uid()+'@example.test',password='project-session-fixture-password'
 const user=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{name:'Project fixture',email,password,isAdmin:false})
 const session=await api().expect(200,'/auth/login','POST',{email,password})
 return {client:api(session.token),hash:createHash('sha256').update(session.token).digest('hex').toUpperCase(),id:user.id}
}
async function project(){const id='project-race-'+uid();await operator.expect(201,'/projects','POST',{id,name:id});return id}
async function fixture(kind){
 const id='project-race-'+uid()
 if(kind==='create')return {lock:'LOCK TABLE projects IN SHARE MODE;',request:c=>c.status('/projects','POST',{id,name:id}),unchanged:()=>sql(`SELECT count(*) FROM projects WHERE id='${id}'`)==='0'}
 const source=await project(),target=await project(),name='channel-race-'+uid()
 await operator.expect(201,'/channels?project='+source,'POST',{name})
 return {lock:`SELECT name FROM channels WHERE name='${name}' FOR UPDATE;`,request:c=>c.status('/channels/'+name+'/project','PUT',{targetProject:target,expectedProject:source}),unchanged:()=>sql(`SELECT project_id FROM channels WHERE name='${name}'`)===source}
}
async function across(lock,during,request){
 const held=await heldChange(lock);let pending
 try{pending=request();await held.blocking();if(during)await during();await held.commit();return await pending}
 finally{held.close();if(pending)await pending.catch(()=>{})}
}
for(const kind of ['create','assign'])for(const how of ['logout','expiry'])test(`project ${kind} rolls back when its human session ${how} wins during a wait`,async()=>{
 await waitForReady()
 const f=await fixture(kind),h=await human()
 if(how==='expiry')sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${h.hash}'`)
 const during=how==='logout'?async()=>sql(`DELETE FROM human_sessions WHERE token_hash='${h.hash}'`):()=>until('human expiry',async()=>sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${h.hash}'`)==='t')
 assert.equal(await across(f.lock,during,()=>f.request(h.client)),403)
 assert.equal(f.unchanged(),true)
 const live=await human();assert.equal(await f.request(live.client),kind==='create'?201:200)
 console.log(`Verified: ${kind} rejects ${how} after waits without mutation; a fresh human session succeeds.`)
})
for(const kind of ['create','assign'])test(`project ${kind} cannot cross a committed switch to single-project mode`,async()=>{
 const f=await fixture(kind),dedicated=await project()
 try{
  assert.equal(await across(f.lock+` UPDATE board_project_mode SET project_id='${dedicated}' WHERE singleton;`,null,()=>f.request(operator)),409)
  assert.equal(f.unchanged(),true)
 }finally{sql('UPDATE board_project_mode SET project_id=NULL WHERE singleton')}
 assert.equal(await f.request(operator),kind==='create'?201:200)
 console.log(`Verified: ${kind} respects a mode switch that commits first and works again in multi-project mode.`)
})
