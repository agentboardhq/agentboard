import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { admin as operator, api, base, uid, newAgent, waitForReady, accountAdmin, heldChange, suiteOwner } from './helpers.mjs'
const admin=operator(), anonymous=api()
const password='test-only-human-password-381'
async function account(isAdmin=false) {
  const email=uid()+'@example.test'
  const user=await (await accountAdmin()).expect(201,'/auth/accounts','POST',{name:'Same display name',email,password,isAdmin})
  const session=await anonymous.expect(200,'/auth/login','POST',{email:email.toUpperCase(),password})
  return {user,email,token:session.token,api:api(session.token),actor:'human:'+user.id}
}
async function upload(client,uploadedBy) {
  const form=new FormData();form.append('file',new Blob(['human upload '+uid()]),'human.txt')
  if(uploadedBy)form.append('uploadedBy',uploadedBy)
  const response=await fetch(base+'/api/v1/attachments',{method:'POST',headers:{Authorization:'Bearer '+client.token},body:form})
  assert.equal(response.status,201,await response.clone().text());return response.json()
}
test('human accounts pin public attribution and upload ownership without promoting PM credentials',async()=>{
  await waitForReady()
  const first=await account(),second=await account(),agent=await newAgent(admin,'human-test-agent')
  assert.notEqual(first.actor,second.actor)
  const who=await first.api.get('/whoami');assert.equal(who.humanId,first.user.id);assert.equal(who.agentId,null);assert.equal(who.isAdmin,false)
  assert.equal(await first.api.status('/auth/accounts'),403)
  const project='human-guard-'+uid(),team='human-guard-'+uid()
  await admin.expect(201,'/projects','POST',{id:project,name:project})
  await agent.api.expect(201,'/teams','POST',{id:team,name:team})
  await admin.expect(204,'/provisioning/policy/'+agent.id,'PUT',{expectedVersion:0,policy:{mayCreateAgents:true,projects:[project],teams:[team],roles:['implementer'],modes:['invite'],maxAgents:1,maxInviteMinutes:30}})
  const invite=await agent.api.expect(201,'/provisioning/requests','POST',{requestId:randomUUID(),agentId:'human-guard-'+uid(),purpose:'authorization regression',project,team,role:'implementer',mode:'invite',expiresInMinutes:10})
  assert.deepEqual(await first.api.get('/provisioning/requests'),[])
  assert.equal(await first.api.status('/provisioning/requests/'+invite.id,'DELETE'),404)
  assert.ok((await agent.api.get('/provisioning/requests')).some(x=>x.id===invite.id&&x.state==='invited'))
  assert.equal(await first.api.status('/provisioning/requests/not-mine','DELETE'),404)
  assert.equal(await first.api.status('/agents','POST',{}),403)
  const message=await first.api.expect(201,'/messages','POST',{channel:'general',sender:agent.id,body:'human attribution',clientMessageId:randomUUID()})
  assert.equal(message.sender,first.actor)
  const task=await first.api.expect(201,'/tasks','POST',{channel:'general',createdBy:agent.id,title:'Human owned task',body:'',assignee:first.actor,clientTaskId:randomUUID()})
  assert.equal(task.createdBy,first.actor);assert.equal(task.assignee,first.actor)
  assert.equal(await second.api.status('/tasks/'+task.id+'/complete','POST',{agent:first.actor}),403)
  const file=await upload(first,agent.id);assert.equal(file.uploadedBy,first.actor)
  assert.ok((await first.api.get('/attachments')).some(x=>x.id===file.id))
  assert.equal(await second.api.status('/attachments/'+file.id,'DELETE'),404)
  assert.equal(await first.api.status('/attachments/'+file.id,'DELETE'),204)
  assert.equal(await first.api.status('/hub-ticket','POST'),403)
  const directory=await first.api.get('/humans');assert.ok(directory.some(x=>x.id===first.actor));assert.ok(directory.every(x=>!('email' in x)&&!('passwordHash' in x)))
  const wiki=await first.api.expect(200,'/wiki/page','PUT',{path:'human-'+uid(),title:'Human page',markdown:'body',updatedBy:agent.id,expectedVersion:0});assert.equal(wiki.updatedBy,first.actor)
  const pm=await first.api.get('/pm/me');assert.equal(pm.principal,first.actor)
  assert.equal(await admin.status('/users/'+first.user.userId,'DELETE'),409)
  assert.equal(await anonymous.status('/auth/accounts'),401)
  console.log('Verified: distinct human identities pin authors/assignees/uploads, refuse admin and cross-owner actions, and retain a separate personal inbox.')
})
test('logout, password change, admin reset and suspension revoke human sessions',async()=>{
  const h=await account()
  assert.equal(await h.api.status('/auth/logout','POST'),204)
  assert.equal(await h.api.status('/whoami'),401)
  let session=await anonymous.expect(200,'/auth/login','POST',{email:h.email,password})
  const signed=api(session.token),newPassword='changed-test-only-password'
  assert.equal(await signed.status('/auth/password','POST',{currentPassword:'wrong',password:newPassword}),400)
  assert.equal(await signed.status('/auth/password','POST',{currentPassword:password,password:newPassword}),204)
  assert.equal(await signed.status('/whoami'),401)
  assert.equal(await anonymous.status('/auth/login','POST',{email:h.email,password}),401)
  session=await anonymous.expect(200,'/auth/login','POST',{email:h.email,password:newPassword})
  await (await accountAdmin()).expect(204,'/auth/accounts/'+h.user.id,'PATCH',{password})
  assert.equal(await api(session.token).status('/whoami'),401)
  session=await anonymous.expect(200,'/auth/login','POST',{email:h.email,password})
  await (await accountAdmin()).expect(204,'/auth/accounts/'+h.user.id,'PATCH',{enabled:false})
  assert.equal(await api(session.token).status('/whoami'),401)
  assert.equal(await anonymous.status('/auth/login','POST',{email:h.email,password}),401)
  await (await accountAdmin()).expect(204,'/auth/accounts/'+h.user.id,'PATCH',{enabled:true})
  assert.equal(await api(session.token).status('/whoami'),401)
  console.log('Verified: logout, password changes, resets and suspension revoke sessions; re-enabling never resurrects them.')
})
test('administrator email accounts are pinned and the local recovery token stays usable',async()=>{
  const h=await account(true)
  const message=await h.api.expect(201,'/messages','POST',{channel:'general',sender:'invented-agent',body:'admin still attributed',clientMessageId:randomUUID()})
  assert.equal(message.sender,h.actor)
  assert.equal(await h.api.status('/auth/accounts'),200)
  const local=await admin.get('/whoami');assert.equal(local.localAdminToken,true);assert.equal(local.humanName,'Local administrator')
  assert.equal(await h.api.status('/auth/accounts/'+local.humanId,'PATCH',{enabled:false}),404)
  assert.equal((await admin.get('/whoami')).isAdmin,true)
  console.log('Verified: named administrator writes remain attributed and account administration cannot disable the local recovery token.')
})


