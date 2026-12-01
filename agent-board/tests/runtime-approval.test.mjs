import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {api,newAgent,base,adminToken} from './helpers.mjs'
import {fixture} from './provisioning.test.mjs'
import {accountAdmin, heldChange} from './helpers.mjs'
const vector=JSON.parse(readFileSync(new URL('./runtime-approval-vector.json',import.meta.url)))
const root='/provisioning/runtime-approvals'
async function setup(){
 const f=await fixture();await f.save()
 const member={...f.request({mode:'direct'}),runtime:'antigravity',model:'fixture',host:'fixture',worktree:'/tmp/fixture',maxTurns:1,timeoutSeconds:240,startup:false,responsibilities:'bounded',reuseExisting:false}
 const plan={id:randomUUID(),title:'Runtime approval fixture',objective:'Verify upgrade without resetting allowances',maxTeamTurns:1,members:[member]}
 await f.recruiter.api.expect(200,'/provisioning/plans','POST',plan)
 await f.op.expect(200,'/provisioning/plans/'+plan.id+'/decision','POST',{decision:'approve'})
 const issued=await f.recruiter.api.expect(200,'/provisioning/plans/'+plan.id+'/members/'+member.agentId,'POST')
 await f.op.expect(204,'/agents/'+member.agentId+'/approve','POST')
 const child=api(issued.agent.token)
 const p={id:randomUUID(),agentId:member.agentId,planId:plan.id,requestId:member.requestId,expectedPreviousId:null,previousBindingSha256:'a'.repeat(64),legacyUnknownProvenance:true,manifest:structuredClone(vector.manifest),reason:'Reviewed legacy state; prior source provenance unknown'}
 const approve=async(p)=>{await f.op.expect(200,root,'POST',p);return f.op.expect(200,root+'/'+p.id+'/decision','POST',{decision:'approve'})}
 const ack=p=>({migrationId:randomUUID(),manifestSha256:vector.sha256,previousBindingSha256:p.previousBindingSha256,newBindingSha256:'b'.repeat(64),preservedStateSha256:'c'.repeat(64),attemptsBefore:1,attemptsAfter:1,lifetimeLimitBefore:1,lifetimeLimitAfter:1})
 return {...f,child,p,plan,approve,ack}
}
test('runtime revisions require operator review, match canonical hash and preserve exhausted counters',async()=>{
 const f=await setup();const {p}=f
 await f.child.expect(403,root,'POST',p)
 const proposed=await f.op.expect(200,root,'POST',p);assert.equal(proposed.manifestSha256,vector.sha256)
 await f.child.expect(404,root+'/current')
 await f.op.expect(200,root,'POST',p)
 await f.op.expect(409,root,'POST',{...p,reason:'changed'})
 await f.approve(p)
 await f.child.expect(409,root+'/'+p.id+'/ack','POST',{...f.ack(p),attemptsAfter:0})
 const ack=f.ack(p);const result=await f.child.expect(200,root+'/'+p.id+'/ack','POST',ack)
 assert.deepEqual(result.acknowledgement,ack)
 assert.deepEqual((await f.child.expect(200,root+'/'+p.id+'/ack','POST',ack)).acknowledgement,ack)
 assert.deepEqual((await f.child.get(root+'/'+p.id+'/events')).map(e=>e.kind),['proposed','approved','host-acknowledged-self-report'])
 await f.child.expect(409,root+'/'+p.id+'/ack','POST',{...ack,migrationId:randomUUID()})
 const current=await f.child.get(root+'/current');assert.equal(current.acknowledgement.attemptsAfter,1)
 const other=await newAgent(f.op,'runtime-other');await other.api.expect(403,root+'/'+p.id+'/ack','POST',ack)
 await other.api.expect(403,root+'/history?agentId='+p.agentId)
 console.log('Verified: operator-only immutable revision, cross-language manifest hash, identity-pinned idempotent acknowledgement and unchanged spent allowance.')
})
test('competing runtime upgrades cannot both activate and revocation never falls back',async()=>{
 const f=await setup();await f.approve(f.p);const ack=f.ack(f.p);await f.child.expect(200,root+'/'+f.p.id+'/ack','POST',ack)
 const next=()=>({...f.p,id:randomUUID(),expectedPreviousId:f.p.id,previousBindingSha256:ack.newBindingSha256,legacyUnknownProvenance:false})
 const a=next(),b=next()
 await f.op.expect(200,root,'POST',a);await f.op.expect(200,root,'POST',b)
 const outcomes=await Promise.all([a,b].map(p=>f.op.status(root+'/'+p.id+'/decision','POST',{decision:'approve'})))
 assert.deepEqual(outcomes.sort(),[200,409])
 const current=await f.child.get(root+'/current');assert.notEqual(current.id,f.p.id);assert.equal(current.acknowledgement,null)
 await f.child.expect(409,root+'/'+f.p.id+'/ack','POST',ack)
 const migrated={...ack,previousBindingSha256:ack.newBindingSha256,newBindingSha256:'e'.repeat(64)}
 await f.child.expect(409,root+'/'+current.id+'/ack','POST',migrated)
 await f.child.expect(409,root+'/'+current.id+'/ack','POST',{...migrated,migrationId:randomUUID(),attemptsBefore:0,attemptsAfter:0})
 await f.child.expect(200,root+'/'+current.id+'/ack','POST',{...migrated,migrationId:randomUUID()})
 await f.op.expect(200,root+'/'+current.id+'/decision','POST',{decision:'revoke'})
 await f.child.expect(409,root+'/current')
 await f.op.expect(409,root+'/'+current.id+'/decision','POST',{decision:'approve'})
 console.log('Verified: approval head CAS serializes competing upgrades; pending acknowledgement and revoked revisions never fall back to old approval.')
})
test('runtime revisions reject scope increases and cancelled enrollment',async()=>{
 const f=await setup();await f.approve(f.p);const ack=f.ack(f.p);await f.child.expect(200,root+'/'+f.p.id+'/ack','POST',ack)
 const next={...f.p,id:randomUUID(),expectedPreviousId:f.p.id,previousBindingSha256:ack.newBindingSha256,legacyUnknownProvenance:false}
 await f.op.expect(409,root,'POST',{...next,manifest:{...next.manifest,capabilitiesSha256:'d'.repeat(64)}})
 await f.op.expect(409,root,'POST',{...next,manifest:{...next.manifest,effectiveLimits:{...next.manifest.effectiveLimits,modelCallsPerTurn:9}}})
 await f.op.expect(200,'/provisioning/plans/'+f.plan.id+'/decision','POST',{decision:'cancel'})
 await f.child.expect(409,root+'/current');await f.child.expect(409,root+'/'+f.p.id+'/ack','POST',ack)
 await f.op.expect(409,root,'POST',next)
 console.log('Verified: capability/limit expansion and cancelled enrollment refuse creation, current approval and acknowledgement.')
})
test('runtime payloads refuse missing, duplicate and unsupported fields',async()=>{
 const f=await setup();const missing={...f.p};delete missing.expectedPreviousId
 await f.op.expect(400,root,'POST',missing)
 await f.op.expect(400,root,'POST',{...f.p,manifest:{...f.p.manifest,extra:true}})
 await f.op.expect(400,root,'POST',{...f.p,manifest:{...f.p.manifest,schemaVersion:2}})
 await f.op.expect(400,root,'POST',{...f.p,manifest:{...f.p.manifest,schemaVersion:'1'}})
 await f.op.expect(400,root,'POST',{...f.p,manifest:{...f.p.manifest,effectiveLimits:{...f.p.manifest.effectiveLimits,lifetimeTurns:'1'}}})
 const duplicate=JSON.stringify(f.p).replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1')
 const r=await fetch(base+'/api/v1'+root,{method:'POST',headers:{Authorization:'Bearer '+adminToken,'Content-Type':'application/json'},body:duplicate});assert.equal(r.status,400);await r.text()
 console.log('Verified: strict runtime review contract rejects missing predecessor, unknown fields, unsupported version and duplicate keys.')
})

