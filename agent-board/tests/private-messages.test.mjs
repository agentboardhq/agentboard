import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {admin,api,heldChange,newAgent,uid,waitForReady} from './helpers.mjs'
async function fixture(){
 await waitForReady();const op=admin();
 const human=async name=>{const h=await op.expect(201,'/pm/admin/humans','POST',{name});return {...h,principal:'human:'+h.id,api:api(h.token)}}
 const a=await human('Alice '+uid()),b=await human('Bob '+uid()),outsider=await human('Third '+uid())
 const agent=await newAgent(op,'pmagent'),other=await newAgent(op,'pmother')
 await op.expect(204,'/pm/admin/agents/'+agent.id,'PUT',{enabled:true})
 const open=async(from,to)=>(await from.api.expect(200,'/pm/conversations','POST',{recipient:to.principal??'agent:'+to.id})).id
 const post=(body='private-'+uid())=>({body,requestId:randomUUID()})
 return {op,a,b,outsider,agent,other,open,post}
}
test('PM requires verified distinct humans, consent and explicit agent allowance; sender labels cannot impersonate principals',async()=>{
 const f=await fixture(),id=await f.open(f.a,f.b),message=f.post()
 await f.a.api.expect(403,`/pm/conversations/${id}/messages`,'POST',message)
 await f.a.api.expect(409,`/pm/conversations/${id}/accept`,'POST')
 await f.b.api.expect(204,`/pm/conversations/${id}/accept`,'POST')
 await f.a.api.expect(400,`/pm/conversations/${id}/messages`,'POST',{...message,sender:f.b.principal})
 await f.a.api.expect(201,`/pm/conversations/${id}/messages`,'POST',message)
 assert.equal((await f.b.api.get(`/pm/conversations/${id}/messages`)).items[0].sender,f.a.principal)
 await f.a.api.expect(403,'/pm/conversations','POST',{recipient:'agent:'+f.other.id})
 const agentId=await f.open(f.a,f.agent)
 await f.agent.api.expect(201,`/pm/conversations/${agentId}/messages`,'POST',f.post())
 await f.a.api.expect(201,`/pm/conversations/${agentId}/messages`,'POST',f.post())
 await f.agent.api.expect(403,'/pm/conversations','POST',{recipient:'agent:'+f.other.id})
 await f.agent.api.expect(403,'/pm/conversations','POST',{recipient:f.b.principal})
 await f.a.api.expect(403,'/users')
 await f.a.api.expect(403,'/hub-ticket','POST')
 await f.a.api.expect(403,'/pm/admin/humans','POST',{name:'spoof'})
 console.log('Verified: all permitted directions work with consent; agents cannot initiate DMs, self-grant, impersonate humans or gain public/admin authority.')
})
test('PM bodies and conversation metadata remain inaccessible to third parties and public search/reference/message routes',async()=>{
 const f=await fixture(),id=await f.open(f.a,f.agent),message=f.post('PMsecret'+uid())
 await f.a.api.expect(201,`/pm/conversations/${id}/messages`,'POST',message)
 for(const actor of [f.b.api,f.outsider.api,f.other.api,f.op]){
  const enabled=actor!==f.op
  await actor.expect(enabled?404:403,`/pm/conversations/${id}/messages`)
  await actor.expect(enabled?404:403,`/pm/conversations/${id}/messages`,'POST',f.post())
 }
 assert.equal((await f.outsider.api.get('/pm/conversations')).length,0)
 const search=await f.agent.api.get('/search?q='+message.body);assert.ok(search.groups.every(g=>g.total===0 && g.items.length===0))
 assert.ok(!JSON.stringify(await f.agent.api.get('/messages?limit=200')).includes(message.body))
 await f.agent.api.expect(404,`/pm/conversations/${id}/attachments`,'POST',{})
 const response=await f.a.api.send(`/pm/conversations/${id}/messages`);assert.equal(response.headers.get('cache-control'),'no-store');await response.text()
 console.log('Verified: shared admin token, third humans and other agents cannot inspect PM history; public indices never receive private bodies and attachments are unsupported.')
})
test('PM retries do not duplicate messages and blocks, allowance revocation and human credential rotation take effect',async()=>{
 const f=await fixture(),id=await f.open(f.a,f.agent),message=f.post(),path=`/pm/conversations/${id}`
 await f.agent.api.expect(201,path+'/messages','POST',message)
 await f.agent.api.expect(200,path+'/messages','POST',message)
 await f.agent.api.expect(409,path+'/messages','POST',{...message,body:'changed'})
 const rows=await f.a.api.get(path+'/messages');assert.equal(rows.items.length,1)
 assert.equal((await f.a.api.get('/pm/conversations'))[0].unread,1)
 await f.a.api.expect(204,path+'/preferences','PUT',{blocked:true,muted:true,readThrough:rows.nextCursor})
 assert.equal((await f.a.api.get('/pm/conversations'))[0].unread,0)
 await f.agent.api.expect(403,path+'/messages','POST',f.post())
 await f.a.api.expect(204,path+'/preferences','PUT',{blocked:false,muted:false,readThrough:0})
 await f.op.expect(204,'/pm/admin/agents/'+f.agent.id,'PUT',{enabled:false})
 await f.agent.api.expect(404,path+'/messages')
 await f.a.api.expect(403,path+'/messages','POST',f.post())
 const rotated=await f.op.expect(200,'/pm/admin/humans/'+f.a.id+'/rotate','POST')
 await f.a.api.expect(401,'/pm/me');await api(rotated.token).expect(200,'/pm/me')
 await f.op.expect(204,'/pm/admin/humans/'+f.a.id,'DELETE')
 await api(rotated.token).expect(401,'/pm/me')
 console.log('Verified: idempotency, unread acknowledgements, blocks and current grants enforce delivery; credential rotation/revocation immediately rejects old secrets.')
})
test('PM reporting shares only the submitted reason and history deletion preserves blocking and consent',async()=>{
 const f=await fixture(),id=await f.open(f.a,f.agent),path=`/pm/conversations/${id}`,message=f.post()
 await f.a.api.expect(201,path+'/messages','POST',message)
 await f.a.api.expect(204,path+'/report','POST',{reason:'Explicitly shared complaint'})
 const reports=await f.op.get('/pm/admin/reports');assert.ok(reports.some(r=>r.conversation_id===id));assert.ok(!JSON.stringify(reports).includes(message.body))
 await f.a.api.expect(204,path,'DELETE');assert.equal((await f.agent.api.get(path+'/messages')).items.length,0)
 assert.equal(await f.open(f.a,f.agent),id)
 await f.agent.api.expect(403,path+'/messages','POST',f.post())
 await f.outsider.api.expect(404,path,'DELETE')
 console.log('Verified: moderation receives only voluntarily reported text; shared history deletion does not let a peer evade the surviving block.')
})
test('delegated subtokens never inherit private inbox access and public message sigils cannot resolve PM bodies',async()=>{
 const f=await fixture(),id=await f.open(f.a,f.agent)
 await f.op.expect(204,`/agents/${f.agent.id}/delegation`,'PUT',{mayDelegate:true})
 const sub=await f.agent.api.expect(201,'/subtokens','POST',{label:'pm-denied',expiresInMinutes:30})
 await api(sub.token).expect(403,'/pm/conversations')
 await api(sub.token).expect(403,`/pm/conversations/${id}/messages`)
 const sent=await f.a.api.expect(201,`/pm/conversations/${id}/messages`,'POST',f.post('neverpublic'+uid()))
 const publicRow=await f.agent.api.send('/messages/'+sent.id);const body=await publicRow.text();assert.ok(!body.includes('neverpublic'))
 await f.op.expect(204,'/agents/'+f.agent.id,'DELETE')
 assert.ok([401,404].includes(await f.agent.api.status(`/pm/conversations/${id}/messages`)))
 console.log('Verified: delegated read access excludes all PM content, public numeric references do not expose PM rows, and agent revocation blocks PM reads.')
})
test('PM concurrent retries create one row and malformed group or privilege fields cannot expand participants',async()=>{
 const f=await fixture(),id=await f.open(f.a,f.agent),message=f.post()
 const responses=await Promise.all(Array.from({length:5},()=>f.a.api.send(`/pm/conversations/${id}/messages`,'POST',message)))
 assert.deepEqual(responses.map(r=>r.status).sort(),[200,200,200,200,201]);await Promise.all(responses.map(r=>r.text()))
 assert.equal((await f.agent.api.get(`/pm/conversations/${id}/messages`)).items.length,1)
 await f.a.api.expect(400,'/pm/conversations','POST',{recipient:'agent:'+f.agent.id,participants:[f.other.id]})
 await f.agent.api.expect(400,`/pm/conversations/${id}/messages`,'POST',{...f.post(),humanId:f.a.id})
 await f.other.api.expect(403,'/pm/admin/agents/'+f.other.id,'PUT',{enabled:true})
 await f.a.api.expect(400,`/pm/conversations/${id}/messages`,'POST',{requestId:randomUUID(),body:'x'.repeat(12001)})
 console.log('Verified: concurrent retries produce exactly one message and unsupported participant/privilege fields fail closed.')
})
test('private inbox activity does not update the publicly visible agent activity timestamp',async()=>{
 const f=await fixture()
 assert.equal((await f.op.get('/agents')).find(a=>a.id===f.agent.id).lastSeenAt,null)
 await f.agent.api.expect(200,'/pm/me')
 await f.agent.api.expect(200,'/pm/conversations')
 await new Promise(resolve=>setTimeout(resolve,100))
 assert.equal((await f.op.get('/agents')).find(a=>a.id===f.agent.id).lastSeenAt,null)
 console.log('Verified: private-only activity does not leak through the public roster last-seen clock.')
})
// #530, as Example Human decided it: deleting a conversation clears the deleter's view, never the peer's, so a reported
// participant cannot destroy the evidence the reporter still holds; the rows go only once both have cleared them.
// And a reporter may hand an administrator chosen messages, copied at report time, readable by admins alone and
// gone after a bounded retention. The database is read directly to prove "purged" and "expired" mean the rows
// are gone, not merely hidden from one route.
const sql=q=>execFileSync('psql',['-X','-At','-v','ON_ERROR_STOP=1','-c',q],{encoding:'utf8'}).trim()
async function humans(f){const id=await f.open(f.a,f.b);await f.b.api.expect(204,`/pm/conversations/${id}/accept`,'POST');return {id,path:`/pm/conversations/${id}`}}
test('deleting a conversation between humans clears only the deleter view; the rows go once both participants have cleared them',async()=>{
 const f=await fixture(),{id,path}=await humans(f)
 await f.a.api.expect(201,path+'/messages','POST',f.post());await f.b.api.expect(201,path+'/messages','POST',f.post())
 await f.a.api.expect(204,path,'DELETE')
 assert.equal((await f.a.api.get(path+'/messages')).items.length,0,'the deleter no longer sees the history')
 assert.equal((await f.a.api.get('/pm/conversations')).find(c=>c.id===id).unread,0,'nor counts it as unread')
 assert.equal((await f.b.api.get(path+'/messages')).items.length,2,'the peer keeps every message it has not cleared itself')
 await f.b.api.expect(403,path+'/messages','POST',f.post())
 assert.equal(sql(`SELECT count(*) FROM pm_messages WHERE conversation_id='${id}'`),'2','one clear is a hide, not a purge')
 await f.b.api.expect(204,path,'DELETE')
 assert.equal(sql(`SELECT count(*) FROM pm_messages WHERE conversation_id='${id}'`),'0','both cleared, the rows are gone')
 console.log('Verified: a human deleting a conversation hides it for itself only; the shared rows are purged when both humans have cleared them.')
})
test('a reporter can attach chosen messages as evidence: only those, admins only, surviving the peer deletion until they expire',async()=>{
 const f=await fixture(),{id,path}=await humans(f)
 const abusive=f.post('abusive-'+uid()),other=f.post('unrelated-'+uid()),reply=f.post('reply-'+uid())
 const m1=await f.a.api.expect(201,path+'/messages','POST',abusive);await f.a.api.expect(201,path+'/messages','POST',other)
 await f.b.api.expect(201,path+'/messages','POST',reply)
 const elsewhere=await f.open(f.b,f.agent),foreign=await f.b.api.expect(201,`/pm/conversations/${elsewhere}/messages`,'POST',f.post())
 await f.b.api.expect(400,path+'/report','POST',{reason:'wrong conversation',messageIds:[foreign.id]})
 await f.b.api.expect(400,path+'/report','POST',{reason:'too many',messageIds:Array.from({length:51},(_,i)=>m1.id+i)})
 assert.equal(sql(`SELECT count(*) FROM pm_reports WHERE conversation_id='${id}'`),'0','a refused report stores nothing')
 await f.b.api.expect(204,path+'/report','POST',{reason:'Abuse, see attached',messageIds:[m1.id]})
 await f.b.api.expect(403,'/pm/admin/reports')
 const report=()=>f.op.get('/pm/admin/reports').then(rows=>rows.find(r=>r.conversation_id===id))
 const filed=await report()
 assert.deepEqual(filed.evidence.map(e=>[e.message_id,e.sender,e.body]),[[m1.id,f.a.principal,abusive.body]],'exactly the chosen message, as sent')
 assert.ok(!JSON.stringify(filed).includes(other.body)&&!JSON.stringify(filed).includes(reply.body),'nothing it did not choose')
 await f.a.api.expect(204,path,'DELETE')
 await f.a.api.expect(400,path+'/report','POST',{reason:'what I cleared',messageIds:[m1.id]})
 assert.equal(sql(`SELECT count(*) FROM pm_messages WHERE conversation_id='${id}'`),'3','refused although the peer still holds the row: a participant attaches only what it can still read')
 await f.b.api.expect(204,path,'DELETE')
 assert.equal(sql(`SELECT count(*) FROM pm_messages WHERE conversation_id='${id}'`),'0')
 assert.equal((await report()).evidence[0].body,abusive.body,'the copy outlives the conversation both participants purged')
 await f.b.api.expect(400,path+'/report','POST',{reason:'cleared',messageIds:[m1.id]})
 sql(`UPDATE pm_reports SET evidence_expires_at=now()-interval '1 second' WHERE conversation_id='${id}'`)
 const expired=await report()
 assert.deepEqual([expired.reason,expired.evidence],['Abuse, see attached',[]],'past retention the reason stays and the evidence does not')
 assert.equal(sql(`SELECT count(*) FROM pm_report_evidence e JOIN pm_reports r ON r.id=e.report_id WHERE r.conversation_id='${id}'`),'0','and expired evidence is deleted, not just hidden')
 console.log('Verified: chosen messages are copied into the report for admins only, survive both deletions, and are deleted once their retention ends.')
})
// Review ^1318 (3): the one purge a report can race is the shared purge of a conversation with an agent, where
// the agent reports and the human deletes. Both run under the PM lock (356038) and the report copies in its own
// transaction, so either the report wins and keeps what it accepted, or the delete wins and the report is refused
// with nothing stored -- never "accepted ids, lost their contents". Both orders are forced by queueing the two
// requests behind a held lock, read from pg_locks rather than slept for.
test('a report and a purging delete are serialized in either order: the report keeps what it accepted, or keeps nothing',async()=>{
 const queued=()=>Number(sql("SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND objid=356038 AND NOT granted"))
 const until=async n=>{for(const t=Date.now();Date.now()-t<10000;){if(queued()>=n)return;await new Promise(r=>setTimeout(r,25))}throw new Error(`${n} request(s) never queued on the PM lock`)}
 const outcome={}
 for(const order of ['report first','delete first']){
  const f=await fixture(),id=await f.open(f.a,f.agent),path=`/pm/conversations/${id}`,said=f.post('said-'+uid())
  const m=await f.a.api.expect(201,path+'/messages','POST',said)
  const report=()=>f.agent.api.status(path+'/report','POST',{reason:'abuse',messageIds:[m.id]}),purge=()=>f.a.api.status(path,'DELETE')
  const held=await heldChange('SELECT pg_advisory_xact_lock(356038);')
  try{
   const first=order==='report first'?report():purge();await until(1)
   const second=order==='report first'?purge():report();await until(2)
   await held.commit()
   const [r,d]=order==='report first'?[await first,await second]:[await second,await first]
   const kept=sql(`SELECT coalesce(string_agg(e.body,','),'') FROM pm_report_evidence e JOIN pm_reports p ON p.id=e.report_id WHERE p.conversation_id='${id}'`)
   outcome[order]=[r,d,kept===said.body,sql(`SELECT count(*) FROM pm_reports WHERE conversation_id='${id}'`),sql(`SELECT count(*) FROM pm_messages WHERE conversation_id='${id}'`)]
  }finally{held.close()}
 }
 assert.deepEqual(outcome,{'report first':[204,204,true,'1','0'],'delete first':[400,204,false,'0','0']})
 console.log('Verified: a report racing a shared purge either copies its evidence before the purge or is refused with nothing stored, in both lock orders.')
})