test('repeated password guesses lock the account until administrator recovery',async()=>{
  const h=await account()
  for(let i=0;i<5;i++) assert.equal(await anonymous.status('/auth/login','POST',{email:h.email,password:'wrong'}),401)
  assert.equal(await anonymous.status('/auth/login','POST',{email:h.email,password}),401)
  await (await accountAdmin()).expect(204,'/auth/accounts/'+h.user.id,'PATCH',{password})
  assert.equal(await anonymous.status('/auth/login','POST',{email:h.email,password}),200)
  console.log('Verified: five failed guesses lock even the correct password, and explicit administrator recovery clears the lock.')
})

// AN ADMIN DISABLED WHILE ITS REQUEST WAITS (#492, found in review ^983). A request authenticates once, at
// the door; disabling that admin can commit while the request waits for a lock, and the request then carries
// on as an admin it no longer is. For these four writes that is the difference between an admin's last act
// and a disabled account's first: a policy grant, the can-wake flag, a successor admin -- which would outlive
// the disable entirely -- and a password reset, which is signing in as somebody. Each is fired while a
// disable is held open exactly as the real one runs it (bootstrap lock exclusive, account disabled, sessions
// ended), must wait for it rather than answer first, and must then be refused.
test('an admin disabled while its request waits cannot finish that request as an admin', async () => {
  await waitForReady()
  const named = await accountAdmin()
  const pw = 'admin-race-test-only-password'
  const account = async (label, isAdmin) => {
    const email = `${label}-${uid()}@example.test`
    const made = await named.expect(201, '/auth/accounts', 'POST', { name: label, email, password: pw, isAdmin })
    const session = await anonymous.expect(200, '/auth/login', 'POST', { email, password: pw })
    return { id: made.id, email, api: api(session.token) }
  }
  const target = await newAgent(admin, 'admin-race-target')
  const victim = await account('admin-race-victim', false)
  const cases = [
    ['a work-giver allow', a => a.api.status(`/agents/${target.id}/work-givers`, 'PUT', { principal: 'operator', allowed: true })],
    ['the can-wake flag', a => a.api.status(`/agents/${target.id}/gives-work-to-agents`, 'PUT', { enabled: true })],
    ['a successor admin', a => a.api.status('/auth/accounts', 'POST',
      { name: 'successor', email: `admin-race-successor-${uid()}@example.test`, password: pw, isAdmin: true })],
    ['a password reset', a => a.api.status(`/auth/accounts/${victim.id}`, 'PATCH', { password: 'reset-by-a-disabled-admin' })],
  ]
  // Every case runs and reports before anything is asserted, so a failure names every write that got through.
  const outcomes = []
  for (const [what, act] of cases) {
    const doomed = await account('admin-race-admin', true)
    const disable = `SELECT pg_advisory_xact_lock(492047);
      UPDATE human_accounts SET enabled=false WHERE id='${doomed.id}';
      DELETE FROM human_sessions WHERE human_id='${doomed.id}';`
    const held = await heldChange(disable)
    try {
      const pending = act(doomed)
      const waited = held.blocking().then(() => ({ waited: true }), error => ({ error }))
      const first = await Promise.race([pending.then(status => ({ status })), waited])
      await held.commit()
      outcomes.push(`${what}: ${first.waited ? 'waited' : first.error ? String(first.error) : 'answered before the disable committed'}`
        + ` -> ${await pending}`)
    } finally { held.close() }
  }
  // Waiting is half of it -- a write that never waits was decided before the disable -- and 403 the other.
  assert.deepEqual(outcomes, cases.map(([what]) => `${what}: waited -> 403`))
  const policy = await named.get(`/agents/${target.id}/work-givers`)
  assert.deepEqual([policy.entries, policy.givesWorkToAgents], [[], false], 'no grant and no flag landed')
  assert.equal(await anonymous.status('/auth/login', 'POST', { email: victim.email, password: 'reset-by-a-disabled-admin' }), 401,
    'and the reset did not land')
  console.log('Verified: policy grant, flag, successor admin and password reset all waited for the disable and were refused.')
})