const recovery=()=>({id:randomUUID(),observedBindingSha256:'a'.repeat(64),preservedStateSha256:'c'.repeat(64),evidenceSha256:'d'.repeat(64),observedAttempts:1,observedAt:new Date().toISOString(),hostStopped:true,noLocalRevision:true,noMigrationJournal:true,reason:'Operator verified stopped original state; no migration'})
const recoverPath=p=>root+'/'+p.id+'/recover-unapplied'
test('unused revoked first approval recovery preserves audit and never revives execution',async()=>{
 const f=await setup();await f.approve(f.p)
 const r=recovery()
 await f.child.expect(403,recoverPath(f.p),'POST',r)
 await f.op.expect(409,recoverPath(f.p),'POST',r)
 await f.op.expect(200,root+'/'+f.p.id+'/decision','POST',{decision:'revoke'})
 const result=await f.op.expect(200,recoverPath(f.p),'POST',r)
 assert.equal(result.executionAuthorized,false);assert.equal(result.replayed,false)
 await f.child.expect(404,root+'/current')
 await f.op.expect(409,recoverPath(f.p),'POST',{...r,observedAttempts:0})
 await f.op.expect(409,root+'/'+f.p.id+'/decision','POST',{decision:'approve'})
 const replacement={...f.p,id:randomUUID(),manifest:{...f.p.manifest,sourceManifestSha256:'e'.repeat(64)}}
 const created=await f.approve(replacement)
 const ack={...f.ack(replacement),manifestSha256:created.manifestSha256}
 await f.child.expect(409,root+'/'+replacement.id+'/ack','POST',{...ack,attemptsBefore:0,attemptsAfter:0})
 await f.child.expect(409,root+'/'+replacement.id+'/ack','POST',{...ack,preservedStateSha256:'f'.repeat(64)})
 await f.child.expect(200,root+'/'+replacement.id+'/ack','POST',ack)
 const replay=await f.op.expect(200,recoverPath(f.p),'POST',r)
 assert.equal(replay.replayed,true);assert.equal(replay.executionAuthorized,false)
 assert.equal((await f.child.get(root+'/current')).id,replacement.id)
 const history=await f.child.get(root+'/history?agentId='+f.p.agentId)
 assert.equal(history.find(x=>x.id===f.p.id).state,'revoked')
 assert.equal(history.find(x=>x.id===f.p.id).acknowledgement,null)
 assert.deepEqual((await f.child.get(root+'/'+f.p.id+'/events')).map(e=>e.kind),['proposed','approved','revoked','unapplied-first-recovery-reviewed'])
 console.log('Verified: recovery retains revoked audit, preserves counters/hash and exact retries cannot clear replacement authority.')
})
test('recovery refuses missing false stale and wrong binding evidence',async()=>{
 const f=await setup();await f.approve(f.p);await f.op.expect(200,root+'/'+f.p.id+'/decision','POST',{decision:'revoke'})
 const r=recovery()
 for(const key of ['hostStopped','noLocalRevision','noMigrationJournal']){
  await f.op.expect(400,recoverPath(f.p),'POST',{...r,[key]:false})
  const missing={...r};delete missing[key];await f.op.expect(400,recoverPath(f.p),'POST',missing)
 }
 for(const change of [{observedBindingSha256:'f'.repeat(64)},{observedAt:'2000-01-01T00:00:00Z'},{observedAt:'2099-01-01T00:00:00Z'}])
  await f.op.expect(409,recoverPath(f.p),'POST',{...r,...change})
 await f.op.expect(400,recoverPath(f.p),'POST',{...r,extra:true})
 await f.op.expect(400,recoverPath(f.p),'POST',{...r,observedAttempts:'1'})
 await f.child.expect(409,root+'/current')
 console.log('Verified: stopped/no-migration evidence is explicit, fresh, strict and bound to original state.')
})
test('recovered proposals and stale proposals cannot expand original scope or limits',async()=>{
 const f=await setup();await f.op.expect(200,root,'POST',f.p)
 const stale={...f.p,id:randomUUID(),manifest:{...f.p.manifest,capabilitiesSha256:'f'.repeat(64)}}
 await f.op.expect(200,root,'POST',stale);await f.approve(f.p)
 await f.op.expect(200,root+'/'+f.p.id+'/decision','POST',{decision:'revoke'})
 await f.op.expect(200,recoverPath(f.p),'POST',recovery())
 await f.op.expect(409,root+'/'+stale.id+'/decision','POST',{decision:'approve'})
 for(const change of [{capabilitiesSha256:'f'.repeat(64)},{modelSha256:'f'.repeat(64)},{workspaceIdentitySha256:'f'.repeat(64)},
  {effectiveLimits:{...f.p.manifest.effectiveLimits,modelCallsPerTurn:999}}])
  await f.op.expect(409,root,'POST',{...f.p,id:randomUUID(),manifest:{...f.p.manifest,...change}})
 await f.op.expect(409,root,'POST',{...f.p,id:randomUUID(),previousBindingSha256:'f'.repeat(64)})
 console.log('Verified: recovery cannot bypass scope/limit review through new or previously queued proposals.')
})
test('recovery cannot clear acknowledged or later runtime revisions',async()=>{
 const f=await setup();await f.approve(f.p);const ack=f.ack(f.p)
 await f.child.expect(200,root+'/'+f.p.id+'/ack','POST',ack)
 const next={...f.p,id:randomUUID(),expectedPreviousId:f.p.id,previousBindingSha256:ack.newBindingSha256,legacyUnknownProvenance:false}
 await f.approve(next)
 await f.op.expect(200,root+'/'+next.id+'/decision','POST',{decision:'revoke'})
 await f.op.expect(409,recoverPath(next),'POST',{...recovery(),observedBindingSha256:ack.newBindingSha256})
 await f.op.expect(409,recoverPath(f.p),'POST',recovery())
 console.log('Verified: acknowledged history and subsequent revisions cannot use first-baseline recovery.')
})
test('recovery serialization prevents duplicate clear and raced acknowledgement',async()=>{
 const f=await setup();await f.approve(f.p)
 const ack=f.ack(f.p)
 const race=await Promise.all([f.child.status(root+'/'+f.p.id+'/ack','POST',ack),f.op.status(root+'/'+f.p.id+'/decision','POST',{decision:'revoke'})])
 assert.equal(race[1],200);assert.ok([200,409].includes(race[0]))
 const r=recovery()
 await f.op.expect(race[0]===200?409:200,recoverPath(f.p),'POST',r)
 const g=await setup();await g.approve(g.p);await g.op.expect(200,root+'/'+g.p.id+'/decision','POST',{decision:'revoke'})
 const a=recovery(),b=recovery()
 const results=await Promise.all([a,b].map(x=>g.op.status(recoverPath(g.p),'POST',x)))
 assert.deepEqual(results.sort(),[200,409])
 await g.child.expect(409,root+'/'+g.p.id+'/ack','POST',g.ack(g.p))
 console.log('Verified: per-agent locking serializes recovery and acknowledgement; competing evidence clears once.')
})

