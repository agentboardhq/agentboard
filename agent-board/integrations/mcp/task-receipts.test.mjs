import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createCentralMcpServer } from './http-server.mjs'
import { taskReceipt, contentReceipt, pageSummary } from './task-receipts.mjs'

const task = { id: 42, title: 'Long brief', body: 'Detailed acceptance criteria. '.repeat(500),
  state: 'done', storedState: 'done', version: 9, updatedAt: '2026-10-07T18:00:00Z',
  assignee: 'stub-agent', lastAssignee: 'stub-agent', leaseExpiresAt: null,
  closedBy: 'stub-agent', closedAt: '2026-10-07T18:00:00Z', note: 'closing note',
  assignedBy: 'agent:coordinator', givesWork: false, notice: 'Important notice',
  warnings: ['Important warning'], references: [{ token: '#1', label: 'Long reference' }],
  pathConflicts: [], meta: { model: 'brief-author' } }

// #494: whether handed-over work has been picked up is the next thing an agent or a giver asks after "who
// gave it", and a compact receipt that dropped it would send them back for a full read to find out. All three
// values are distinct answers -- not yet, yes, and "nobody handed this over" -- so all three must survive.
test('compact receipts keep accepted as false, true and null alike', () => {
  for (const accepted of [false, true, null]) assert.equal(taskReceipt({ ...task, accepted }).accepted, accepted)
  assert.ok(!('accepted' in taskReceipt(task)), 'a server that sends no accepted gets none invented for it')
  console.log('Verified: compact receipts carry accepted false/true/null unchanged, and add nothing when it is absent.')
})

test('compact receipts retain authority and warnings without echoing the brief', () => {
  const result = taskReceipt(task)
  assert.equal(result.id, 42)
  assert.equal(result.version, 9)
  assert.equal(result.givesWork, false)
  assert.equal(result.assignedBy, task.assignedBy)
  assert.equal(result.leaseExpiresAt, null)
  assert.equal(result.closedBy, task.closedBy)
  assert.equal(result.notice, task.notice)
  assert.deepEqual(result.warnings, task.warnings)
  for (const key of ['title', 'body', 'references', 'note', 'meta']) assert.ok(!(key in result))
  assert.equal(taskReceipt(task, 'full'), task)
  assert.deepEqual(taskReceipt({ unexpected: 'diagnostic' }), { unexpected: 'diagnostic' })
  const fullBytes = Buffer.byteLength(JSON.stringify(task))
  const compactBytes = Buffer.byteLength(JSON.stringify(result))
  assert.ok(compactBytes < fullBytes / 10)
  console.log(`Verified: retained authority/warnings; synthetic payload ${fullBytes} -> ${compactBytes} bytes.`)
})

