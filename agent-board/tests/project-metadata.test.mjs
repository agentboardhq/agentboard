import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {admin,api,accountAdmin,heldChange,uid,waitForReady,newAgent} from './helpers.mjs'
const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()
test('project metadata is admin only, conditional, validated and keeps stable references in single project mode',async()=>{
 await waitForReady();const a=admin(),id='metadata-'+uid()
 await a.expect(201,'/projects','POST',{id,name:'Original'})
 const body={name:' Updated ',description:'Description',expectedName:'Original',expectedDescription:''}
 const agent=await newAgent(a,'metadata-reader');await agent.api.expect(403,'/projects/'+id,'PUT',body)
 for(const patch of [{name:null},{description:null},{name:' '},{name:'x'.repeat(161)},{description:'x'.repeat(1001)},{expectedName:null},{expectedDescription:null}])await a.expect(400,'/projects/'+id,'PUT',{...body,...patch})
 for(const key of ['name','description','expectedName','expectedDescription']){const missing={...body};delete missing[key];await a.expect(400,'/projects/'+id,'PUT',missing)}
 await a.expect(404,'/projects/missing-'+uid(),'PUT',body)
 sql(`UPDATE board_project_mode SET project_id='${id}' WHERE singleton`)
 try{assert.deepEqual(await a.expect(200,'/projects/'+id,'PUT',body),{id,name:'Updated',description:'Description'})}
 finally{sql('UPDATE board_project_mode SET project_id=NULL WHERE singleton')}
 await a.expect(409,'/projects/'+id,'PUT',body)
 assert.deepEqual((await a.get('/projects')).items.find(p=>p.id===id),{id,name:'Updated',description:'Description'})
 console.log('Verified: conditional admin-only metadata edits preserve IDs, validate input and work in dedicated project mode.')
})
test('project metadata refuses an administrator demoted while awaiting the project row',async()=>{
 const a=admin(),id='metadata-race-'+uid(),email=uid()+'@example.test',password='metadata-admin-test-password'
 await a.expect(201,'/projects','POST',{id,name:'Original'})
 const user=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{email,password,name:'Metadata admin',isAdmin:true})
 const session=await api().expect(200,'/auth/login','POST',{email,password})
 const held=await heldChange(`SELECT id FROM projects WHERE id='${id}' FOR UPDATE;`);let pending
 try{
  pending=api(session.token).status('/projects/'+id,'PUT',{name:'Wrong',description:'',expectedName:'Original',expectedDescription:''})
  await held.blocking();sql(`UPDATE human_accounts SET is_admin=false WHERE id='${user.id}'`);await held.commit()
  assert.equal(await pending,403);assert.equal(sql(`SELECT name FROM projects WHERE id='${id}'`),'Original')
 }finally{held.close();if(pending)await pending.catch(()=>{})}
 console.log('Verified: project row waits cannot preserve revoked administrator authority.')
})
