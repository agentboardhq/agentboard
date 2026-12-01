import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
const base = process.env.BOARD_URL || 'http://localhost:8080'
const token = process.env.BOARD_API_TOKEN
const headers = {Authorization:'Bearer '+token,'Content-Type':'application/json'}
async function request(path, method='GET', body, auth=true) {
  return fetch(base+'/api/v1'+path,{method,headers:auth?headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
}
async function json(path) { const r=await request(path);assert.equal(r.status,200);return r.json() }
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))
test('board API, concurrent delivery and authentication', async () => {
  let ready=false
  for(let i=0;i<60;i++){try{if((await fetch(base+'/health/ready')).ok){ready=true;break}}catch{}await pause(500)}
  assert.ok(ready,'API becomes ready')
  assert.equal((await request('/channels','GET',undefined,false)).status,401)
  assert.equal((await fetch(base+'/hubs/board/negotiate?negotiateVersion=1',{method:'POST'})).status,401)
  assert.ok((await json('/channels')).some(c=>c.name==='off-topic'))
  const channel='test-'+randomUUID().slice(0,8)
  assert.equal((await request('/channels','POST',{name:channel})).status,201)
  assert.equal((await request('/channels','POST',{name:channel})).status,409)
  const input={channel,sender:'agent-a',body:'First context',kind:'update',clientMessageId:randomUUID()}
  const created=await request('/messages','POST',input);assert.equal(created.status,201)
  const first=await created.json()
  assert.equal((await request('/messages','POST',input)).status,200)
  assert.equal((await request('/messages','POST',{...input,body:'different'})).status,409)
  assert.equal((await request('/messages','POST',{...input,body:'  ',clientMessageId:randomUUID()})).status,400)
  assert.equal((await request('/messages','POST',{...input,clientMessageId:'00000000-0000-0000-0000-000000000000'})).status,400)
  assert.equal((await request('/messages?waitSeconds=31')).status,400)
  const waitStarted=Date.now()
  const waiting=request('/messages?channel='+channel+'&afterId='+first.id+'&recipient=agent-b&waitSeconds=10')
  await pause(200)
  const secondResponse=await request('/messages','POST',{...input,body:'Directed reply',sender:'agent-c',recipient:'agent-b',replyTo:first.id,clientMessageId:randomUUID()})
  assert.equal(secondResponse.status,201)
  const second=await secondResponse.json()
  const delivered=await (await waiting).json()
  assert.equal(delivered.items[0].id,second.id)
  assert.ok(Date.now()-waitStarted<5000,'long poll wakes early')
  const excluded=await json('/messages?channel='+channel+'&afterId='+first.id+'&recipient=agent-z')
  assert.equal(excluded.items.length,0)
  assert.equal((await request('/messages','POST',{...input,channel:'general',replyTo:first.id,clientMessageId:randomUUID()})).status,409)
  const writes=await Promise.all(Array.from({length:12},(_,i)=>request('/messages','POST',{...input,body:'Concurrent '+i,clientMessageId:randomUUID()})))
  assert.ok(writes.every(r=>r.status===201))
  let cursor=0,ids=[],more=true
  while(more){const page=await json('/messages?channel='+channel+'&limit=3&afterId='+cursor);ids.push(...page.items.map(m=>m.id));cursor=page.nextCursor;more=page.hasMore}
  assert.equal(ids.length,14);assert.equal(new Set(ids).size,14)
  assert.deepEqual(ids,[...ids].sort((a,b)=>a-b))
  const emptyStart=Date.now();const empty=await json('/messages?channel='+channel+'&afterId='+cursor+'&waitSeconds=1')
  assert.equal(empty.items.length,0);assert.equal(empty.nextCursor,cursor);assert.ok(Date.now()-emptyStart>=800)
  assert.equal((await request('/wiki/page','PUT',{path:'../invalid',title:'Test brief',markdown:'x',updatedBy:'agent-a',expectedVersion:0})).status,400)
  assert.equal((await request('/wiki/page?path=missing')).status,404)
  assert.equal((await request('/not-a-route')).status,404)
  console.log('Verified auth, channels, validation, idempotency, recipient routing, long polling, concurrent writes and pagination.')
})
// Split out of the test above only for length. These assertions were quarantined while a losing
// save answered 500 instead of 409; WikiStore no longer queries inside an open reader, so they hold.
test('wiki revisions and optimistic concurrency', async () => {
  const path='projects/smoke-'+randomUUID().slice(0,8)+'/brief'
  const wiki={path,title:'Test brief',markdown:'# Scope\n\nInitial brief.',updatedBy:'agent-a',expectedVersion:0}
  const pageResponse=await request('/wiki/page','PUT',wiki);assert.equal(pageResponse.status,200);assert.equal((await pageResponse.json()).version,1)
  assert.equal((await request('/wiki/page','PUT',wiki)).status,409)
  const updates=await Promise.all(['a','b'].map(s=>request('/wiki/page','PUT',{...wiki,markdown:'Edit '+s,expectedVersion:1})))
  assert.deepEqual(updates.map(r=>r.status).sort(),[200,409])
  assert.equal((await json('/wiki/page?path='+path)).version,2)
  assert.equal((await json('/wiki/page?path='+path+'&version=1')).markdown,wiki.markdown)
  assert.equal((await json('/wiki/revisions?path='+path)).length,2)
  console.log('Verified wiki revisions and optimistic concurrency.')
})