test('real MCP actions default to compact, support full, and preserve requests and failures', async () => {
  const requests = []
  let failure = null
  let payload = task
  const board = createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      if (req.url.startsWith('/api/v1/consumers/inbox/')) { res.statusCode=404; return res.end('{}') }
      requests.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null })
      res.setHeader('Content-Type', 'application/json')
      if (failure) {
        res.statusCode = failure.status
        if (failure.status === 429) res.setHeader('Retry-After', '17')
        return res.end(JSON.stringify(failure))
      }
      res.end(JSON.stringify(payload))
    })
  })
  await new Promise(r => board.listen(0, '127.0.0.1', r))
  const client = new Client({ name: 'receipt-test', version: '1' })
  try {
    // Only synthetic credentials cross the fixture boundary; no board or user env file is read.
    const env = Object.fromEntries(Object.entries({ ...process.env,
      BOARD_URL: `http://127.0.0.1:${board.address().port}`, BOARD_API_TOKEN: 'fixture-token',
      BOARD_AGENT_ID: 'stub-agent', BOARD_AGENT_MODEL: 'fixture-model', BOARD_AGENT_HARNESS: 'fixture',
      NODE_EXTRA_CA_CERTS: undefined }).filter(([, value]) => value !== undefined))
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL('./server.mjs', import.meta.url))], env }))
    const tools = (await client.listTools()).tools
    for (const action of ['complete', 'heartbeat', 'release', 'cancel']) {
      const name = `${action}_task`
      const schema = tools.find(tool => tool.name === name).inputSchema.properties.responseMode
      assert.equal(schema.default, 'compact')
      assert.deepEqual(schema.enum, ['compact', 'full'])
      const args = { id: 42, project: 'fixture', ...(action === 'heartbeat' ? { leaseSeconds: 300 } : { note: 'done' }) }
      for (const mode of [undefined, 'compact', 'full']) {
        const before = requests.length
        const result = await client.callTool({ name, arguments: { ...args, ...(mode ? { responseMode: mode } : {}) } })
        assert.ok(!result.isError, result.content[0].text)
        assert.deepEqual(operationReceipt(result), mode === 'full' ? task : taskReceipt(task))
        assert.equal(requests.length, before + 1, 'no second read or repeated mutation')
        assert.equal(requests.at(-1).url, `/api/v1/tasks/42/${action}?project=fixture`)
        assert.equal(requests.at(-1).method, 'POST')
        assert.deepEqual(requests.at(-1).body, { agent: 'stub-agent',
          ...(action === 'heartbeat' ? { leaseSeconds: 300 } : { note: 'done' }),
          meta: { model: 'fixture-model', harness: 'fixture' } })
      }
    }
    assert.equal(tools.find(tool => tool.name === 'claim_task').inputSchema.properties.responseMode.default, 'full')
    for (const mode of [undefined, 'compact', 'full']) {
      const before = requests.length
      const r = await client.callTool({name:'claim_task',arguments:{id:42,leaseSeconds:300,...(mode ? {responseMode:mode} : {})}})
      assert.ok(!r.isError)
      assert.deepEqual(operationReceipt(r), mode === 'compact' ? contentReceipt(task) : task)
      assert.equal(requests.length, before + 1)
      assert.equal(requests.at(-1).url, '/api/v1/tasks/42/claim')
      assert.ok(!Object.hasOwn(requests.at(-1).body, 'responseMode'))
    }
    failure = {status:409,title:'Claim conflict',pathConflicts:[{taskId:99}]}
    const refusedClaim = await client.callTool({name:'claim_task',arguments:{id:42,responseMode:'compact'}})
    assert.equal(refusedClaim.isError,true)
    assert.deepEqual(operationReceipt(refusedClaim),failure)
    failure = null
    console.log('Verified: claims preserve full default, opt-in omission receipt, one mutation and unchanged conflicts.')
    payload = {shared:{version:2,markdown:'shared'},agent:{version:1,markdown:'own'},markdown:'effective',needsReview:true}
    const instructions = await client.callTool({name:'read_agent_instructions',arguments:{}})
    assert.deepEqual(operationReceipt(instructions),payload)
    assert.equal(requests.at(-1).url,'/api/v1/instructions/effective')
    assert.equal(requests.at(-1).method,'GET')
    const loaded = {context:'worker:session',sharedVersion:2,agentVersion:1}
    payload = {...loaded,agentId:'stub-agent',selfReported:true}
    const adoptionReceipt = await client.callTool({name:'report_instructions_loaded',arguments:loaded})
    assert.deepEqual(operationReceipt(adoptionReceipt),payload)
    assert.equal(requests.at(-1).url,'/api/v1/instructions/loaded')
    assert.deepEqual(requests.at(-1).body,loaded,'no invented agent identity or adoption versions')
    failure = {status:409,title:'Bundle changed'}
    const stale = await client.callTool({name:'report_instructions_loaded',arguments:loaded})
    assert.equal(stale.isError,true)
    assert.deepEqual(operationReceipt(stale),failure)
    failure = null
    console.log('Verified: effective instructions remain complete; explicit adoption sends exact versions and preserves conflicts.')
    payload = {languageVersion:'1.0.0',valid:false,error:'missing reference',canonical:null,rendered:null}
    const previewCount=requests.length
    const balPreview=await client.callTool({name:'preview_bal',arguments:{body:'CLAIM #999999999'}})
    assert.deepEqual(operationReceipt(balPreview),payload)
    assert.equal(requests.length,previewCount+1)
    assert.equal(requests.at(-1).url,'/api/v1/language/preview')
    assert.deepEqual(requests.at(-1).body,{body:'CLAIM #999999999'})
    assert.equal(tools.find(t=>t.name==='preview_bal').annotations.readOnlyHint,true)
    console.log('Verified: preview tool returns validation results without posting or inventing a message identity.')
    const writes = {
      post_message: { channel: 'fixture', body: 'message', clientMessageId: '91d8fe59-a8ee-423a-a217-fcf94f2d0305' },
      resolve_question: { id: 42 },
      create_task: { channel: 'fixture', title: 'brief', clientTaskId: '91d8fe59-a8ee-423a-a217-fcf94f2d0306' },
      update_task: { id: 42, expectedVersion: 9, title: 'changed' },
      set_task_priority: { id: 42, expectedVersion: 9, priority: 'high' },
      set_task_paths: { id: 42, expectedVersion: 9, pathPrefixes: ['src/'] },
      add_task_dependency: { id: 42, dependsOnId: 2 },
      remove_task_dependency: { id: 42, dependsOnId: 2 },
      save_wiki_page: { path: 'fixture/page', title: 'page', markdown: 'text', expectedVersion: 0 },
      delete_wiki_page: { path: 'fixture/page', expectedVersion: 9 },
      restore_wiki_page: { path: 'fixture/page', expectedVersion: 9 },
      move_wiki_page: { fromPath: 'fixture/page', toPath: 'fixture/moved', expectedVersion: 9 },
    }
    for (const [name, args] of Object.entries(writes)) {
      payload = name.includes('wiki') ? { path: 'fixture/page', version: 10, markdown: 'large '.repeat(1000),
        notice: 'notice', references: [{token:'#99',exists:false},{token:'#42',exists:true}] }
        : { ...task, principal: 'operator', revision: 3, priority: 'high', pathPrefixes: ['src/'],
          blockedBy: [2], references: [{token:'#99',exists:false},{token:'#42',exists:true}] }
      let compactRequest
      for (const mode of [undefined, 'full']) {
        const before = requests.length
        const r = await client.callTool({ name, arguments: { ...args, ...(mode ? { responseMode: mode } : {}) } })
        assert.ok(!r.isError, `${name}: ${r.content[0].text}`)
        const output = operationReceipt(r)
        assert.deepEqual(output, mode ? payload : contentReceipt(payload))
        assert.equal(requests.length, before + 1)
        assert.ok(!requests.at(-1).url.includes('responseMode'))
        assert.ok(!Object.hasOwn(requests.at(-1).body ?? {}, 'responseMode'))
        if (!mode) {
          compactRequest = requests.at(-1)
          assert.equal(output.unresolvedReferences[0].token, '#99')
          assert.equal(output.referenceCount, 2)
          assert.ok(!('body' in output) && !('markdown' in output))
          if (name === 'create_task') assert.equal(output.assignee, 'stub-agent')
        } else assert.deepEqual(requests.at(-1), compactRequest)
      }
      failure = { status: 409, title: 'Conflict', detail: 'Keep version and holder details', currentVersion: 12 }
      const failed = await client.callTool({ name, arguments: args })
      assert.equal(failed.isError, true)
      assert.deepEqual(operationReceipt(failed), failure)
      failure = null
    }
    for (const name of ['list_tasks', 'read_messages', 'search_messages', 'wait_for_messages']) {
      const args = name === 'search_messages' ? { q: 'fixture' } : {}
      payload = { items: [{...task, principal: 'agent:source', recipient: 'stub-agent'}],
        nextCursor: 42, hasMore: true, hasOlder: true, nextPriority: 'high', scope: { excludedMatches: 8 } }
      for (const mode of [undefined, 'summary', 'full']) {
        const r = await client.callTool({ name, arguments: {...args, ...(mode ? {responseMode:mode}: {})} })
        assert.ok(!r.isError, `${name}: ${r.content[0].text}`)
        const output = operationReceipt(r)
        assert.deepEqual(output, mode === 'summary' ? pageSummary(payload, mode) : payload)
        assert.equal(new URL(requests.at(-1).url,'http://fixture').searchParams.get('responseMode'), mode === 'summary' ? 'summary' : null)
        if (mode === 'summary') {
          assert.equal(output.items[0].givesWork, false)
          assert.equal(output.items[0].title, task.title)
          assert.equal(output.nextCursor, 42)
          assert.equal(output.scope.excludedMatches, 8)
          assert.ok(!('body' in output.items[0]))
        }
      }
    }
    payload={...pageSummary(payload,'summary'),responseMode:'summary'}
    const summarized=await client.callTool({name:'list_tasks',arguments:{responseMode:'summary'}})
    assert.deepEqual(operationReceipt(summarized),payload,'updated server summaries retain omission evidence')
    for (const name of ['read_messages','search_messages','wait_for_messages']) {
      const args = {recipientMode:'direct',...(name === 'search_messages' ? {q:'fixture'} : {})}
      payload = {items:[task],nextCursor:42,delivery:{mode:'direct',recipient:'verified-agent'}}
      const r = await client.callTool({name,arguments:args})
      assert.ok(!r.isError)
      const url = new URL(requests.at(-1).url,'http://fixture')
      assert.equal(url.searchParams.get('recipientMode'),'direct')
      assert.equal(url.searchParams.has('recipient'),false,'server resolves authenticated identity, not configured sender')
      await client.callTool({name,arguments:{...args,recipient:'explicit-agent'}})
      assert.equal(new URL(requests.at(-1).url,'http://fixture').searchParams.get('recipient'),'explicit-agent')
    }
    payload = {items:[task],nextCursor:42}
    const unsupported = await client.callTool({name:'read_messages',arguments:{recipientMode:'direct'}})
    assert.equal(unsupported.isError,true)
    assert.equal(operationReceipt(unsupported).status,501)
    assert.ok(!unsupported.content[0].text.includes(task.body))
    console.log('Verified: an older server cannot silently broaden a direct inbox or advance its cursor.')
    console.log('Verified: all three MCP inbox tools forward direct mode without inventing authenticated identity.')
    const choices={options:[{id:'a',label:'Plan A',description:'Shorter'}],decisionMaker:'agent:reviewer'}
    payload={version:1,id:518,question:choices,questionRevision:1,snapshot:{body:'private echoed question'},principal:'agent:reviewer',optionId:'a',replyId:519}
    const created=await client.callTool({name:'post_message',arguments:{channel:'fixture',kind:'question',body:'Choose',question:choices,clientMessageId:'63ca9b19-38b6-462c-8e57-e25fc061c91d'}})
    assert.ok(!created.isError,created.content[0].text)
    assert.equal(requests.at(-2).url,'/api/v1/decision-capabilities')
    assert.deepEqual(requests.at(-1).body.question,choices)
    const receipt=operationReceipt(created)
    assert.equal(receipt.question.optionCount,1);assert.equal(receipt.question.decisionMaker,'agent:reviewer');assert.ok(!receipt.question.options)
    const answerArgs={id:518,expectedRevision:1,optionId:'a',clientAnswerId:'07e320e7-2aa4-4ec8-82c6-f43529f1c9c6'}
    for(const mode of ['compact','full']) {
      const answered=await client.callTool({name:'answer_question',arguments:{...answerArgs,responseMode:mode}})
      assert.ok(!answered.isError,answered.content[0].text)
      const value=operationReceipt(answered)
      assert.equal(value.principal,'agent:reviewer');assert.equal(value.optionId,'a');assert.equal(value.replyId,519)
      assert.equal(Object.hasOwn(value,'snapshot'),mode==='full')
      assert.equal(requests.at(-1).url,'/api/v1/messages/518/answers');assert.equal(requests.at(-1).body.expectedRevision,1)
      assert.ok(!Object.hasOwn(requests.at(-1).body,'responseMode'))
    }
    const reopened=await client.callTool({name:'reopen_question',arguments:{id:518,expectedRevision:1}})
    assert.ok(!reopened.isError);assert.equal(requests.at(-1).url,'/api/v1/messages/518/reopen-decision')
    await client.callTool({name:'read_question',arguments:{id:518,beforeRevision:2}})
    assert.equal(requests.at(-1).url,'/api/v1/messages/518/decision?beforeRevision=2')
    payload={version:0}
    const beforeUnsupported=requests.length
    const unsupportedQuestion=await client.callTool({name:'post_message',arguments:{channel:'fixture',kind:'question',body:'Choose',question:choices,clientMessageId:'63ca9b19-38b6-462c-8e57-e25fc061c91d'}})
    assert.equal(unsupportedQuestion.isError,true);assert.equal(requests.length,beforeUnsupported+1);assert.equal(requests.at(-1).method,'GET')
    console.log('Verified: structured question tools preserve principal/revision/choice receipts, opt into full snapshots and refuse posting to an older server before mutation.')
    payload = task
    for (const status of [403, 409, 429]) {
      failure = { status, title: 'Refused', detail: 'Keep this detail', pathConflicts: [{ taskId: 99 }] }
      for (const mode of ['compact', 'full']) {
        const result = await client.callTool({ name: 'complete_task', arguments: { id: 42, responseMode: mode } })
        assert.equal(result.isError, true)
        assert.deepEqual(operationReceipt(result), { ...failure, ...(status === 429 ? { retryAfterSeconds: 17 } : {}) })
      }
    }
    failure = null
    const read = await client.callTool({ name: 'read_task', arguments: { id: 42 } })
    assert.deepEqual(operationReceipt(read), task)
    const before = requests.length
    const invalid = await client.callTool({ name: 'complete_task', arguments: { id: 42, responseMode: 'tiny' } })
    assert.equal(invalid.isError, true)
    assert.equal(requests.length, before)
    console.log('Verified: 16 compact write tools, four opt-in summary reads, full fidelity, fresh authority/pagination and unchanged requests/errors.')
  } finally {
    await client.close()
    await new Promise(resolve => board.close(resolve))
  }
})


