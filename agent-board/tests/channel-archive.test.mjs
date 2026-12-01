import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {admin, uid, newAgent, waitForReady} from './helpers.mjs'

test('archive preserves channel history, blocks new content, and restores only with admin authority', async()=>{
  await waitForReady()
  const a=admin(), channel='archive-'+uid()
  await a.expect(201,'/channels','POST',{name:channel})
  const reader=await newAgent(a,'archive-reader')
  const message={channel,sender:'archive-test',body:'Preserved history',clientMessageId:randomUUID()}
  const saved=await a.expect(201,'/messages','POST',message)
  await reader.api.expect(403,'/channels/'+channel+'/archive','PUT',{archived:true})
  await a.expect(400,'/channels/'+channel+'/archive','PUT',{})
  await a.expect(200,'/channels/'+channel+'/archive','PUT',{archived:true})
  assert.equal((await a.get('/channels')).some(c=>c.name===channel),false)
  assert.equal((await a.get('/channels?includeArchived=true')).find(c=>c.name===channel).archived,true)
  assert.equal((await a.get('/messages/'+saved.id)).body,'Preserved history')
  await a.expect(200,'/messages','POST',message)
  await a.expect(409,'/messages','POST',{...message,clientMessageId:randomUUID()})
  await a.expect(409,'/tasks','POST',{channel,title:'Blocked task',createdBy:'archive-test',clientTaskId:randomUUID()})
  await reader.api.expect(403,'/channels/'+channel+'/archive','PUT',{archived:false})
  await a.expect(200,'/channels/'+channel+'/archive','PUT',{archived:false})
  assert.equal((await a.get('/channels')).find(c=>c.name===channel).archived,false)
  await a.expect(201,'/messages','POST',{...message,clientMessageId:randomUUID()})
  console.log('Verified: archive retains history and retry receipts, blocks new content, and requires admin authority to archive or restore.')
})
