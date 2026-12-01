
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {admin,api,newAgent,uid,waitForReady,writeHeadroom} from './helpers.mjs'
async function fixture(maxAgents=10) {
 await waitForReady()
 const op=admin(), recruiter=await newAgent(op,'recruiter'), project='hr-'+uid(),team='hr-team-'+uid()
 await op.expect(201,'/projects','POST',{id:project,name:project})
 await recruiter.api.expect(201,'/teams','POST',{id:team,name:team})
 const policy={mayCreateAgents:true,projects:[project],teams:[team],roles:['implementer','validator'],modes:['invite','direct'],maxAgents,maxInviteMinutes:60}
 const save=(p=policy,expectedVersion=0)=>op.expect(204,'/provisioning/policy/'+recruiter.id,'PUT',{policy:p,expectedVersion})
 const request=(over={})=>({requestId:randomUUID(),agentId:'recruit-'+uid(),purpose:'bounded test recruitment',project,team,role:'implementer',mode:'invite',expiresInMinutes:30,...over})
 return {op,recruiter,project,team,policy,save,request}
}
test('recruitment defaults off and neither self-grants nor unsupported inherited privileges are accepted',async()=>{
 const f=await fixture()
 assert.equal((await f.recruiter.api.get('/whoami')).provisioning.policy.mayCreateAgents,false)
 await f.recruiter.api.expect(403,'/provisioning/requests','POST',f.request())
 await f.recruiter.api.expect(403,'/provisioning/policy/'+f.recruiter.id,'PUT',{policy:f.policy,expectedVersion:0})
 await f.save()
 for(const over of [{role:'auditor'},{project:'missing'},{team:'missing'},{expiresInMinutes:61}])
 await f.recruiter.api.expect(403,'/provisioning/requests','POST',f.request(over))
 await f.recruiter.api.expect(400,'/provisioning/requests','POST',{...f.request(),isAdmin:true})
 await f.op.expect(400,'/provisioning/policy/'+f.recruiter.id,'PUT',{expectedVersion:1,policy:{...f.policy,connectionGrants:['all']}})
 await f.op.expect(409,'/provisioning/policy/'+f.recruiter.id,'PUT',{expectedVersion:0,policy:f.policy})
 console.log('Verified: recruitment is default deny, operator-controlled, strictly parsed and bounded by current grants.')
})
test('fixed invite identity remains pending and cannot inherit recruitment or connection authority',async()=>{
 const f=await fixture();await f.save();const s=f.request()
 const inv=await f.recruiter.api.expect(201,'/provisioning/requests','POST',s)
 await api(inv.token).expect(409,'/invites/redeem','POST',{agentId:'spoof-'+uid()})
 const created=await api(inv.token).expect(201,'/invites/redeem','POST',{agentId:s.agentId})
 const child=api(created.token);const who=await child.get('/whoami')
 assert.equal(who.agentId,s.agentId);assert.equal(who.pending,true)
 await child.expect(403,'/provisioning/requests','POST',f.request())
 await f.op.expect(204,'/agents/'+s.agentId+'/approve','POST')
 const approved=await child.get('/whoami')
 assert.equal(approved.provisioning.policy.mayCreateAgents,false)
 assert.ok(approved.teams.includes(f.team))
 assert.ok(approved.roles.some(r=>r.project===f.project&&r.role===s.role))
 await child.expect(403,'/provisioning/requests','POST',f.request())
 assert.equal((await f.recruiter.api.get('/provisioning/requests')).filter(x=>x.id===inv.id).length,1)
 const replay=await f.recruiter.api.expect(200,'/provisioning/requests','POST',s)
 assert.equal(replay.id,inv.id);assert.equal(replay.token,undefined)
 await f.recruiter.api.expect(409,'/provisioning/requests','POST',{...s,purpose:'different'})
 console.log('Verified: a fixed single-use invite creates one pending identity with explicit team/role and no onward authority.')
})
test('policy replacement invalidates outstanding invites and parent revocation prevents redemption',async()=>{
 const f=await fixture();await f.save();const s=f.request()
 const inv=await f.recruiter.api.expect(201,'/provisioning/requests','POST',s)
 await f.save({...f.policy,mayCreateAgents:false},1)
 await api(inv.token).expect(401,'/invites/redeem','POST',{agentId:s.agentId})
 await f.recruiter.api.expect(403,'/provisioning/requests','POST',f.request())
 await f.save(f.policy,2)
 const s2=f.request(), inv2=await f.recruiter.api.expect(201,'/provisioning/requests','POST',s2)
 await f.op.expect(204,'/agents/'+f.recruiter.id,'DELETE')
 assert.ok([401,409].includes(await api(inv2.token).status('/invites/redeem','POST',{agentId:s2.agentId})))
 console.log('Verified: outstanding invites fail after allowance replacement and disabled parents cannot recruit through old secrets.')
})
test('concurrent recruitment respects lifetime quota and direct retries never create a second agent',async()=>{
 const f=await fixture(1);await f.save()
 const a=f.request({mode:'direct'}),b=f.request({mode:'direct'})
 const results=await Promise.all([a,b].map(s=>f.recruiter.api.send('/provisioning/requests','POST',s)))
 assert.deepEqual(results.map(r=>r.status).sort(),[201,409])
 const winner=results[0].status===201?0:1
 const body=await results[winner].json();await results[1-winner].text()
 assert.equal((await api(body.agent.token).get('/whoami')).pending,true)
 const retry=await f.recruiter.api.expect(200,'/provisioning/requests','POST',[a,b][winner])
 assert.equal(retry.agentId,body.agent.id);assert.equal(retry.token,undefined)
 console.log('Verified: serialized quota checks bound concurrent direct provisioning and retries expose no secret or duplicate agent.')
})
export {fixture}


test('recruiters revoke only their own open invitations and can disable an allowance after team archival',async()=>{
 const f=await fixture();await f.save();const s=f.request()
 const inv=await f.recruiter.api.expect(201,'/provisioning/requests','POST',s)
 const stranger=await newAgent(f.op,'not-inviter')
 await stranger.api.expect(404,'/provisioning/requests/'+inv.id,'DELETE')
 await f.recruiter.api.expect(204,'/provisioning/requests/'+inv.id,'DELETE')
 await api(inv.token).expect(401,'/invites/redeem','POST',{agentId:s.agentId})
 await f.recruiter.api.expect(200,'/teams/'+f.team+'/archive','POST')
 await f.save({...f.policy,mayCreateAgents:false,expiresAt:'2000-01-01T00:00:00Z'},1)
 assert.equal((await f.recruiter.api.get('/whoami')).provisioning.effectiveMayCreateAgents,false)
 console.log('Verified: invite revocation is creator-scoped and stale team/expiry settings do not obstruct disabling recruitment.')
})
test('policy expiry closes creation and redemption even when the configured checkbox remains on',async()=>{
 const f=await fixture()
 await writeHeadroom(f.op.token,1)
 const deadline=new Date(Date.now()+2500).toISOString()
 await f.save({...f.policy,expiresAt:deadline})
 const s=f.request(),inv=await f.recruiter.api.expect(201,'/provisioning/requests','POST',s)
 await new Promise(r=>setTimeout(r,Math.max(0,Date.parse(deadline)-Date.now()+100)))
 assert.equal((await f.recruiter.api.get('/whoami')).provisioning.effectiveMayCreateAgents,false)
 await f.recruiter.api.expect(403,'/provisioning/requests','POST',f.request())
 await api(inv.token).expect(409,'/invites/redeem','POST',{agentId:s.agentId})
 console.log('Verified: effective allowance and both mint/redemption boundaries honor policy expiry.')
})
