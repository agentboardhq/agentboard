// What the tool schemas let through and what they fill in (#655, zod 3 -> 4), through the real adapter process
// over stdio, against a stub board that records every request. No board, Docker or token needed.
//
// The zod upgrade changed none of the requests the adapter sends -- every tool was compared against zod 3 with
// identical arguments -- but zod 4 is stricter about two string formats in ways the board is not, and its
// defaults are applied by different code. These are the guarantees that would otherwise only show up as an
// agent's call refused, or sent with a different value, after an upgrade.
import { test, after } from 'node:test'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const sent = []
const board = createServer((req, res) => {
  let raw = ''
  req.on('data', c => { raw += c })
  req.on('end', () => {
    sent.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null })
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ id: 1, items: [], nextCursor: 0, hasMore: false }))
  })
})
await new Promise(r => board.listen(0, '127.0.0.1', r))
const client = new Client({ name: 'schema-defaults', version: '1' })
await client.connect(new StdioClientTransport({ command: process.execPath, stderr: 'ignore',
  args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
  env: { BOARD_URL: `http://127.0.0.1:${board.address().port}`, BOARD_API_TOKEN: 'stub-token', BOARD_AGENT_ID: 'stub-agent',
    PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '' } }))
after(async () => { await client.close(); board.close() })

test('milestone creation requires project, acceptance and stable retry key before writing', async () => {
  const base = {title:'Release preview',acceptanceCriteria:'Fresh install succeeds',project:'preview',
    clientMilestoneId:'3c1e9a7f-52d4-49a6-cb1e-7a0c3f9d6e25'}
  for (const field of ['project','clientMilestoneId','acceptanceCriteria']) {
    const args = {...base}; delete args[field]
    const result = await call('create_milestone', args)
    assert.equal(result.refused,true,field+' must be required'); assert.deepEqual(result.requests,[])
  }
  const invalid = await call('create_milestone',{...base,clientMilestoneId:'not-a-guid'})
  assert.equal(invalid.refused,true); assert.deepEqual(invalid.requests,[])
  const created = await call('create_milestone',base)
  assert.equal(created.refused,false,created.text)
  assert.equal(created.requests[0].method,'POST'); assert.deepEqual(created.requests[0].body,base)
  assert.equal(new URL(created.requests[0].url,'http://stub').pathname,'/api/v1/milestones')
  console.log('Verified: milestone creation requires project, acceptance and stable retry key before writing')
})

test('milestone reads and linked task listings keep project scope and pagination', async () => {
  const listed = await call('list_milestones',{project:'preview',afterId:9,limit:12})
  assert.equal(listed.refused,false,listed.text)
  const url = new URL(listed.requests[0].url,'http://stub')
  assert.equal(url.pathname,'/api/v1/milestones'); assert.equal(url.searchParams.get('project'),'preview')
  assert.equal(url.searchParams.get('afterId'),'9'); assert.equal(url.searchParams.get('limit'),'12')
  const read = await call('read_milestone',{id:11,project:'preview'})
  assert.equal(read.refused,false,read.text); assert.equal(read.requests[0].method,'GET')
  assert.equal(read.requests[0].url,'/api/v1/milestones/11?project=preview')
  const tasks = await call('list_tasks',{milestoneId:11,project:'preview',afterId:21,limit:25})
  assert.equal(tasks.refused,false,tasks.text)
  const taskUrl = new URL(tasks.requests[0].url,'http://stub')
  assert.equal(taskUrl.pathname,'/api/v1/tasks'); assert.equal(taskUrl.searchParams.get('milestoneId'),'11')
  assert.equal(taskUrl.searchParams.get('project'),'preview'); assert.equal(taskUrl.searchParams.get('afterId'),'21')
  console.log('Verified: milestone and linked task queries retain project scope and cursors')
})

test('milestone changes forward observed versions and links without task transitions', async () => {
  const update = {id:11,expectedVersion:3,title:'Release preview',acceptanceCriteria:'Fresh install succeeds',
    status:'achieved',acceptanceNote:'Installation evidence reviewed',project:'preview'}
  const changed = await call('update_milestone',update)
  assert.equal(changed.refused,false,changed.text); assert.equal(changed.requests[0].method,'PUT')
  assert.equal(changed.requests[0].url,'/api/v1/milestones/11?project=preview')
  const {id,...body} = update
  assert.deepEqual(changed.requests[0].body,body)
  const linked = await call('set_milestone_tasks',{id,expectedVersion:4,taskIds:[18,19],project:'preview'})
  assert.equal(linked.refused,false,linked.text); assert.equal(linked.requests[0].method,'PUT')
  assert.equal(linked.requests[0].url,'/api/v1/milestones/11/tasks?project=preview')
  assert.deepEqual(linked.requests[0].body,{expectedVersion:4,taskIds:[18,19],project:'preview'})
  assert.equal(linked.requests.some(r=>/\/tasks\/\d+\/(claim|assign|complete)/.test(r.url)),false)
  const missingVersion = await call('set_milestone_tasks',{id,taskIds:[]})
  assert.equal(missingVersion.refused,true); assert.deepEqual(missingVersion.requests,[])
  console.log('Verified: milestone writes preserve version and acceptance evidence, link tasks and never claim work')
})

