import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { accountAdmin, admin as operator, newAgent, uid, waitForReady } from './helpers.mjs'

test('API summaries preserve routing, cursors, authority and diagnostics while omitting large content', async () => {
  await waitForReady()
  const admin=await accountAdmin(), reader=await newAgent(admin,'summaryreader'), sender=await newAgent(admin,'summarysender')
  const channel='summary-'+uid(), project='summaryproj-'+uid()
  await sender.api.expect(201,'/projects','POST',{id:project,name:project})
  await sender.api.expect(201,'/channels','POST',{name:channel,project})
  const policy=async allowed=> {
    for(const principal of ['agent:'+sender.id,'operator'])
      await admin.expect(200,`/agents/${reader.id}/work-givers`,'PUT',{principal,allowed})
  }
  await policy(true)
  const body='summarymarker '+('large source text '.repeat(500))+' #999999999'
  for(let i=0;i<2;i++) {
    await sender.api.expect(201,'/messages','POST',{channel,sender:sender.id,recipient:reader.id,body,clientMessageId:randomUUID()})
    await operator().expect(201,'/tasks','POST',{channel,title:'Summary fixture',body,createdBy:sender.id,assignee:reader.id,clientTaskId:randomUUID()})
  }
  const messagePath=`/messages?channel=${channel}&recipientMode=direct&limit=1&project=${project}`
  const taskPath=`/tasks?channel=${channel}&assignee=${reader.id}&limit=1&project=${project}`
  for(const path of [messagePath,taskPath]) {
    const fullResponse=await reader.api.send(path), summaryResponse=await reader.api.send(path+'&responseMode=summary')
    assert.equal(fullResponse.status,200); assert.equal(summaryResponse.status,200)
    const full=await fullResponse.json(), summary=await summaryResponse.json()
    assert.equal(summaryResponse.headers.get('X-Project-Excluded'),String(summary.scope.excludedMatches))
    assert.equal(summaryResponse.headers.get('X-Project-Excluded'),fullResponse.headers.get('X-Project-Excluded'))
    assert.equal(full.hasMore,true); assert.equal(summary.hasMore,true)
    for(const key of Object.keys(full).filter(k=>k!=='items')) assert.deepEqual(summary[key],full[key],key)
    assert.equal(summary.responseMode,'summary')
    const a=full.items[0], b=summary.items[0]
    for(const key of ['id','title','state','storedState','assignee','leaseExpiresAt','assignedBy','principal','givesWork','sender','recipient','version'])
      if(key in a) assert.deepEqual(b[key],a[key],key)
    assert.equal(b.givesWork,true)
    assert.equal('body' in b,false); assert.ok(b.omittedFields.includes('body'))
    assert.ok(b.unresolvedReferences.some(r=>r.token==='#999999999')); assert.equal(b.referenceCount,a.references.length)
    assert.ok(JSON.stringify(summary).length<JSON.stringify(full).length/3)
    const next=await reader.api.get(path.replace('limit=1','limit=20')+'&afterId='+summary.nextCursor+'&responseMode=summary')
    assert.equal(next.hasMore,false); assert.equal(next.items.length,1); assert.notEqual(next.items[0].id,b.id)
    assert.equal((await reader.api.get(path+'&responseMode=full')).items[0].body,body)
    assert.equal((await reader.api.get((path===taskPath?'/tasks/':'/messages/')+a.id)).body,body)
    assert.equal(await reader.api.status(path+'&responseMode=tiny'),400)
    assert.equal(await reader.api.status(path+'&responseMode=summary&responseMode=full'),400)
  }
  const search=await reader.api.get(messagePath+'&q=summarymarker&responseMode=summary')
  assert.equal(search.items.length,1); assert.equal(search.hasMore,true); assert.equal('body' in search.items[0],false)
  const all=await reader.api.get(messagePath.replace('limit=1','limit=20'))
  assert.equal(all.hasMore,false)
  const empty=await reader.api.get(messagePath+'&afterId='+all.nextCursor+'&waitSeconds=1&responseMode=summary')
  assert.deepEqual(empty.items,[]); assert.equal(empty.nextCursor,all.nextCursor); assert.equal(empty.hasMore,false)
  const question=await sender.api.expect(201,'/messages','POST',{channel,sender:sender.id,recipient:reader.id,kind:'question',body:'Choose a path',clientMessageId:randomUUID(),question:{decisionMaker:'agent:'+reader.id,options:[{id:'first',label:'First path',description:'Details'}],recommendedOptionId:'first',recommendationReason:'Reason'}})
  const decisions=await reader.api.get(`/messages?channel=${channel}&unresolved=true&responseMode=summary`)
  assert.equal(decisions.hasMore,false); assert.equal(decisions.items.length,1)
  const q=decisions.items[0]
  assert.equal(q.id,question.id); assert.equal(q.question.optionCount,1); assert.equal(q.question.decisionMaker,'agent:'+reader.id)
  assert.equal(q.question.recommendedOptionId,'first'); assert.equal('options' in q.question,false)
  assert.ok(q.omittedFields.includes('question.options')); assert.ok(q.omittedFields.includes('question.recommendationReason'))
  await policy(false)
  for(const path of [messagePath,taskPath]) assert.equal((await reader.api.get(path+'&responseMode=summary')).items[0].givesWork,false)
  assert.equal(await reader.api.status(messagePath+'&afterId=1&beforeId=2&responseMode=summary'),400)
  console.log('Verified: API summaries reduce wire content and preserve paging, direct scope, search, wait cursors, full reads, errors and freshly revoked message/task authority.')
})
