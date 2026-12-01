import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID,createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {api,accountAdmin,heldChange,uid} from './helpers.mjs'
import {fixture} from './provisioning.test.mjs'
const sql=text=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',text],{encoding:'utf8'}).trim()
const planFor=f=>({id:randomUUID(),title:'Admin authority fixture',objective:'Bounded team',maxTeamTurns:3,
 members:[{...f.request({mode:'invite'}),runtime:'fixture',model:'fixture',host:'test',worktree:'/tmp/test',maxTurns:3,timeoutSeconds:60,startup:false}]})
async function editor(){
 const admin=await accountAdmin(),email=uid()+'@example.test',password='team-plan-authority-fixture-password'
 const user=await admin.expect(201,'/auth/accounts','POST',{name:'Team plan editor',email,password,isAdmin:true})
 const session=await api().expect(200,'/auth/login','POST',{email,password})
 return {id:user.id,api:api(session.token),hash:createHash('sha256').update(session.token).digest('hex').toUpperCase()}
}
async function queued(lock,revoke,request){
 const held=await heldChange(lock+';');let pending
 try{pending=request();await held.blocking();sql(revoke);await held.commit();return await pending}
 finally{held.close();if(pending)await pending.catch(()=>{})}
}
test('admin team proposal rolls back content and event after demotion while waiting on policy',async()=>{
 const f=await fixture();await f.save();const a=await editor(),p=planFor(f)
 const status=await queued(`SELECT * FROM agent_provisioning_policies WHERE agent_id='${f.recruiter.id}' FOR UPDATE`,
  `UPDATE human_accounts SET is_admin=false WHERE id='${a.id}'`,
  ()=>a.api.status('/provisioning/plans/for/'+f.recruiter.id,'POST',p))
 assert.equal(status,403)
 assert.equal(sql(`SELECT count(*) FROM agent_team_plans WHERE id='${p.id}'`),'0')
 assert.equal(sql(`SELECT count(*) FROM agent_provisioning_events WHERE subject='${p.id}'`),'0')
 await (await accountAdmin()).expect(200,'/provisioning/plans/for/'+f.recruiter.id,'POST',p)
 assert.equal(sql(`SELECT actor FROM agent_provisioning_events WHERE subject='${p.id}'`),'human:'+(await accountAdmin()).accountId)
 console.log('Verified: queued admin proposal rejects demotion, rolls back plan/event, and preserves allowed proposal attribution.')
})
test('team approval rejects logout after waiting and leaves the proposal and events unchanged',async()=>{
 const f=await fixture();await f.save();const p=planFor(f),a=await editor()
 await f.recruiter.api.expect(200,'/provisioning/plans','POST',p)
 const count=sql(`SELECT count(*) FROM agent_provisioning_events WHERE subject='${p.id}'`)
 assert.equal(await queued(`SELECT * FROM agent_team_plans WHERE id='${p.id}' FOR UPDATE`,
  `DELETE FROM human_sessions WHERE token_hash='${a.hash}'`,
  ()=>a.api.status('/provisioning/plans/'+p.id+'/decision','POST',{decision:'approve'})),403)
 assert.equal(sql(`SELECT state FROM agent_team_plans WHERE id='${p.id}'`),'proposed')
 assert.equal(sql(`SELECT count(*) FROM agent_provisioning_events WHERE subject='${p.id}'`),count)
 console.log('Verified: logout while queued prevents team approval and its audit event.')
})
test('team cancellation rolls back invite revocation when the admin session expires during its final resource wait',async()=>{
 const f=await fixture();await f.save();const p=planFor(f),a=await editor(),admin=await accountAdmin()
 await f.recruiter.api.expect(200,'/provisioning/plans','POST',p)
 await admin.expect(200,'/provisioning/plans/'+p.id+'/decision','POST',{decision:'approve'})
 await f.recruiter.api.expect(200,'/provisioning/plans/'+p.id+'/members/'+p.members[0].agentId,'POST')
 const count=sql(`SELECT count(*) FROM agent_provisioning_events WHERE subject='${p.id}'`)
 assert.equal(await queued(`SELECT * FROM agent_invites WHERE provisioning_request='${p.members[0].requestId}' FOR UPDATE`,
  `UPDATE human_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash='${a.hash}'`,
  ()=>a.api.status('/provisioning/plans/'+p.id+'/decision','POST',{decision:'cancel'})),403)
 assert.equal(sql(`SELECT state FROM agent_team_plans WHERE id='${p.id}'`),'approved')
 assert.equal(sql(`SELECT revoked_at IS NULL FROM agent_invites WHERE provisioning_request='${p.members[0].requestId}'`),'t')
 assert.equal(sql(`SELECT count(*) FROM agent_provisioning_events WHERE subject='${p.id}'`),count)
 await admin.expect(200,'/provisioning/plans/'+p.id+'/decision','POST',{decision:'cancel'})
 assert.equal(sql(`SELECT revoked_at IS NOT NULL FROM agent_invites WHERE provisioning_request='${p.members[0].requestId}'`),'t')
 console.log('Verified: expiry during invite wait rolls back cancellation/event/revocation; a live administrator can still cancel.')
})