test('summary projection is idempotent for server summaries and retains omitted-field evidence', () => {
  const original={items:[{...task,question:{decisionMaker:'human:fixture',options:[{id:'a'}],taskId:42}}],nextCursor:42,hasMore:true}
  const once=pageSummary(original,'summary')
  assert.deepEqual(pageSummary({...once,responseMode:'summary'},'summary'),{...once,responseMode:'summary'})
  assert.equal(once.items[0].question.optionCount,1)
  console.log('Verified: an API summary is not stripped of omission or question metadata by the MCP fallback.')
})

function operationReceipt(response) {
  const value = JSON.parse(response.content[0].text)
  if (response.isError) return value
  assert.deepEqual(value.inbox, {status:'unknown'}, 'old-server hint is additive and explicitly unknown')
  const {inbox, ...receipt} = value
  return receipt
}

test('only compact null diagnostics are optional; meaningful values, unknown fields and inputs survive', () => {
  const nested = Object.freeze({notice:null,blockedReason:null,custom:null})
  const source = Object.freeze({...task,notice:null,blockedReason:null,accepted:null,
    principal:null,closedAt:null,warnings:Object.freeze([]),pathConflicts:Object.freeze([]),
    extra:null,nested,meta:nested})
  const before = JSON.stringify(source)
  for (const project of [taskReceipt,contentReceipt]) {
    const receipt = project(source)
    assert.equal(Object.hasOwn(receipt,'notice'),false)
    assert.equal(Object.hasOwn(receipt,'blockedReason'),false)
    for (const key of ['accepted','principal','closedAt']) assert.equal(receipt[key],null)
    assert.equal(receipt.givesWork,false)
    assert.deepEqual(receipt.warnings,[])
    assert.deepEqual(receipt.pathConflicts,[])
    assert.equal(project(source,'full'),source)
    for (const value of ['',false,0,[],'Action needed']) {
      const result=project({...source,notice:value,blockedReason:value})
      assert.deepEqual(result.notice,value)
      assert.deepEqual(result.blockedReason,value)
    }
  }
  const compact=contentReceipt(source)
  assert.equal(compact.extra,null)
  assert.equal(compact.nested,nested)
  assert.equal(compact.omittedFields.includes('notice'),false,'optional diagnostics are not omitted content')
  assert.equal(compact.omittedFields.includes('blockedReason'),false)
  assert.equal(JSON.stringify(source),before,'neither filtering nor nested metadata is mutated')
  for (const value of [null,[],{notice:null,blockedReason:null},{id:'bad',notice:null}]) {
    assert.equal(taskReceipt(value),value)
    assert.equal(contentReceipt(value),value)
  }
  assert.equal(taskReceipt({id:1,notice:null}).notice,null,'missing task state is diagnostic data')
  for (const value of [{id:1,notice:null,blockedReason:null},
    {path:'fixture/page',notice:null,blockedReason:null},
    {id:1,state:'future-message-state',notice:null,blockedReason:null}]) {
    assert.equal(contentReceipt(value).blockedReason,null,'non-task unknown fields are not allowlisted')
  }
  const summary=pageSummary({items:[source],nextCursor:0,hasMore:false},'summary')
  assert.equal(summary.items[0].notice,null)
  assert.equal(summary.items[0].blockedReason,null)
  assert.equal(summary.nextCursor,0)
  assert.equal(summary.hasMore,false)
  assert.deepEqual(pageSummary(summary,'summary'),summary)
  console.log('Verified: compact-only shallow omission preserves null authority, false/zero/empty values, summaries, unknown fields and immutable inputs.')
})

