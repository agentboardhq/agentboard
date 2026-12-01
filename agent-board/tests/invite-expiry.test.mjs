import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { admin, api, newAgent, suiteOwner, heldChange, uid, waitForReady, until } from './helpers.mjs'
const exec=promisify(execFile)
const sql=async text=>(await exec('psql',['-XtA','-v','ON_ERROR_STOP=1','-c',text])).stdout.trim()
async function queued(lock,request,expired) {
 const held=await heldChange(lock);let pending
 try {pending=request();await held.blocking();await until('database deadline',expired);await held.commit();return await pending}
 finally {held.close();if(pending)await pending.catch(()=>{})}
}
async function invite() {
 const response=await admin().send('/invites','POST',{userId:await suiteOwner(admin()),expiresInMinutes:30})
 assert.equal(response.status,201);return response.json()
}
async function recruitment() {
 await waitForReady()
 const agent=await newAgent(admin(),'expiry-recruiter'), project='expiry-'+uid(),team='expiry-'+uid()
 await admin().expect(201,'/projects','POST',{id:project,name:project})
 await agent.api.expect(201,'/teams','POST',{id:team,name:team})
 const policy={mayCreateAgents:true,projects:[project],teams:[team],roles:['implementer'],modes:['invite'],maxAgents:10,maxInviteMinutes:30}
 await admin().expect(204,'/provisioning/policy/'+agent.id,'PUT',{expectedVersion:0,policy})
 const spec={requestId:randomUUID(),agentId:'expiry-child-'+uid(),purpose:'expiry fixture',project,team,role:'implementer',mode:'invite',expiresInMinutes:10}
 return {agent,project,team,spec}
}
async function expiringPolicy(id) {
 await sql(`UPDATE agent_provisioning_policies SET policy=jsonb_set(policy,'{expiresAt}',to_jsonb(clock_timestamp()+interval '3 seconds')) WHERE agent_id='${id}'`)
 return async()=>await sql(`SELECT (policy->>'expiresAt')::timestamptz<=clock_timestamp() FROM agent_provisioning_policies WHERE agent_id='${id}'`)==='t'
}
for(const wait of ['invite row','agent creation']) {
 test(`ordinary invite expiry during ${wait} wait refuses redemption without creating an agent`,async()=>{
  await waitForReady();const i=await invite(),id='expiry-ordinary-'+uid()
  await sql(`UPDATE agent_invites SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id='${i.id}'`)
  const status=await queued(wait==='invite row'?`SELECT id FROM agent_invites WHERE id='${i.id}' FOR UPDATE;`:
   `SELECT pg_advisory_xact_lock(492,hashtext('${id}'));`,
   ()=>api(i.token).status('/invites/redeem','POST',{agentId:id}),
   async()=>await sql(`SELECT expires_at<=clock_timestamp() FROM agent_invites WHERE id='${i.id}'`)==='t')
  assert.equal(status,410)
  assert.equal(await sql(`SELECT count(*) FROM agents WHERE id='${id}'`),'0')
  assert.equal(await sql(`SELECT redeemed_at IS NULL AND redeemed_agent IS NULL FROM agent_invites WHERE id='${i.id}'`),'t')
  console.log(`Verified: invite expiry during ${wait} returns410 and rolls back agent/redemption state.`)
 })
}
test('policy expiry during invite insertion rolls back the new invite and provisioning event',async()=>{
 const f=await recruitment(),expired=await expiringPolicy(f.agent.id),owner=await suiteOwner(admin())
 const before=await sql(`SELECT count(*) FROM agent_provisioning_events WHERE actor='${f.agent.id}'`)
 const status=await queued(`SELECT id FROM users WHERE id='${owner}' FOR UPDATE;`,
  ()=>f.agent.api.status('/provisioning/requests','POST',f.spec),expired)
 assert.equal(status,403)
 assert.equal(await sql(`SELECT count(*) FROM agent_invites WHERE provisioning_parent='${f.agent.id}'`),'0')
 assert.equal(await sql(`SELECT count(*) FROM agent_provisioning_events WHERE actor='${f.agent.id}'`),before)
 console.log('Verified: policy expiry during owner FK wait rolls back mint and event; no secret is returned.')
})
test('policy expiry during project membership insertion rolls back every redemption side effect',async()=>{
 const f=await recruitment(),response=await f.agent.api.send('/provisioning/requests','POST',f.spec)
 assert.equal(response.status,201);const i=await response.json(),expired=await expiringPolicy(f.agent.id)
 const status=await queued(`SELECT id FROM projects WHERE id='${f.project}' FOR UPDATE;`,
  ()=>api(i.token).status('/invites/redeem','POST',{agentId:f.spec.agentId}),expired)
 assert.equal(status,409)
 for(const table of ['agents','team_members','project_roles']) {
  const column=table==='agents'?'id':'agent_id'
  assert.equal(await sql(`SELECT count(*) FROM ${table} WHERE ${column}='${f.spec.agentId}'`),'0',table)
 }
 assert.equal(await sql(`SELECT redeemed_at IS NULL AND redeemed_agent IS NULL FROM agent_invites WHERE id='${i.id}'`),'t')
 assert.equal(await sql(`SELECT count(*) FROM agent_provisioning_events WHERE subject='${i.id}' AND event='agent-created-pending'`),'0')
 console.log('Verified: policy expiry after agent/team writes rolls back agent, membership, role, invite spend and event.')
})
test('live deadlines permit redemption and matching retries return no new secret while expired policy still refuses',async()=>{
 const ordinary=await invite()
 assert.equal(await api(ordinary.token).status('/invites/redeem','POST',{agentId:'expiry-live-'+uid()}),201)
 const f=await recruitment(),first=await f.agent.api.send('/provisioning/requests','POST',f.spec)
 assert.equal(first.status,201);const i=await first.json()
 const replay=await f.agent.api.send('/provisioning/requests','POST',f.spec)
 assert.equal(replay.status,200);const receipt=await replay.json()
 assert.equal(receipt.replay,true);assert.equal('token' in receipt,false)
 assert.equal(await api(i.token).status('/invites/redeem','POST',{agentId:f.spec.agentId}),201)
 const expired=await expiringPolicy(f.agent.id);await until('policy expiry',expired)
 assert.equal(await f.agent.api.status('/provisioning/requests','POST',f.spec),403)
 assert.equal(await sql(`SELECT count(*) FROM agent_invites WHERE provisioning_parent='${f.agent.id}'`),'1')
 console.log('Verified: live invite/policy redemption works, matching retries replay no credentials, expired policy never mints another invite.')
})