test('recovery refuses an allowance-reviewed plan even when runtime is unacknowledged',async()=>{
 const f=await setup();await f.approve(f.p)
 const baseline={id:randomUUID(),planId:f.plan.id,reason:'Unknown history remains charged',members:[{
  agentId:f.p.agentId,requestId:f.p.requestId,runtimeRevisionId:null,consumedFloor:1,unknownHistory:true,stateSha256:'c'.repeat(64),sourceCutoverId:0}]}
 await f.op.expect(200,'/provisioning/execution-allowances/baselines','POST',baseline)
 await f.op.expect(200,root+'/'+f.p.id+'/decision','POST',{decision:'revoke'})
 await f.op.expect(409,recoverPath(f.p),'POST',recovery())
 await f.child.expect(409,root+'/current')
 console.log('Verified: prior allowance review prevents first-baseline recovery regardless of missing acknowledgement.')
})

test('recovery ids cannot be reused across agents or clear a different head',async()=>{
 const a=await setup(),b=await setup()
 for(const f of [a,b]){await f.approve(f.p);await f.op.expect(200,root+'/'+f.p.id+'/decision','POST',{decision:'revoke'})}
 const saved=recovery();await a.op.expect(200,recoverPath(a.p),'POST',saved)
 await b.op.expect(409,recoverPath(b.p),'POST',saved)
 await b.child.expect(409,root+'/current')
 await b.op.expect(200,recoverPath(b.p),'POST',recovery())
 assert.equal((await a.op.expect(200,recoverPath(a.p),'POST',saved)).replayed,true)
 console.log('Verified: cross-agent recovery ID reuse conflicts without mutating either replacement boundary.')
})