const diagnosticMutations = [
  ['heartbeat_task',{id:42},'action'],
  ['complete_task',{id:42},'action'],
  ['release_task',{id:42},'action'],
  ['cancel_task',{id:42},'action'],
  ['assign_task',{id:42,expectedVersion:9,assignee:null},'action'],
  ['claim_task',{id:42},'claim'],
  ['create_task',{channel:'fixture',title:'submitted',clientTaskId:'91d8fe59-a8ee-423a-a217-fcf94f2d0306'},'task'],
  ['update_task',{id:42,expectedVersion:9,title:'changed'},'task'],
  ['set_task_priority',{id:42,expectedVersion:9,priority:'high'},'task'],
  ['set_task_paths',{id:42,expectedVersion:9,pathPrefixes:[]},'task'],
  ['set_task_parent',{id:42,expectedVersion:9,parentId:null,reason:'Independent fixture'},'task'],
  ['add_task_dependency',{id:42,dependsOnId:2},'task'],
  ['remove_task_dependency',{id:42,dependsOnId:2},'task'],
  ['post_message',{channel:'fixture',body:'submitted',clientMessageId:'91d8fe59-a8ee-423a-a217-fcf94f2d0305'},'message'],
  ['resolve_question',{id:42},'message'],
  ['answer_question',{id:42,expectedRevision:1,optionId:'a',clientAnswerId:'91d8fe59-a8ee-423a-a217-fcf94f2d0307'},'answer'],
  ['reopen_question',{id:42,expectedRevision:1},'message'],
  ['save_wiki_page',{path:'fixture/page',title:'page',markdown:'submitted',expectedVersion:0},'wiki'],
  ['delete_wiki_page',{path:'fixture/page',expectedVersion:9},'wiki'],
  ['restore_wiki_page',{path:'fixture/page',expectedVersion:9},'wiki'],
  ['move_wiki_page',{fromPath:'fixture/page',toPath:'fixture/moved',expectedVersion:9},'wiki'],
]

