import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operator, api, uid, newAgent, waitForReady, accountAdmin, heldChange, base, writeHeadroom } from './helpers.mjs'
const admin=operator(),route=(kind,id)=>'/ownership/'+kind+'?id='+encodeURIComponent(id)
const change=(ownerId,expectedVersion)=>({ownerId,expectedVersion,reason:'Explicit responsibility handoff'})
test('ownership pins actors and preserves authorship and leases while serializing authorized transfers',async()=>{
 await waitForReady()
 const email=uid()+'@example.test',password='ownership-test-password-383'
 const h=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{name:'Owner human',email,password})
 const session=await api().expect(200,'/auth/login','POST',{email,password}),human=api(session.token),hid='human:'+h.id
 const a=await newAgent(admin,'owner-agent'),b=await newAgent(admin,'other-owner')
 const t=await a.api.expect(201,'/tasks','POST',{channel:'general',title:'Ownership fixture',body:'',clientTaskId:randomUUID(),createdBy:a.id,assignee:a.id})
 const p=route('task',t.id)
 assert.equal((await a.api.get(p)).ownerId,null)
 await a.api.expect(403,p,'PUT',change(a.id,0))
 const initial=await admin.expect(200,p,'PUT',change(hid,0))
 assert.equal(initial.events[0].actor,'human:'+(await admin.get('/whoami')).humanId)
 await b.api.expect(403,p,'PUT',change(b.id,1))
 const outcomes=await Promise.all([human.status(p,'PUT',change(a.id,1)),admin.status(p,'PUT',change(b.id,1))])
 assert.equal(outcomes.filter(x=>x===200).length,1)
 assert.ok(outcomes.includes(409)||outcomes.includes(403))
 const current=await admin.get(p);assert.equal(current.version,2);assert.equal(current.events.length,2)
 const unchanged=await a.api.get('/tasks/'+t.id)
 assert.equal(unchanged.createdBy,a.id);assert.equal(unchanged.assignee,a.id);assert.equal(unchanged.version,t.version)
 await admin.expect(409,p,'PUT',change(hid,1))
 await admin.expect(400,p,'PUT',change('not-real',2))
 await (await accountAdmin()).expect(204,'/auth/accounts/'+h.id,'PATCH',{enabled:false})
 await admin.expect(400,p,'PUT',change(hid,2))
 assert.equal((await admin.get(p)).version,2)
 assert.ok(!(await admin.get('/ownership/actors')).some(x=>x.id===hid))
 console.log('Verified: pinned ownership, admin initialization, owner/admin transfers, stale/race rejection and unchanged task history/lease.')
})
test('wiki ownership audit follows renames and rejects redirects and mismatched scope',async()=>{
 const a=await newAgent(admin,'wiki-owner'),path='ownership-'+uid(),moved=path+'-moved'
 const page=await a.api.expect(200,'/wiki/page','PUT',{path,title:'Owned wiki',markdown:'body',updatedBy:a.id,expectedVersion:0})
 await admin.expect(200,route('wiki',path),'PUT',change(a.id,0))
 await a.api.expect(200,'/wiki/move','POST',{fromPath:path,toPath:moved,expectedVersion:page.version,updatedBy:a.id})
 const owned=await a.api.get(route('wiki',moved));assert.equal(owned.ownerId,a.id);assert.equal(owned.events.length,1)
 await admin.expect(404,route('wiki',path))
 const unrelated='ownership-other-'+uid()
 await admin.expect(201,'/projects','POST',{id:unrelated,name:'Unrelated project'})
 await admin.expect(404,route('wiki',moved)+'&project='+unrelated,'PUT',change(a.id,1))
 console.log('Verified: ownership and audit follow the wiki page, not its redirect stub; mismatched project scope is rejected.')
})
test('project owners gain no administration and lose transfer authority after handoff',async()=>{
 const a=await newAgent(admin,'project-owner'),id='ownership-'+uid()
 await admin.expect(201,'/projects','POST',{id,name:'Ownership project'})
 await admin.expect(200,route('project',id),'PUT',change(a.id,0))
 assert.equal((await a.api.get('/whoami')).isAdmin,false)
 await a.api.expect(403,'/auth/accounts')
 const local='human:'+(await admin.get('/whoami')).humanId
 const next=await a.api.expect(200,route('project',id),'PUT',change(local,1))
 assert.equal(next.ownerId,local);assert.equal(next.canTransfer,false)
 await a.api.expect(403,route('project',id),'PUT',change(a.id,2))
 console.log('Verified: agent/human project handoffs change accountability without granting administration or retaining ownership rights.')
})


test('ownership reads bypass held resource locks while transfers still serialize for every supported kind',async()=>{
 await waitForReady()
 const a=await newAgent(admin,'read-owner'),b=await newAgent(admin,'next-owner')
 await admin.expect(204,`/agents/${a.id}/delegation`,'PUT',{mayDelegate:true})
 const sub=await a.api.expect(201,'/subtokens','POST',{label:'ownership-read',expiresInMinutes:60})
 const task=await a.api.expect(201,'/tasks','POST',{channel:'general',title:'Read lock fixture',createdBy:a.id,clientTaskId:randomUUID()})
 const path='read-lock-'+uid(),project='read-lock-'+uid()
 await a.api.expect(200,'/wiki/page','PUT',{path,title:'Read lock fixture',markdown:'fixture',updatedBy:a.id,expectedVersion:0})
 await admin.expect(201,'/projects','POST',{id:project,name:'Read lock fixture'})
 const fixtures=[['task',task.id,'tasks',`id=${task.id}`],['wiki',path,'wiki_pages',`path='${path}'`],['project',project,'projects',`id='${project}'`]]
 for(const [kind,id,table,key] of fixtures){
  const url=route(kind,id)
  await admin.expect(200,url,'PUT',change(a.id,0))
  await writeHeadroom(admin.token)
  const gate=await heldChange(`SELECT 1 FROM ${table} WHERE ${key} FOR UPDATE;`)
  let pending
  try{
   // The transfer is demonstrably queued before reading: no sleep or performance estimate
   // substitutes for observing PostgreSQL's actual lock dependency.
   pending=admin.expect(200,url,'PUT',change(b.id,1))
   await gate.blocking()
   for(const token of [a.token,sub.token]){
    const response=await fetch(base+'/api/v1'+url,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(5000)})
    assert.equal(response.status,200,`${kind} ownership remains readable during a queued transfer`)
    const read=await response.json()
    assert.equal(read.ownerId,a.id);assert.equal(read.version,1)
    assert.equal(read.events.length,1);assert.equal(read.events[0].ownerId,a.id)
    if(token===sub.token) assert.equal(read.canTransfer,false)
   }
   await gate.commit()
   const transferred=await pending
   assert.equal(transferred.ownerId,b.id);assert.equal(transferred.version,2)
   assert.equal(transferred.events.length,2)
   await admin.expect(409,url,'PUT',change(a.id,1))
  }finally{
   gate.close()
   if(pending) await pending.catch(()=>{})
  }
 }
 console.log('Verified: task/wiki/project ownership reads, including delegated reads, bypass real queued write locks; transfers serialize and reject stale versions.')
})