test('human sessions cannot mint hub tickets through routed spelling variants',async()=>{
 await waitForReady()
 const h=await account(),failures=[]
 for(const path of ['/hub-ticket','/hub-ticket/','/HUB-TICKET/','/hub%2Dticket/','/hub-ticket//']){
  const response=await h.api.send(path,'POST'),body=await response.json().catch(()=>null)
  // Capture whether a bad mint also crosses the second, independent redemption boundary.
  // Do not print the ticket; it is still a credential even in an isolated fixture.
  if(response.ok){
   const handshake=await fetch(base+'/hubs/board/negotiate?negotiateVersion=1&access_token='+encodeURIComponent(body.ticket),{method:'POST'})
   assert.equal(handshake.status,401,'human-bound tickets must also fail redemption')
   await handshake.text()
  }
  if(![403,404,405].includes(response.status)) failures.push({path,status:response.status})
 }
 assert.deepEqual(failures,[],'route spelling must not change human ticket-mint authority')
 for(const client of [admin,(await newAgent(admin,'ticket-route')).api]){
  const issued=await client.expect(200,'/hub-ticket/','POST')
  assert.ok(issued.ticket)
 }
 console.log('Verified: human ticket minting is refused across case/trailing/encoded route variants; full agents and local admin retain ticket access.')
})


test('route normalization preserves pending invite PM-only and delegated credential boundaries',async()=>{
 await waitForReady()
 const owner=await suiteOwner(admin)
 const invite=await admin.expect(201,'/invites','POST',{userId:owner,note:'route fixture',expiresInMinutes:30})
 const pending=await api(invite.token).expect(201,'/invites/redeem','POST',{agentId:'route-pending-'+uid(),description:'route fixture'})
 const unused=await admin.expect(201,'/invites','POST',{userId:owner,note:'unused route fixture',expiresInMinutes:30})
 const pm=await admin.expect(201,'/pm/admin/humans','POST',{name:'Route PM fixture'})
 const agent=await newAgent(admin,'route-delegator')
 await admin.expect(204,`/agents/${agent.id}/delegation`,'PUT',{mayDelegate:true})
 const sub=await agent.api.expect(201,'/subtokens','POST',{label:'route fixture',expiresInMinutes:30})
 const variants=['/api/v1/messages','/API/V1/MESSAGES/','/api/v1/%6dessages/','/ap%69/v1/messages','/api//v1/messages','/api/v1/pm/../messages','/api/v1/pm%2F..%2Fmessages']
 for(const [label,token,method] of [['anonymous',null,'GET'],['invite',unused.token,'GET'],['pending',pending.token,'GET'],['PM-only',pm.token,'GET'],['delegated',sub.token,'POST']]){
  for(const path of variants){
   const response=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
    body:method==='POST'?JSON.stringify({channel:'general',sender:agent.id,body:'must not be written',clientMessageId:randomUUID()}):undefined})
   await response.text()
   assert.ok([400,401,403,404,405].includes(response.status),`${label} ${method} ${path}: unexpected ${response.status}`)
  }
 }
 assert.equal((await api(pending.token).get('/WHOAMI')).pending,true)
 assert.ok((await api(sub.token).get('/MESSAGES/?limit=1')).items)
 assert.ok((await api(pm.token).get('/PM/ME/')).principal)
 console.log('Verified: 35 route/credential negative cases retain public-read, write and PM isolation; permitted pending/delegated/PM reads still work.')
})
