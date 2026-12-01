import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {api,accountAdmin,heldChange,uid,until} from './helpers.mjs'
const sql=text=>execFileSync('psql',['-XAt','-v','ON_ERROR_STOP=1','-c',text],{encoding:'utf8'}).trim()
const password='account-lifetime-fixture-password'
async function person(isAdmin=true){
 const root=await accountAdmin(),email=uid()+'@example.test'
 const user=await root.expect(201,'/auth/accounts','POST',{name:'Account lifetime '+uid(),email,password,isAdmin})
 const session=await api().expect(200,'/auth/login','POST',{email,password})
 return {...user,email,client:api(session.token),hash:createHash('sha256').update(session.token).digest('hex').toUpperCase()}
}
async function expireDuring(editor,lock,request){
 sql(`UPDATE human_sessions SET expires_at=clock_timestamp()+interval '3 seconds' WHERE token_hash='${editor.hash}'`)
 const held=await heldChange(lock+';');let pending
 try{
  pending=request();await held.blocking()
  await until('administrator session expiry',async()=>sql(`SELECT expires_at<=clock_timestamp() FROM human_sessions WHERE token_hash='${editor.hash}'`)==='t')
  await held.commit();return await pending
 }finally{held.close();if(pending)await pending.catch(()=>{})}
}
const snapshot=id=>sql(`SELECT jsonb_build_object('account',to_jsonb(h),
 'sessions',(SELECT jsonb_agg(token_hash ORDER BY token_hash) FROM human_sessions WHERE human_id=h.id),
 'inbox',(SELECT to_jsonb(p) FROM pm_humans p WHERE p.id=h.pm_identity_id)) FROM human_accounts h WHERE h.id='${id}'`)

test('account creation rolls back its user and inbox if the administrator expires during inbox creation',async()=>{
 const editor=await person(),email=uid()+'@example.test',name='Refused '+uid()
 assert.equal(await expireDuring(editor,'LOCK TABLE pm_humans IN SHARE MODE',()=>editor.client.status('/auth/accounts','POST',{name,email,password,isAdmin:true})),403)
 assert.equal(sql(`SELECT count(*) FROM human_accounts WHERE email='${email}'`),'0')
 assert.equal(sql(`SELECT count(*) FROM users WHERE display_name='${name}'`),'0')
 assert.equal(sql(`SELECT count(*) FROM pm_humans WHERE name='${name}'`),'0')
 await (await accountAdmin()).expect(201,'/auth/accounts','POST',{name,email,password,isAdmin:true})
 console.log('Verified: late-expired administrator cannot create account/user/inbox; live administration still works.')
})

for(const targetKind of ['other','self']) for(const action of ['reset','disable']){
 test(`${targetKind} account ${action} rolls back account, sessions and inbox after late caller expiry`,async()=>{
  const editor=await person(),target=targetKind==='self'?editor:await person(false)
  const before=snapshot(target.id)
  const body=action==='disable'?{enabled:false}:{enabled:true,password:'replacement-fixture-password'}
  assert.equal(await expireDuring(editor,`SELECT id FROM pm_humans WHERE id='${target.id}' FOR UPDATE`,()=>editor.client.status('/auth/accounts/'+target.id,'PATCH',body)),403)
  assert.equal(snapshot(target.id),before)
  console.log(`Verified: expired ${targetKind} ${action} rolls back account mutation, session deletion and inbox change.`)
 })
}

for(const action of ['reset','disable']){
 test(`a live administrator can intentionally ${action} their own account and end their sessions`,async()=>{
  const editor=await person()
  const body=action==='disable'?{enabled:false}:{password:'self-reset-fixture-password'}
  await editor.client.expect(204,'/auth/accounts/'+editor.id,'PATCH',body)
  assert.equal(sql(`SELECT count(*) FROM human_sessions WHERE human_id='${editor.id}'`),'0')
  if(action==='disable'){
   assert.equal(sql(`SELECT enabled FROM human_accounts WHERE id='${editor.id}'`),'f')
   assert.equal(sql(`SELECT enabled FROM pm_humans WHERE id='${editor.id}'`),'f')
  }else await api().expect(200,'/auth/login','POST',{email:editor.email,password:body.password})
  console.log(`Verified: live self-${action} preserves intentional revocation and last-admin protection remains separately tested.`)
 })
}