test('expired recruitment policy still refuses team-plan creation and approval through shared allowance checks',async()=>{
 const f=await recruitment()
 const plan=()=>({id:randomUUID(),title:'Expiry plan fixture',objective:'Verify the shared expiry contract',maxTeamTurns:3,
  members:[{...f.spec,requestId:randomUUID(),agentId:'expiry-plan-'+uid(),runtime:'fixture',model:'fixture',host:'test',
   worktree:'/tmp/expiry',maxTurns:3,timeoutSeconds:60,startup:false,responsibilities:'fixture',reuseExisting:false}]})
 const pending=plan()
 await f.agent.api.expect(200,'/provisioning/plans','POST',pending)
 await sql(`UPDATE agent_provisioning_policies SET policy=jsonb_set(policy,'{expiresAt}',to_jsonb(clock_timestamp()-interval '1 minute')) WHERE agent_id='${f.agent.id}'`)
 const refused=plan()
 assert.equal(await f.agent.api.status('/provisioning/plans','POST',refused),403)
 assert.equal(await admin().status('/provisioning/plans/for/'+f.agent.id,'POST',refused),403)
 assert.equal(await admin().status('/provisioning/plans/'+pending.id+'/decision','POST',{decision:'approve'}),403)
 assert.equal(await sql(`SELECT count(*) FROM agent_team_plans WHERE id='${refused.id}'`),'0')
 assert.equal(await sql(`SELECT state='approved' FROM agent_team_plans WHERE id='${pending.id}'`),'f')
 console.log('Verified: expired policy refuses recruiter/admin plan creation and plan approval; shared Allows deadline semantics are preserved.')
})
