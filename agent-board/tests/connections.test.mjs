import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { admin, api, newAgent, uid, waitForReady } from './helpers.mjs'

test('connections preserve operator settings while agent permissions default deny and cannot execute an absent adapter', async () => {
  await waitForReady()
  const operator = admin(), bridge = await newAgent(operator, 'conn-bridge'), reader = await newAgent(operator, 'conn-reader'), other = await newAgent(operator, 'conn-other')
  const project = 'connections-' + uid()
  await operator.expect(201, '/projects', 'POST', {id: project, name: 'Connection test'})
  const input = {id: randomUUID(), expectedVersion: 0, name: 'Test Slack', provider: 'slack', tenant: 'workspace-test',
    project, bridgeAgent: bridge.id, credentialRef: 'slack-test', resources: ['C001', 'C002'], state: 'configured', grants: []}
  await api().expect(401, '/connections')
  for (const [method, path, body] of [['GET','/connections'], ['GET','/connections/'+input.id],
    ['POST','/connections',input], ['PUT','/connections/'+input.id,input]]) {
    await reader.api.expect(403, path, method, body)
  }
  let row = await operator.expect(201, '/connections', 'POST', input)
  assert.equal(row.adapterStatus, 'not-installed')
  assert.equal((await operator.expect(200, '/connections', 'POST', input)).id, row.id)
  await operator.expect(409, '/connections', 'POST', {...input, name: 'Different'})
  assert.deepEqual(await operator.get('/connections/'+row.id), row)
  const check = (client, action='read', resource='C001') => client.get('/connection-access/'+row.id+'?'+new URLSearchParams({action,resource}))
  assert.deepEqual(await check(reader.api), {configurationAllows:false,mayExecute:false,reason:'not-granted'})
  const edit = changes => ({...input, ...changes, expectedVersion:row.version})
  row = await operator.expect(200, '/connections/'+row.id, 'PUT', edit({grants:[
    {agent:reader.id, actions:['read','create'], resources:['C001']}
  ]}))
  assert.deepEqual(await check(reader.api), {configurationAllows:true,mayExecute:false,reason:'adapter-not-installed'})
  assert.equal((await check(reader.api,'create')).configurationAllows,true)
  const bindingHash = createHash('sha256').update(['agentboard-connection-v1',row.id,input.provider,
    input.tenant,input.project,input.bridgeAgent,input.credentialRef].join('\n')).digest('hex')
  const runtimePath = '/connection-access/'+row.id+'/runtime-policy'
  const runtimeInput = {action:'create',resource:'C001',bindingHash}
  const policy = await reader.api.expect(200,runtimePath,'POST',runtimeInput)
  assert.equal(policy.agentId,reader.id)
  assert.equal(policy.configurationAllows,true)
  assert.equal(policy.bindingHash,bindingHash)
  assert.equal(policy.executionAuthority,'local-adapter-required')
  assert.equal(JSON.stringify(policy).includes(input.credentialRef),false)
  for (const client of [other.api,bridge.api,operator]) {
    const denied = await client.expect(200,runtimePath,'POST',runtimeInput)
    assert.equal(denied.configurationAllows,false)
    assert.equal(denied.bindingHash,null)
  }
  assert.equal((await reader.api.expect(200,runtimePath,'POST', {...runtimeInput,bindingHash:'0'.repeat(64)})).configurationAllows,false)
  await reader.api.expect(400,runtimePath,'POST',{...runtimeInput,agentId:other.id})
  await reader.api.expect(400,runtimePath,'POST',{...runtimeInput,bindingHash:'invalid'})
  for (const action of ['update','delete']) assert.equal((await check(reader.api,action)).configurationAllows,false)
  assert.equal((await check(reader.api,'read','C002')).configurationAllows,false)
  assert.equal((await check(other.api)).configurationAllows,false)
  assert.equal((await check(bridge.api)).configurationAllows,false, 'bridge is not implicitly authorized')
  assert.equal((await check(operator)).configurationAllows,false, 'admin settings access is not an initiating-agent grant')
  await reader.api.expect(400, '/connection-access/'+row.id+'?action=execute&resource=C001')
  await operator.expect(409, '/connections/'+row.id, 'PUT', {...input, expectedVersion:1})
  await operator.expect(409, '/connections/'+row.id, 'PUT', edit({tenant:'another-tenant'}))
  const grant = {agent:reader.id, actions:['read'], resources:['C001']}
  for (const changes of [
    {resources:[]}, {resources:['*']}, {resources:['https://user:password@example.com']},
    {grants:[{...grant,actions:['execute']}]}, {grants:[{...grant,resources:['C999']}]},
    {grants:[grant,grant]}, {grants:[null]}, {grants:null},
    {grants:[{...grant,agent:'missing-'+uid()}]}, {apiKey:'never-store-this-secret'},
  ]) await operator.expect(400, '/connections', 'POST', {...input,id:randomUUID(),...changes})
  const simultaneous = await Promise.all(['First','Second'].map(name =>
    operator.send('/connections/'+row.id,'PUT',edit({name,grants:row.grants}))))
  assert.deepEqual(simultaneous.map(r=>r.status).sort(),[200,409])
  for (const r of simultaneous) await r.text()
  row = await operator.get('/connections/'+row.id)
  row = await operator.expect(200, '/connections/'+row.id, 'PUT', edit({grants:row.grants,state:'paused'}))
  assert.equal((await check(reader.api)).configurationAllows,false)
  assert.equal((await reader.api.expect(200,runtimePath,'POST',runtimeInput)).configurationAllows,false)
  row = await operator.expect(200, '/connections/'+row.id, 'PUT', edit({grants:row.grants,state:'configured'}))
  assert.equal((await check(reader.api)).configurationAllows,true)
  row = await operator.expect(200, '/connections/'+row.id, 'PUT', edit({grants:row.grants,state:'revoked'}))
  assert.equal((await check(reader.api)).configurationAllows,false)
  row = await operator.expect(200, '/connections/'+row.id, 'PUT', edit({grants:row.grants,state:'configured'}))
  await operator.expect(204, '/agents/'+bridge.id, 'DELETE')
  assert.equal((await check(reader.api)).configurationAllows,false, 'disabled bridge invalidates grants immediately')
  row = await operator.expect(200, '/connections/'+row.id, 'PUT', edit({grants:row.grants,state:'revoked'}))
  await operator.expect(400, '/connections/'+row.id, 'PUT', edit({grants:row.grants,state:'configured'}))
  // UUID paging is stable across a reload and never silently truncates an account list.
  const seen=[];let cursor=''
  do {
    const page=await operator.get('/connections?limit=1'+(cursor?'&afterId='+cursor:''))
    seen.push(...page.items.map(x=>x.id));cursor=page.hasMore?page.nextCursor:''
  } while(cursor)
  assert.equal(seen.filter(id=>id===row.id).length,1)
  assert.equal(JSON.stringify(await check(reader.api)).includes('slack-test'),false)
  console.log('Verified: operator-only registry, durable reload, UUID retries/paging, stale edit conflicts, per-agent operation/resource grants, revoke/disable denial and no execution without an adapter.')
})
