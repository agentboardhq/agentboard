import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {api,admin,accountAdmin,newAgent,heldChange,uid} from './helpers.mjs'
const sql=text=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',text],{encoding:'utf8'}).trim()
for(const operation of ['assign','remove']) for(const revoke of ['logout','demote','expire']){
 test(`role ${operation} rejects administrator ${revoke} committed during its row wait`,async()=>{
  const root=await accountAdmin(),target=await newAgent(admin(),'role-authority'),project='role-'+uid()
  await admin().expect(201,'/projects','POST',{id:project,name:project})
  if(operation==='remove') await target.api.expect(201,`/projects/${project}/roles`,'POST',{agentId:target.id,role:'auditor'})
  const email=uid()+'@example.test',password='role-authority-fixture-password'
  const person=await root.expect(201,'/auth/accounts','POST',{name:'Role editor',email,password,isAdmin:true})
  const session=await api().expect(200,'/auth/login','POST',{email,password})
  const hash=createHash('sha256').update(session.token).digest('hex').toUpperCase()
  const lock=operation==='assign'?`SELECT id FROM agents WHERE id='${target.id}' FOR UPDATE`:
    `SELECT * FROM project_roles WHERE project_id='${project}' AND agent_id='${target.id}' FOR UPDATE`
  const path=`/projects/${project}/roles`+(operation==='remove'?`/${target.id}/auditor`:'')
  const method=operation==='remove'?'DELETE':'POST',body=operation==='assign'?{agentId:target.id,role:'auditor'}:undefined
  const held=await heldChange(lock+';');let pending
  try{
   pending=api(session.token).status(path,method,body);await held.blocking()
   sql(revoke==='demote'?`UPDATE human_accounts SET is_admin=false WHERE id='${person.id}'`:
    revoke==='logout'?`DELETE FROM human_sessions WHERE token_hash='${hash}'`:
    `UPDATE human_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash='${hash}'`)
   await held.commit();assert.equal(await pending,403)
   assert.equal(sql(`SELECT count(*) FROM project_roles WHERE project_id='${project}' AND agent_id='${target.id}'`),operation==='assign'?'0':'1')
  }finally{held.close();if(pending)await pending.catch(()=>{})}
  await root.expect(operation==='assign'?201:204,path,method,body)
  console.log(`Verified: ${operation} after ${revoke} rolls back; a live administrator can still edit roles.`)
 })
}
