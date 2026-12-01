import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {accountAdmin,newAgent,api,uid,waitForReady,heldChange} from './helpers.mjs'
const sql=s=>execFileSync('psql',['-v','ON_ERROR_STOP=1','-c',s],{stdio:['ignore','pipe','pipe']})

test('instructions inherit shared rules, isolate additions, preserve history and expose stale self-reported adoption',async()=>{
 await waitForReady();const admin=await accountAdmin(),a=await newAgent(admin,'instructions-a'),b=await newAgent(admin,'instructions-b')
 const initial=await a.api.get('/instructions/effective')
 const save=(agent,extra)=>admin.expect(200,'/instructions'+(agent?'?agentId='+agent:''),'PUT',extra)
 const shared=await save(null,{expectedVersion:initial.shared.version,expectedSharedVersion:initial.shared.version,markdown:'Shared mandatory rule'})
 for(const agent of [a,b])await save(agent.id,{expectedVersion:0,expectedSharedVersion:shared.version,markdown:'Role '+agent.id,reviewed:true,reviewNote:'Reviewed by fixture'})
 const bundle=await a.api.get('/instructions/effective'),other=await b.api.get('/instructions/effective')
 assert.equal(bundle.shared.markdown,other.shared.markdown);assert.equal(bundle.agent.markdown,'Role '+a.id);assert.equal(other.agent.markdown,'Role '+b.id)
 assert.equal(bundle.needsReview,false);assert.ok(bundle.markdown.includes('Immutable board covenant'));assert.ok(bundle.markdown.includes('Shared mandatory rule'));assert.ok(!bundle.markdown.includes('Role '+b.id))
 assert.equal(bundle.agent.updatedBy,'human:'+admin.accountId)
 assert.equal(await a.api.status('/instructions?agentId='+a.id,'PUT',{expectedVersion:1,expectedSharedVersion:shared.version,markdown:'Override'}),403)
 assert.equal(await api().status('/instructions/effective'),401)
 await a.api.expect(200,'/instructions/loaded','POST',{context:'chat-one',sharedVersion:shared.version,agentVersion:1})
 assert.equal((await a.api.get('/instructions/effective')).adoptions[0].stale,false)
 assert.equal((await b.api.get('/instructions/effective')).adoptions.length,0)
 assert.equal(await a.api.status('/instructions/loaded','POST',{context:'chat',sharedVersion:shared.version,agentVersion:1,agentId:b.id}),400)
 const next=await save(null,{expectedVersion:shared.version,expectedSharedVersion:shared.version,markdown:'Shared mandatory rule revised'})
 const stale=await a.api.get('/instructions/effective');assert.equal(stale.needsReview,true);assert.equal(stale.adoptions[0].stale,true)
 assert.equal(await a.api.status('/instructions/loaded','POST',{context:'chat-one',sharedVersion:shared.version,agentVersion:1}),409)
 assert.equal(await admin.status('/instructions?agentId='+a.id,'PUT',{expectedVersion:1,expectedSharedVersion:shared.version,markdown:'stale edit'}),409)
 const revised=await save(a.id,{expectedVersion:1,expectedSharedVersion:next.version,markdown:'New responsibility',reviewed:true})
 await save(a.id,{expectedVersion:revised.version,expectedSharedVersion:next.version,restoreVersion:1})
 const restored=await a.api.get('/instructions/effective');assert.equal(restored.agent.version,3);assert.equal(restored.agent.markdown,bundle.agent.markdown);assert.equal(restored.needsReview,true)
 const history=await a.api.get('/instructions/history?agentId='+a.id);assert.deepEqual(history.items.map(v=>v.version),[3,2,1]);assert.equal(history.hasMore,false)
 assert.match(history.items[0].reviewNote,/Restored content from version 1/)
 const old=await a.api.get('/instructions/history?agentId='+a.id+'&beforeVersion=2');assert.deepEqual(old.items.map(v=>v.version),[1])
 console.log('Verified: separate agent additions inherit immutable/shared text; admin-only optimistic edits, attributed append-only versions/rollback and per-context stale adoption are explicit.')
})

test('instruction writes reject an administrator demoted while waiting without changing content or history',async()=>{
 const admin=await accountAdmin(),email=uid()+'@example.test',password='instructions-revocation-test-password'
 const human=await admin.expect(201,'/auth/accounts','POST',{name:'Instruction editor fixture',email,password,isAdmin:true})
 const session=await api().expect(200,'/auth/login','POST',{email,password}),editor=api(session.token)
 const before=await admin.get('/instructions/effective'),history=await admin.get('/instructions/history')
 const held=await heldChange("SELECT * FROM instruction_documents WHERE scope='board' FOR UPDATE;")
 let pending
 try {pending=editor.status('/instructions','PUT',{expectedVersion:before.shared.version,expectedSharedVersion:before.shared.version,markdown:'Stale administrator write'});await held.blocking();sql(`UPDATE human_accounts SET is_admin=false WHERE id='${human.id}'`)}finally{held.close()}
 assert.equal(await pending,403);assert.deepEqual((await admin.get('/instructions/effective')).shared,before.shared);assert.deepEqual(await admin.get('/instructions/history'),history)
 console.log('Verified: after resource wait, demoted administrator cannot change instructions or append a revision.')
})