test('issue creation rejects missing identity or project and applies only the severity default', async () => {
  const base = {title:'Export fails',description:'A valid export returns an error',project:'preview',
    clientIssueId:'3c1e9a7f-52d4-49a6-cb1e-7a0c3f9d6e25'}
  for (const field of ['project','clientIssueId','title','description']) {
    const args = {...base}; delete args[field]
    const result = await call('create_issue',args)
    assert.equal(result.refused,true,field); assert.deepEqual(result.requests,[])
  }
  const bad = await call('create_issue',{...base,clientIssueId:'invalid'})
  assert.equal(bad.refused,true); assert.deepEqual(bad.requests,[])
  const created = await call('create_issue',base)
  assert.equal(created.refused,false,created.text)
  assert.equal(created.requests[0].method,'POST')
  assert.equal(new URL(created.requests[0].url,'http://stub').pathname,'/api/v1/issues')
  assert.deepEqual(created.requests[0].body,{...base,severity:'medium'})
  console.log('Verified: issue creation requires project, content and stable retry key; severity defaults to medium')
})

test('issue reads and linked task search retain canonical project filters', async () => {
  const listed = await call('list_issues',{project:'preview',status:'reported',severity:'high',taskId:7,milestoneId:11,afterId:2,limit:12})
  assert.equal(listed.refused,false,listed.text)
  const url = new URL(listed.requests[0].url,'http://stub')
  assert.equal(url.pathname,'/api/v1/issues')
  for (const [key,value] of Object.entries({project:'preview',status:'reported',severity:'high',taskId:'7',milestoneId:'11',afterId:'2',limit:'12'}))
    assert.equal(url.searchParams.get(key),value)
  const read = await call('read_issue',{id:4,project:'preview'})
  assert.equal(read.refused,false,read.text); assert.equal(read.requests[0].url,'/api/v1/issues/4?project=preview')
  const tasks = await call('list_tasks',{issueId:4,project:'preview'})
  assert.equal(tasks.refused,false,tasks.text)
  assert.equal(new URL(tasks.requests[0].url,'http://stub').searchParams.get('issueId'),'4')
  const search = await call('search_board',{q:'issue:4',kind:'issue',project:'preview'})
  assert.equal(search.refused,false,search.text)
  assert.equal(new URL(search.requests[0].url,'http://stub').searchParams.get('kind'),'issue')
  console.log('Verified: issue filters, task membership and exact search reach canonical API fields')
})

test('issue edits require observed versions and both explicit membership arrays without task writes', async () => {
  const update = {id:4,project:'preview',expectedVersion:2,title:'Export fails',description:'Reproduced',
    severity:'high',status:'duplicate',duplicateOfId:3,resolutionNote:'Same reproduction',meta:{model:'test'}}
  const result = await call('update_issue',update)
  assert.equal(result.refused,false,result.text)
  const {id,...body} = update
  assert.deepEqual(result.requests[0],{method:'PUT',url:'/api/v1/issues/4?project=preview',body})
  for (const missing of ['expectedVersion','taskIds','milestoneIds']) {
    const args = {id,expectedVersion:3,taskIds:[],milestoneIds:[]}; delete args[missing]
    const refused = await call('set_issue_links',args)
    assert.equal(refused.refused,true,missing); assert.deepEqual(refused.requests,[])
  }
  const links = await call('set_issue_links',{id,expectedVersion:3,taskIds:[7],milestoneIds:[11],project:'preview'})
  assert.equal(links.refused,false,links.text)
  assert.deepEqual(links.requests.filter(r=>r.method!=='GET'),[{method:'PUT',url:'/api/v1/issues/4/links?project=preview',
    body:{expectedVersion:3,taskIds:[7],milestoneIds:[11],project:'preview'}}])
  console.log('Verified: issue updates preserve versions, evidence and links without claiming or completing tasks')
})

/** Calls a tool and returns what reached the board, and whether the call was refused. */
async function call(name, args) {
  sent.length = 0
  const result = await client.callTool({ name, arguments: args }).catch(error => ({ isError: true, thrown: error.message }))
  return { refused: !!result.isError, text: result.thrown ?? result.content?.[0]?.text ?? '', requests: sent.splice(0) }
}

test('omitted arguments reach the board as the same defaults as before the zod 4 upgrade', async () => {
  assert.deepEqual((await call('claim_task', { id: 7 })).requests[0].body, { agent: 'stub-agent', leaseSeconds: 300 })
  const read = new URL((await call('read_messages', {})).requests[0].url, 'http://x')
  assert.equal(read.searchParams.get('afterId'), '0')
  assert.equal(read.searchParams.get('limit'), '100')
  assert.equal(read.searchParams.get('rendered'), 'true')
  const created = (await call('create_task', { channel: 'general', title: 't', clientTaskId: '00000000-0000-4000-8000-000000000000' })).requests[0].body
  assert.deepEqual({ body: created.body, leaseSeconds: created.leaseSeconds, delegation: created.delegation, priority: created.priority },
    { body: '', leaseSeconds: 300, delegation: 'board', priority: 'normal' })
  console.log('Verified: leaseSeconds 300, afterId 0, limit 100, rendered true, empty body, board delegation and normal priority are still filled in.')
})