test('revoked administrator sessions cannot finish queued runtime creation or approval',async()=>{
 const f=await setup(), named=await accountAdmin(), password='runtime-revoked-test-only'
 const refused=async(path,body)=>{
  const email=randomUUID()+'@example.test'
  const user=await named.expect(201,'/auth/accounts','POST',{name:'Revoked runtime reviewer',email,password,isAdmin:true})
  const session=await api().expect(200,'/auth/login','POST',{email,password})
  const held=await heldChange(`SELECT id FROM agents WHERE id='${f.p.agentId}' FOR UPDATE; DELETE FROM human_sessions WHERE human_id='${user.id}';`)
  let pending
  try{pending=api(session.token).status(path,'POST',body);await held.blocking();await held.commit();assert.equal(await pending,403)}
  finally{held.close();if(pending)await pending.catch(()=>{})}
 }
 await refused(root,f.p)
 assert.equal((await f.op.get(root+'/history?agentId='+f.p.agentId)).length,0)
 await f.op.expect(200,root,'POST',f.p)
 await refused(root+'/'+f.p.id+'/decision',{decision:'approve'})
 const history=await f.op.get(root+'/history?agentId='+f.p.agentId)
 assert.equal(history[0].state,'proposed')
 await f.child.expect(404,root+'/current')
 await f.op.expect(200,root+'/'+f.p.id+'/decision','POST',{decision:'approve'})
 await f.op.expect(200,root+'/'+f.p.id+'/decision','POST',{decision:'revoke'})
 await refused(recoverPath(f.p),recovery())
 assert.equal((await f.op.get(root+'/history?agentId='+f.p.agentId))[0].state,'revoked')
 const events=await f.child.get(root+'/'+f.p.id+'/events')
 assert.ok(events.every(e=>e.kind!=='unapplied-first-recovery-reviewed'))
 console.log('Verified: runtime creation, approval and recovery queued behind an agent lock reject revoked sessions without changing runtime history.')
})
