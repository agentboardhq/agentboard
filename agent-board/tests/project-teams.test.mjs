import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {admin,api,accountAdmin,heldChange,uid,waitForReady,newAgent} from './helpers.mjs'
const sql=s=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',s],{encoding:'utf8'}).trim()
test('project teams are explicit shared associations with conditional admin edits and no inferred roles',async()=>{
 await waitForReady();const a=admin(),p='pt-'+uid(),other='pt-'+uid(),t='pt-'+uid()
 for(const id of [p,other])await a.expect(201,'/projects','POST',{id,name:id})
 await a.expect(201,'/teams','POST',{id:t,name:t})
 const base='/projects/'+p+'/teams',reader=await newAgent(a,'pt-reader')
 assert.deepEqual(await reader.api.get(base),{version:0,teamIds:[]})
 await reader.api.expect(403,base+'/'+t,'PUT',{expectedVersion:0,linked:true})
 for(const body of [{linked:true},{expectedVersion:0},{expectedVersion:-1,linked:true}])await a.expect(400,base+'/'+t,'PUT',body)
 await a.expect(404,base+'/missing-team','PUT',{expectedVersion:0,linked:true})
 await a.expect(200,base+'/'+t,'PUT',{expectedVersion:0,linked:true})
 await a.expect(409,base+'/'+t,'PUT',{expectedVersion:0,linked:false})
 await a.expect(200,'/projects/'+other+'/teams/'+t,'PUT',{expectedVersion:0,linked:true})
 assert.deepEqual(await a.get(base),{version:1,teamIds:[t]})
 assert.equal(sql(`SELECT count(*) FROM project_roles WHERE project_id='${p}'`),'0')
 sql(`UPDATE teams SET archived_at=now() WHERE id='${t}'`)
 await a.expect(409,base+'/'+t,'PUT',{expectedVersion:1,linked:true})
 await a.expect(200,base+'/'+t,'PUT',{expectedVersion:1,linked:false})
 assert.deepEqual(await a.get(base),{version:2,teamIds:[]})
 assert.deepEqual((await a.get('/projects/'+other+'/teams')).teamIds,[t])
 console.log('Verified: explicit associations preserve shared teams, reject stale/unauthorized edits, allow archived removal and create no individual roles.')
})
test('project team saves reject an administrator demoted while waiting for a resource',async()=>{
 const a=admin(),p='pt-race-'+uid(),t='pt-race-'+uid(),email=uid()+'@example.test',password='project-team-admin-password'
 await a.expect(201,'/projects','POST',{id:p,name:p});await a.expect(201,'/teams','POST',{id:t,name:t})
 const user=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{email,password,name:'Team admin',isAdmin:true})
 const session=await api().expect(200,'/auth/login','POST',{email,password})
 const held=await heldChange(`SELECT id FROM projects WHERE id='${p}' FOR UPDATE;`);let pending
 try{pending=api(session.token).status('/projects/'+p+'/teams/'+t,'PUT',{expectedVersion:0,linked:true})
  await held.blocking();sql(`UPDATE human_accounts SET is_admin=false WHERE id='${user.id}'`);await held.commit()
  assert.equal(await pending,403);assert.deepEqual(await a.get('/projects/'+p+'/teams'),{version:0,teamIds:[]})
 }finally{held.close();if(pending)await pending.catch(()=>{})}
 console.log('Verified: project team writes cannot retain administrator authority across a resource wait.')
})