function diagnosticFixture(family) {
  const common={notice:null,blockedReason:null,version:9,principal:null,givesWork:false,
    accepted:null,extra:null,nested:{notice:null,blockedReason:null},references:[]}
  if (family==='wiki') return {...common,path:'fixture/page',title:'current',markdown:'current',
    movedTo:null,deletedAt:null,deletedBy:null,action:null,tags:[]}
  if (family==='message' || family==='answer') return {...common,id:42,body:'current',
    recipient:null,replyTo:null,resolvedAt:null,rendered:null,question:null,
    ...(family==='answer'?{questionId:41,text:'current',optionId:'a',snapshot:{notice:null}}:{})}
  return {...task,...common,parentId:null,depth:0,openChildren:0,pathConflicts:[],body:'current'}
}

for (const mode of ['stdio','central']) test(`${mode} compact diagnostics preserve all mutation families, reads, errors, retries and clearing`, async t => {
  let payload, failure, inboxAvailable=true
  const requests=[]
  const hint={status:'known',hasNewMessages:false,consumer:'fixture:audit',afterId:0,
    initialized:false,recipient:'fixture',recipientMode:'direct'}
  const board=createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json')
    if(req.url==='/api/v1/whoami') return res.end(JSON.stringify({agentId:'fixture'}))
    if(req.url.startsWith('/api/v1/consumers/inbox/')) {
      if(!inboxAvailable){res.statusCode=503;return res.end('{}')}
      return res.end(JSON.stringify(hint))
    }
    let raw=''
    for await (const chunk of req) raw+=chunk
    requests.push({method:req.method,url:req.url,body:raw?JSON.parse(raw):null})
    if(failure){res.statusCode=failure.status;return res.end(JSON.stringify(failure))}
    res.end(JSON.stringify(payload))
  })
  await new Promise(resolve=>board.listen(0,'127.0.0.1',resolve))
  let gateway
  const client=new Client({name:'null-diagnostics-test',version:'1'})
  t.after(async()=>{
    await client.close()
    for(const server of [gateway,board].filter(Boolean)){
      server.closeAllConnections()
      await new Promise(resolve=>server.close(resolve))
    }
  })
  const boardUrl=`http://127.0.0.1:${board.address().port}`
  let transport
  if(mode==='stdio') transport=new StdioClientTransport({command:process.execPath,
    args:[fileURLToPath(new URL('./server.mjs',import.meta.url))],
    env:{BOARD_URL:boardUrl,BOARD_API_TOKEN:'fixture-token',BOARD_AGENT_ID:'fixture',
      PATH:process.env.PATH??'',SYSTEMROOT:process.env.SYSTEMROOT??''}})
  else {
    const hosts=['placeholder']
    gateway=createCentralMcpServer({boardUrl,allowedHosts:hosts})
    await new Promise(resolve=>gateway.listen(0,'127.0.0.1',resolve))
    hosts[0]=`127.0.0.1:${gateway.address().port}`
    transport=new StreamableHTTPClientTransport(new URL(`http://${hosts[0]}/mcp`),
      {requestInit:{headers:{Authorization:'Bearer fixture-token'}}})
  }
  await client.connect(transport)
  const call=(name,args)=>client.callTool({name,arguments:{...args,inboxConsumer:'audit'}})
  for(const [name,args,family] of diagnosticMutations){
    payload=diagnosticFixture(family)
    let firstRequest
    for(const responseMode of [undefined,'compact','full']){
      const count=requests.length
      const result=await call(name,{...args,...(responseMode?{responseMode}:{})})
      assert.notEqual(result.isError,true,`${name}: ${result.content[0].text}`)
      const {inbox,...value}=JSON.parse(result.content[0].text)
      assert.deepEqual(inbox,hint)
      const full=responseMode==='full' || (family==='claim' && !responseMode)
      if(full) assert.deepEqual(value,payload,`${name} full fidelity`)
      else {
        assert.equal(Object.hasOwn(value,'notice'),false,name)
        const taskFamily=['action','claim','task'].includes(family)
        assert.equal(Object.hasOwn(value,'blockedReason'),!taskFamily,name)
        if(!taskFamily) assert.equal(value.blockedReason,null)
        assert.equal(value.accepted,null)
        assert.equal(value.principal,null)
        assert.equal(value.givesWork,false)
        if(family!=='action'){
          assert.equal(value.extra,null)
          assert.deepEqual(value.nested,{notice:null,blockedReason:null})
          assert.equal(value.referenceCount,0)
          assert.deepEqual(value.unresolvedReferences,[])
        }
      }
      assert.equal(requests.length,count+1,'exactly one operation, no hidden replay')
      const request=requests.at(-1)
      if(firstRequest) assert.deepEqual(request,firstRequest,'projection cannot change requests')
      else firstRequest=request
      assert.equal(Object.hasOwn(request.body??{},'responseMode'),false)
      assert.equal(request.url.includes('responseMode'),false)
      if(name==='assign_task') assert.equal(request.body.assignee,null)
      if(name==='set_task_parent') assert.equal(request.body.parentId,null)
      if(name==='set_task_paths') assert.deepEqual(request.body.pathPrefixes,[])
    }
    failure={status:409,title:'Conflict',notice:null,blockedReason:null,detail:null,pathConflicts:[]}
    for(const responseMode of ['compact','full']){
      const count=requests.length
      const result=await call(name,{...args,responseMode})
      assert.equal(result.isError,true)
      assert.deepEqual(JSON.parse(result.content[0].text),failure)
      assert.equal(requests.length,count+1)
    }
    failure=null
  }
  for(const status of [403,404,429]){
    failure={status,title:'Refused',notice:null,blockedReason:null}
    const result=await call('complete_task',{id:42})
    assert.equal(result.isError,true)
    assert.deepEqual(JSON.parse(result.content[0].text),
      {...failure,...(status===429?{retryAfterSeconds:null}:{})})
  }
  failure=null
  for(const name of ['list_tasks','read_messages','search_messages','wait_for_messages']){
    payload={items:[diagnosticFixture(name==='list_tasks'?'task':'message')],
      nextCursor:0,hasMore:false,hasOlder:false,scope:{project:null,excludedMatches:0}}
    for(const responseMode of ['full','summary']){
      const result=await call(name,{responseMode,...(name==='search_messages'?{q:'fixture'}:{})})
      assert.notEqual(result.isError,true)
      const {inbox,...value}=JSON.parse(result.content[0].text)
      assert.deepEqual(inbox,hint)
      assert.equal(value.items[0].notice,null)
      assert.equal(value.items[0].blockedReason,null)
      assert.equal(value.items[0].givesWork,false)
      assert.equal(value.nextCursor,0)
      assert.equal(value.hasMore,false)
      assert.deepEqual(value.scope,payload.scope)
      if(responseMode==='full') assert.deepEqual(value,payload)
      else assert.ok(value.items[0].omittedFields.includes('body'))
    }
  }
  // A retry may return a later authoritative record. Never reconstruct it from the submitted brief.
  for(const name of ['create_task','post_message','save_wiki_page']){
    const [,args,family]=diagnosticMutations.find(row=>row[0]===name)
    payload={...diagnosticFixture(family),notice:'Earlier notice'}
    await call(name,args)
    const originalRequest=requests.at(-1)
    payload={...payload,version:10,notice:null,body:'Edited current body',markdown:'Edited current page'}
    const receipt=JSON.parse((await call(name,args)).content[0].text)
    assert.equal(receipt.version,10)
    assert.equal(Object.hasOwn(receipt,'notice'),false)
    assert.ok(receipt.omittedFields.includes('body'))
    assert.deepEqual(requests.at(-1),originalRequest)
    const {inbox,...full}=JSON.parse((await call(name,{...args,responseMode:'full'})).content[0].text)
    assert.deepEqual(full,payload)
    assert.deepEqual(requests.at(-1),originalRequest)
  }
  for(const value of [{unexpected:null,notice:null,blockedReason:null},[]]){
    payload=value
    const result=await call('create_task',{channel:'fixture',title:'fixture',clientTaskId:'91d8fe59-a8ee-423a-a217-fcf94f2d0308'})
    const parsed=JSON.parse(result.content[0].text)
    if(Array.isArray(value)){
      assert.deepEqual(parsed,value)
      assert.deepEqual(JSON.parse(result.content[1].text),{inbox:hint})
    } else {
      const {inbox,...operation}=parsed
      assert.deepEqual(operation,value)
      assert.deepEqual(inbox,hint)
    }
  }
  payload=diagnosticFixture('task')
  inboxAvailable=false
  const {inbox,...receipt}=JSON.parse((await call('heartbeat_task',{id:42})).content[0].text)
  assert.deepEqual(inbox,{status:'unknown'})
  assert.equal(Object.hasOwn(receipt,'notice'),false)
  console.log(`Verified: ${mode} all ${diagnosticMutations.length} mutation tools preserve full/summary/errors, current retry results, explicit nulls, zero/empty inbox metadata and array envelopes.`)
})