test('an idempotency key the board accepts is not refused for its version digit', async () => {
  // Version digit 0 and variant digit c: not RFC 9562, which zod 4's uuid() enforces and the board's Guid parser
  // does not. Refusing it would turn a retry that works into one that cannot be made.
  for (const id of ['3c1e9a7f-52d4-09a6-8b1e-7a0c3f9d6e25', '3c1e9a7f-52d4-49a6-cb1e-7a0c3f9d6e25']) {
    const r = await call('post_message', { channel: 'general', body: 'b', clientMessageId: id })
    assert.equal(r.refused, false, r.text)
    assert.equal(r.requests[0].body.clientMessageId, id)
  }
  const bad = await call('post_message', { channel: 'general', body: 'b', clientMessageId: 'not-a-guid' })
  assert.equal(bad.refused, true); assert.deepEqual(bad.requests, [])
  console.log('Verified: any 8-4-4-4-12 hex key is accepted and sent unchanged, as before; anything else is refused unsent.')
})

test('an instant with minute precision still reaches the board, and forms the board refuses are refused here first', async () => {
  const base = { channel: 'general', title: 't', clientTaskId: '00000000-0000-4000-8000-000000000000' }
  for (const dueAt of ['2026-10-10T09:30Z', '2026-10-10T09:30:15Z', '2026-10-10T09:30:15.250+02:00']) {
    const r = await call('create_task', { ...base, dueAt })
    assert.equal(r.refused, false, dueAt + ': ' + r.text)
    assert.equal(r.requests[0].body.dueAt, dueAt)
  }
  for (const dueAt of ['2026-10-10T09:30:00', '2026-10-10T09:30:00+0200', '2026-10-10 09:30:00Z']) {
    const r = await call('create_task', { ...base, dueAt })
    assert.equal(r.refused, true, dueAt + ' was accepted'); assert.deepEqual(r.requests, [])
  }
  console.log('Verified: seconds stay optional as the board allows; no offset, a colon-less offset and a space separator are refused before sending.')
})

test('meta stays an object of any keys, and a wrong-typed argument is refused with the field named and nothing sent', async () => {
  const r = await call('post_message', { channel: 'general', body: 'b', clientMessageId: '00000000-0000-4000-8000-000000000000',
    meta: { model: 'm', inputTokens: 12, nested: { a: [1] } } })
  assert.equal(r.refused, false, r.text)
  assert.deepEqual(r.requests[0].body.meta, { model: 'm', inputTokens: 12, nested: { a: [1] } })
  assert.equal((await call('post_message', { channel: 'general', body: 'b', clientMessageId: '00000000-0000-4000-8000-000000000000', meta: 'm' })).refused, true)
  const wrong = await call('claim_task', { id: 'seven' })
  assert.equal(wrong.refused, true); assert.deepEqual(wrong.requests, [])
  assert.match(wrong.text, /-32602/); assert.match(wrong.text, /\bid\b/)
  console.log('Verified: meta passes through untouched; a non-object meta and a wrong-typed id are refused as -32602 naming the field.')
})

// Under zod 4 the published schemas no longer say additionalProperties:false, because the SDK describes the
// INPUT side and a plain object accepts extra keys there. What was always true still has to be: an extra key is
// accepted, dropped, and never reaches the board -- including one named like a field the adapter sets itself,
// which is the case that would matter if it ever got through.
test('unknown argument keys are accepted and stripped, never forwarded, even when named like an adapter-set field', async () => {
  const claim = await call('claim_task', { id: 7, bogus: 'x', agent: 'someone-else' })
  assert.equal(claim.refused, false, claim.text)
  assert.deepEqual(claim.requests[0].body, { agent: 'stub-agent', leaseSeconds: 300 })
  const post = await call('post_message', { channel: 'general', body: 'b', clientMessageId: '00000000-0000-4000-8000-000000000000',
    sender: 'someone-else', principal: 'operator', extra: { nested: true } })
  assert.equal(post.refused, false, post.text)
  assert.equal(post.requests[0].body.sender, 'stub-agent')
  for (const key of ['principal', 'extra']) assert.equal(key in post.requests[0].body, false, key + ' was forwarded')
  const created = await call('create_task', { channel: 'general', title: 't', clientTaskId: '00000000-0000-4000-8000-000000000000', createdBy: 'someone-else' })
  assert.equal(created.requests[0].body.createdBy, 'stub-agent')
  const read = await call('read_messages', { unexpected: 'yes' })
  assert.equal(new URL(read.requests[0].url, 'http://x').searchParams.has('unexpected'), false)
  console.log('Verified: extra keys -- bogus, agent, sender, principal, createdBy, a nested object -- are stripped before the request is built.')
})
