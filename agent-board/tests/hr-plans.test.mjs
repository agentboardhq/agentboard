
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {api,newAgent} from './helpers.mjs'
import {fixture} from './provisioning.test.mjs'
const planFor=f=>({id:randomUUID(),title:'Small engineering team',objective:'Build and independently check a bounded feature',maxTeamTurns:6,
 members:[{...f.request({mode:'direct'}),runtime:'fixture',model:'fixture-model',host:'isolated-test',worktree:'/tmp/isolated',maxTurns:3,timeoutSeconds:60,startup:false,responsibilities:'implement and report',reuseExisting:false}]})
test('immutable HR plans require operator approval and runtime reports pin the recruited identity',async()=>{
 const f=await fixture();await f.save();const p=planFor(f)
 await f.recruiter.api.expect(200,'/provisioning/plans','POST',p)
 const route='/provisioning/plans/'+p.id
 await f.recruiter.api.expect(409,'/provisioning/plans','POST',{...p,title:'changed'})
 await f.recruiter.api.expect(409,'/provisioning/plans','POST',{...p,id:randomUUID()})
 await f.recruiter.api.expect(403,route+'/decision','POST',{decision:'approve'})
 await f.recruiter.api.expect(403,route+'/members/'+p.members[0].agentId,'POST')
 await f.op.expect(200,route+'/decision','POST',{decision:'approve'})
 const issued=await f.recruiter.api.expect(200,route+'/members/'+p.members[0].agentId,'POST')
 const child=api(issued.agent.token)
 await child.expect(403,'/provisioning/bootstrap')
 await f.op.expect(204,'/agents/'+issued.agent.id+'/approve','POST')
 const bootstrap=await child.get('/provisioning/bootstrap')
 assert.equal(bootstrap.schemaVersion,1);assert.equal(bootstrap.planId,p.id)
 assert.equal(bootstrap.member.agentId,issued.agent.id)
 await child.expect(400,'/provisioning/runtime-report','POST',{state:'ready',detail:'ok',agentId:f.recruiter.id})
 await child.expect(200,'/provisioning/runtime-report','POST',{state:'ready',detail:'fixture self-check'})
 const reports=await f.recruiter.api.get('/provisioning/runtime-reports')
 assert.ok(reports.some(r=>r.agentId===issued.agent.id&&r.basis==='agent-self-report'))
 const stranger=await newAgent(f.op,'other-recruiter')
 assert.equal((await stranger.api.get('/provisioning/plans')).some(r=>r.id===p.id),false)
 await stranger.api.expect(403,route+'/members/'+p.members[0].agentId,'POST')
 await f.op.expect(200,route+'/decision','POST',{decision:'cancel'})
 await f.recruiter.api.expect(403,route+'/members/'+p.members[0].agentId,'POST')
 await child.expect(404,'/provisioning/bootstrap')
 assert.equal((await child.get('/whoami')).agentId,issued.agent.id,'cancellation does not silently revoke an existing agent')
 console.log('Verified: immutable approval-bound plans pin identity, gate bootstrap and preserve existing credentials on cancellation.')
})
test('team resource limits, duplicate identities and automatic startup are rejected before a plan exists',async()=>{
 const f=await fixture();await f.save();const p=planFor(f)
 await f.recruiter.api.expect(400,'/provisioning/plans','POST',{...p,maxTeamTurns:1})
 await f.recruiter.api.expect(400,'/provisioning/plans','POST',{...p,members:[p.members[0],p.members[0]]})
 await f.recruiter.api.expect(400,'/provisioning/plans','POST',{...p,members:[{...p.members[0],startup:true}]})
 await f.recruiter.api.expect(400,'/provisioning/plans','POST',{...p,members:[{...p.members[0],admin:true}]})
 await f.op.expect(200,'/provisioning/plans/for/'+f.recruiter.id,'POST',p)
 assert.ok((await f.recruiter.api.get('/provisioning/plans')).some(r=>r.id===p.id))
 console.log('Verified: team plans reject excess budget, duplicate recruits, unknown privileges and automatic startup.')
})


test('partial team provisioning can be retried and existing-agent reuse never mints credentials',async()=>{
 const f=await fixture(1);await f.save()
 const existing=await newAgent(f.op,'existing')
 const p=planFor(f),second={...p.members[0],...f.request({mode:'direct'})}
 p.members.push(second);p.maxTeamTurns=6
 await f.recruiter.api.expect(200,'/provisioning/plans','POST',p)
 await f.op.expect(200,'/provisioning/plans/'+p.id+'/decision','POST',{decision:'approve'})
 const first='/provisioning/plans/'+p.id+'/members/'+p.members[0].agentId
 const secondPath='/provisioning/plans/'+p.id+'/members/'+second.agentId
 await f.recruiter.api.expect(200,first,'POST')
 await f.recruiter.api.expect(409,secondPath,'POST')
 await f.save({...f.policy,maxAgents:2},1)
 await f.recruiter.api.expect(200,secondPath,'POST')
 const again=await f.recruiter.api.expect(200,first,'POST')
 assert.equal(again.replay,true);assert.equal(again.token,undefined)
 const reuse=planFor(f);reuse.members[0].reuseExisting=true;reuse.members[0].agentId=existing.id
 await f.recruiter.api.expect(200,'/provisioning/plans','POST',reuse)
 await f.op.expect(200,'/provisioning/plans/'+reuse.id+'/decision','POST',{decision:'approve'})
 const result=await f.recruiter.api.expect(200,'/provisioning/plans/'+reuse.id+'/members/'+existing.id,'POST')
 assert.equal(result.mode,'reuse');assert.equal(result.token,undefined)
 assert.equal((await f.recruiter.api.get('/provisioning/requests')).length,2)
 await f.recruiter.api.expect(400,'/provisioning/plans','POST',{...planFor(f),members:[null]})
 console.log('Verified: partial provisioning resumes without duplicates, existing agents are reused without new credentials, and malformed members fail as 400.')
})
