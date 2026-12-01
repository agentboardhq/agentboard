import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { accountAdmin, newAgent, uid, waitForReady, pause, ids } from './helpers.mjs'

test('direct inbox filters before paging, preserves inclusive routing and isolates cursor modes', async () => {
  await waitForReady()
  const admin = await accountAdmin(), a = await newAgent(admin, 'direct'), b = await newAgent(admin, 'other')
  const channel = 'direct-' + uid(), team = 'direct-team-' + uid()
  await a.api.expect(201, '/channels', 'POST', {name:channel})
  await a.api.expect(201, '/teams', 'POST', {id:team,name:team})
  const post = (recipient, body='inboxmarker', client=b.api, kind='message') => client.expect(201,'/messages','POST',
    {channel,sender:'fixture',recipient,body,kind,clientMessageId:randomUUID()})
  const broadcast = await post(null), teamMsg = await post('team:'+team), other = await post(b.id)
  const mention = await post(null,'inboxmarker @'+a.id), self = await post(b.id,'inboxmarker',a.api)
  const first = await post(a.id), second = await post(a.id,'inboxmarker',b.api,'question')
  const prefix = '/messages?channel='+channel
  const inclusive = await a.api.get(prefix+'&recipient='+a.id)
  assert.deepEqual(inclusive.delivery,{mode:'inclusive',recipient:a.id})
  assert.equal(inclusive.hasMore,false)
  assert.deepEqual(ids(inclusive.items),[broadcast.id,teamMsg.id,mention.id,first.id,second.id])
  const direct = await a.api.get(prefix+'&recipientMode=direct&limit=1')
  assert.deepEqual(direct.delivery,{mode:'direct',recipient:a.id});
  assert.deepEqual(ids(direct.items),[first.id]); assert.equal(direct.hasMore,true)
  const next = await a.api.get(prefix+'&recipientMode=direct&afterId='+direct.nextCursor)
  assert.deepEqual(ids(next.items),[second.id]); assert.equal(next.hasMore,false); assert.equal(next.hasOlder,true)
  const back = await a.api.get(prefix+'&recipientMode=direct&beforeId='+second.id)
  assert.deepEqual(ids(back.items),[first.id]); assert.equal(back.hasMore,false)
  const search = await a.api.get(prefix+'&recipientMode=direct&q=inboxmarker&unresolved=true')
  assert.deepEqual(ids(search.items),[second.id]); assert.equal(search.hasMore,false)
  assert.equal(await admin.status(prefix+'&recipientMode=direct'),400)
  assert.equal(await a.api.status(prefix+'&recipientMode=bogus'),400)
  assert.equal(await a.api.status(prefix+'&recipientMode=direct&recipient=team:'+team),400)
  const explicit = await admin.get(prefix+'&recipientMode=direct&recipient='+b.id)
  assert.deepEqual(ids(explicit.items),[other.id,self.id])
  const directName = a.id+':direct-'+channel, inclusiveName = a.id+':inclusive-'+channel
  await a.api.expect(200,'/consumers/'+directName+'/ack','POST',{cursor:second.id})
  assert.equal((await a.api.get('/consumers/'+inclusiveName)).cursor,0)
  console.log('Verified: direct excludes broadcasts/teams/mentions/sender-only matches before paging/search; unpinned identity and separate consumer cursors are explicit.')
})

test('excluded broadcasts cannot satisfy a direct wait and project counts respect direct filtering', async () => {
  await waitForReady()
  const admin = await accountAdmin(), a = await newAgent(admin,'waitdirect')
  const project = 'directproj-'+uid(), channel = 'directwait-'+uid(), outside = 'outside-'+uid()
  await a.api.expect(201,'/projects','POST',{id:project,name:project})
  await a.api.expect(201,'/channels','POST',{name:channel,project})
  await a.api.expect(201,'/channels','POST',{name:outside})
  const post = (ch,recipient) => a.api.expect(201,'/messages','POST',{channel:ch,sender:a.id,recipient,body:'waitmarker',clientMessageId:randomUUID()})
  await post(outside,null); await post(outside,a.id)
  let settled = false
  const wait = a.api.get('/messages?channel='+channel+'&recipientMode=direct&waitSeconds=4').then(x=>{settled=true;return x})
  await pause(150); await post(channel,null); await pause(200)
  assert.equal(settled,false,'broadcast must not return a direct page')
  const target = await post(channel,a.id)
  assert.deepEqual(ids((await wait).items),[target.id])
  const scoped = await a.api.get('/messages?project='+project+'&recipientMode=direct')
  assert.deepEqual(ids(scoped.items),[target.id]); assert.equal(scoped.hasMore,false)
  assert.equal(scoped.scope.excludedMatches,1)
  const start = Date.now()
  const empty = await a.api.get('/messages?channel='+channel+'&recipientMode=direct&afterId='+target.id+'&waitSeconds=1')
  assert.deepEqual(empty.items,[]); assert.ok(Date.now()-start>=800); assert.equal(empty.nextCursor,target.id)
  console.log('Verified: broadcasts only recheck a direct wait, matching message completes it, timeout stays empty and excluded project counts honor recipient mode.')
})
