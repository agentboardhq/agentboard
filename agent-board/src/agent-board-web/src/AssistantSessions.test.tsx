import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { AssistantSessions, readAssistantStream } from './AssistantSessions'

const validStreamSession = () => ({agentId:'codex-worker-1',online:true,connected:true,workspace:'workspace',model:'fixture',historyLimit:50,
  turns:[{id:'turn',principal:'fixture',prompt:'Question',createdAt:'2030-01-01T00:00:00Z',
    state:{status:'running',items:[{id:'reply',kind:'text',text:'Grüß dich 🌿'}]}}]})
const streamLine = (session:unknown) => JSON.stringify({type:'snapshot',session})+'\n'

describe('direct assistant streaming', () => {
  it('preserves split Unicode and JSON frames without duplicating text', async () => {
    const session = validStreamSession()
    const bytes = new TextEncoder().encode(JSON.stringify({type:'snapshot',session})+'\n'+JSON.stringify({type:'heartbeat'})+'\n')
    const response = new Response(new ReadableStream({start(controller){for(const byte of bytes)controller.enqueue(new Uint8Array([byte]));controller.close()}}))
    const updates: unknown[]=[]
    await readAssistantStream(response,s=>updates.push(s),new AbortController().signal,'codex-worker-1')
    expect(updates).toEqual([session])
    console.log('Verified: split UTF-8/JSON streaming produces one exact snapshot, with no duplicate text.')
  })
  it('does not turn an interrupted stream into a successful assistant result', async () => {
    const updates: unknown[]=[]
    await expect(readAssistantStream(new Response('{"type":"snapshot"'),s=>updates.push(s),new AbortController().signal,'codex-worker-1')).rejects.toThrow('during an update')
    expect(updates).toEqual([])
    console.log('Verified: truncated streams reject; EOF never implies completed model work.')
  })
  it('does not deliver events to an abandoned worker selection', async () => {
    const abort = new AbortController();abort.abort()
    const updates:unknown[]=[]
    await readAssistantStream(new Response('{"type":"snapshot","session":{"agentId":"old"}}\n'),s=>updates.push(s),abort.signal,'codex-worker-1')
    expect(updates).toEqual([])
    console.log('Verified: aborted selections cannot overwrite the new assistant view.')
  })
  it.each([
    ['null session',():unknown=>null], ['missing session',():unknown=>undefined], ['array session',():unknown=>[]],
    ['wrong worker',()=>({...validStreamSession(),agentId:'codex-worker-2'})],
    ...Object.entries({agentId:null,online:'true',connected:1,workspace:{},model:[],historyLimit:0,turns:null,autoStartTasks:'true'})
      .map(([field,value])=>[field,()=>({...validStreamSession(),[field]:value})] as const),
    ...Object.entries({id:'',principal:null,prompt:{},createdAt:'invalid date',taskId:-1,state:null})
      .map(([field,value])=>['turn '+field,()=>({...validStreamSession(),turns:[{...validStreamSession().turns[0],[field]:value}]})] as const),
    ...Object.entries({status:'unknown',items:{},error:[]})
      .map(([field,value])=>['state '+field,()=>({...validStreamSession(),turns:[{...validStreamSession().turns[0],state:{...validStreamSession().turns[0].state,[field]:value}}]})] as const),
    ...Object.entries({id:null,kind:'unknown',text:{},promptId:42})
      .map(([field,value])=>['item '+field,()=>({...validStreamSession(),turns:[{...validStreamSession().turns[0],state:{status:'running',items:[{id:'item',kind:'text',text:'', [field]:value}]}}]})] as const),
    ['null turn',()=>({...validStreamSession(),turns:[null]})],
    ['null item',()=>({...validStreamSession(),turns:[{...validStreamSession().turns[0],state:{status:'running',items:[null]}}]})],
    ['duplicate turns',()=>({...validStreamSession(),turns:[validStreamSession().turns[0],validStreamSession().turns[0]]})],
    ['duplicate items',()=>({...validStreamSession(),turns:[{...validStreamSession().turns[0],state:{status:'running',items:[{id:'same',kind:'text',text:''},{id:'same',kind:'question',text:''}]}}]})],
  ] as const)('rejects %s atomically before delivering any part of a malformed snapshot', async (_name,invalid)=>{
    const valid=validStreamSession(), updates:unknown[]=[]
    await expect(readAssistantStream(new Response(streamLine(valid)+streamLine(invalid())+streamLine(valid)),s=>updates.push(s),new AbortController().signal,'codex-worker-1')).rejects.toThrow('Invalid conversation snapshot')
    expect(updates).toEqual([valid])
    console.log('Verified: malformed '+_name+' cannot replace the last valid snapshot or deliver later buffered data.')
  })
  it('accepts all server states, item kinds, optional nulls and extra metadata while ignoring unknown event types', async()=>{
    const session={...validStreamSession(),autoStartTasks:false,visibility:'board-participants',turns:
      ['queued','running','waiting','completed','interrupted','failed'].map((status,index)=>({...validStreamSession().turns[0],id:'turn-'+index,
        taskId:index===0?null:123,createdAt:'2026-11-19T20:45:16.022155+00:00',state:{status,error:index===0?null:'',items:
          ['text','activity','approval','question'].map(kind=>({id:kind,kind,text:'',promptId:kind==='text'?null:'prompt'}))}}))}
    const updates:unknown[]=[]
    await readAssistantStream(new Response('{"type":"future","session":null}\n'+streamLine(session)),s=>updates.push(s),new AbortController().signal,'codex-worker-1')
    expect(updates).toEqual([session])
    console.log('Verified: actual server optional nulls, queued/terminal states, kinds, timestamps and additive metadata remain compatible.')
  })
  it.each(['null\n','[]\n','{"type":"snapshot"}\n',streamLine(validStreamSession()).replace('"historyLimit":50','"historyLimit":1e999'),streamLine({...validStreamSession(),historyLimit:1.5})])('rejects malformed envelopes or nonfinite/fractional numeric values (%s)', async body=>{
    const receive=vi.fn()
    await expect(readAssistantStream(new Response(body),receive,new AbortController().signal,'codex-worker-1')).rejects.toThrow('Invalid conversation')
    expect(receive).not.toHaveBeenCalled()
    console.log('Verified: invalid envelope/numeric values never reach rendering.')
  })
  it('cancels a blocked reader immediately and releases its lock without waiting for data', async()=>{
    const abort=new AbortController(), cancel=vi.fn(), receive=vi.fn()
    const body=new ReadableStream<Uint8Array>({cancel})
    const reading=readAssistantStream(new Response(body),receive,abort.signal,'codex-worker-1')
    abort.abort()
    await reading
    expect(cancel).toHaveBeenCalledTimes(1);expect(body.locked).toBe(false);expect(receive).not.toHaveBeenCalled()
    console.log('Verified: abort cancels a blocked reader and releases the stream without another chunk.')
  })
  it('ignores already queued data after cancellation and cancels on validation failure', async()=>{
    const abort=new AbortController(), cancel=vi.fn(), receive=vi.fn()
    const body=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new TextEncoder().encode(streamLine(validStreamSession())))},cancel})
    const reading=readAssistantStream(new Response(body),receive,abort.signal,'codex-worker-1');abort.abort();await reading
    expect(receive).not.toHaveBeenCalled();expect(cancel).toHaveBeenCalledTimes(1)
    const invalidCancel=vi.fn()
    await expect(readAssistantStream(new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(streamLine(null)))},cancel:invalidCancel})),receive,new AbortController().signal,'codex-worker-1')).rejects.toThrow('Invalid conversation snapshot')
    expect(invalidCancel).toHaveBeenCalledTimes(1)
    console.log('Verified: queued late data is suppressed and invalid streams release their source.')
  })
})


const originalExecCommand = Object.getOwnPropertyDescriptor(document,'execCommand')
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals()
  if(originalExecCommand)Object.defineProperty(document,'execCommand',originalExecCommand)
  else Reflect.deleteProperty(document,'execCommand')
})

it.each(['button', 'enter'])('sends and safely retries with %s when randomUUID is unavailable on HTTP', async method => {
  const getRandomValues = crypto.getRandomValues.bind(crypto)
  vi.stubGlobal('crypto', {getRandomValues})
  const worker = {agentId:'codex-worker-1',workspace:'workspace',model:'fixture',online:true,connected:true,canSend:true}
  const posts: {requestId:string;text:string}[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith('/stream')) return new Response(new ReadableStream({start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',session:{...worker,turns:[],historyLimit:50}})+'\n'))
      options?.signal?.addEventListener('abort',()=>controller.close(),{once:true})
    }}))
    if (options?.method === 'POST') {
      posts.push(JSON.parse(options.body as string))
      if (posts.length === 1) throw new Error('Connection lost')
      return Response.json({})
    }
    return Response.json({items:[worker]})
  }))
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  const input = screen.getByRole('textbox',{name:'Message to assistant'})
  fireEvent.change(input,{target:{value:'Check the workspace'}})
  const button = screen.getByRole('button',{name:'Send message'})
  await waitFor(()=>expect((button as HTMLButtonElement).disabled).toBe(false))
  const send = () => method === 'enter' ? fireEvent.keyDown(input,{key:'Enter'}) : fireEvent.click(button)
  send()
  await screen.findByRole('alert')
  expect((input as HTMLTextAreaElement).value).toBe('Check the workspace')
  send()
  await waitFor(()=>expect(posts).toHaveLength(2))
  expect(posts[0].requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(posts[1]).toEqual(posts[0])
  await waitFor(()=>expect((input as HTMLTextAreaElement).value).toBe(''))
  console.log('Verified: HTTP-compatible '+method+' submission preserves the draft and request identity across retries.')
})

type PendingPost = { agent: string; authorization: string | null; body: {requestId:string;text?:string;action?:string;execpolicyAmendment?:unknown}; succeed: () => void; fail: () => void }
function chatFixture(runningAgent?: string, canSend = true) {
  const workers = ['codex-worker-1','codex-worker-2'].map(agentId=>({agentId,workspace:agentId,model:'fixture',online:true,connected:true,canSend}))
  const posts: PendingPost[] = []
  vi.stubGlobal('fetch',vi.fn((input: string, options?: RequestInit) => {
    const url = new URL(input,'http://fixture')
    if (url.pathname.endsWith('/stream')) {
      const worker = workers.find(w=>url.pathname.includes(w.agentId))!
      const turns = runningAgent === worker.agentId
        ? [{id:'turn-1',principal:'fixture',prompt:'Existing work',createdAt:'2030-01-01T00:00:00Z',state:{status:'running',items:[]}}] : []
      return Promise.resolve(new Response(new ReadableStream({start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',session:{...worker,turns,historyLimit:50}})+'\n'))
        options?.signal?.addEventListener('abort',()=>controller.close(),{once:true})
      }})))
    }
    if (options?.method === 'POST') return new Promise<Response>((resolve,reject)=>{
      posts.push({agent:workers.find(w=>url.pathname.includes(w.agentId))!.agentId,
        authorization:new Headers(options.headers).get('Authorization'),body:JSON.parse(options.body as string),
        succeed:()=>resolve(Response.json({})),fail:()=>reject(new Error('Uncertain delivery to '+url.pathname.split('/')[4]))})
    })
    if (url.pathname === '/api/v1/tasks') return Promise.resolve(Response.json({items:url.searchParams.get('state') === 'claimed'
      ? [{id:71,title:'Fixture task',state:'claimed',storedState:'claimed',assignee:url.searchParams.get('assignee'),channel:'fixture'}] : [],hasMore:false}))
    return Promise.resolve(Response.json({items:workers}))
  }))
  return posts
}
const composer = () => screen.getByRole('textbox',{name:'Message to assistant'}) as HTMLTextAreaElement
const sendButton = () => screen.getByRole('button',{name:'Send message'}) as HTMLButtonElement
const typeDraft = (text: string) => fireEvent.change(composer(),{target:{value:text}})
async function selectWorker(number: number) {
  fireEvent.click(screen.getByRole('button',{name:new RegExp('^codex-worker-'+number)}))
  await waitForReady()
}
async function settle(post: PendingPost, outcome: 'success'|'failure') {
  await act(async()=>{if(outcome==='success')post.succeed();else post.fail()})
}

describe('composer message length',()=>{
  const notice=()=>document.querySelector('.assistant-composer-limit')!
  it.each(['x'.repeat(16000), '🌿'.repeat(8000)])('sends an exact-boundary trimmed payload without altering the draft before success (%#)',async text=>{
    const posts=chatFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    const draft=' \n\t'+text+'\n '
    typeDraft(draft)
    expect(composer().value).toBe(draft);expect(composer().hasAttribute('maxlength')).toBe(false)
    expect(screen.getByText('16,000 / 16,000 characters to send')).toBeTruthy()
    expect(sendButton().disabled).toBe(false);expect(composer().getAttribute('aria-invalid')).toBe('false')
    fireEvent.click(sendButton());expect(posts).toHaveLength(1);expect(posts[0].body.text).toBe(text)
    expect(composer().value).toBe(draft);await settle(posts[0],'success');expect(composer().value).toBe('')
    console.log('Verified: the 16,000 UTF-16-unit boundary applies to the trimmed submitted payload, preserving the complete draft until success.')
  })
  it('retains overlong pasted input and blocks button, Enter, form and a captured stale submit before recovering',async()=>{
    const posts=chatFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    typeDraft('Within limit')
    const form=composer().closest('form')!
    const staleSubmit=Object.entries(form).find(([key])=>key.startsWith('__reactProps$'))?.[1].onSubmit as (e:{preventDefault:()=>void})=>void
    const long='🌿'.repeat(8000)+'x\nend'
    act(()=>{
      fireEvent.paste(composer(),{clipboardData:{getData:()=>long}})
      fireEvent.input(composer(),{target:{value:long}})
      staleSubmit({preventDefault:()=>{}})
    })
    expect(composer().value).toBe(long);expect(sendButton().disabled).toBe(true)
    expect(composer().getAttribute('aria-invalid')).toBe('true')
    expect(notice().textContent).toContain('Shorten it before sending; your full draft is kept.')
    fireEvent.click(sendButton());fireEvent.keyDown(composer(),{key:'Enter'});fireEvent.submit(form)
    expect(posts).toHaveLength(0)
    typeDraft('Recovered 🌿');expect(notice().textContent).toBe('');expect(sendButton().disabled).toBe(false)
    fireEvent.keyDown(composer(),{key:'Enter'});expect(posts).toHaveLength(1);expect(posts[0].body.text).toBe('Recovered 🌿')
    await settle(posts[0],'success')
    console.log('Verified: pasted text is never truncated; all submission paths, including a pre-edit captured handler, check the latest draft synchronously; editing down permits explicit send.')
  })
  it('associates a quiet count and limit-crossing guidance with the composer without live per-character counts',async()=>{
    const posts=chatFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    const descriptions=composer().getAttribute('aria-describedby')!.split(' ').map(id=>document.getElementById(id)!)
    expect(descriptions).toContain(notice());expect(notice().getAttribute('aria-live')).toBe('polite')
    const count=screen.getByText('0 / 16,000 characters to send')
    expect(descriptions).toContain(count);expect(count.closest('[aria-live],[role="status"]')).toBeNull()
    typeDraft('x'.repeat(16001));const over=notice().textContent
    typeDraft('x'.repeat(16002));expect(notice().textContent).toBe(over)
    expect(screen.getByText('16,002 / 16,000 characters to send')).toBeTruthy()
    typeDraft(' \n\t ');expect(screen.getByText('0 / 16,000 characters to send')).toBeTruthy()
    expect(notice().textContent).toBe('');expect(sendButton().disabled).toBe(true)
    fireEvent.keyDown(composer(),{key:'Enter'});expect(posts).toHaveLength(0)
    console.log('Verified: accessible count excludes outer whitespace, empty text cannot send, and live guidance changes at the limit rather than on every character.')
  })
  it('preserves oversized worker drafts and their validation while discarding account drafts',async()=>{
    const posts=chatFixture();const view=render(<AssistantSessions token="one" onBack={()=>{}}/>);await waitForReady()
    const long='x'.repeat(16001);typeDraft(long);await selectWorker(2);typeDraft('Second worker')
    expect(sendButton().disabled).toBe(false);await selectWorker(1)
    expect(composer().value).toBe(long);expect(sendButton().disabled).toBe(true)
    await selectWorker(2);expect(composer().value).toBe('Second worker');expect(notice().textContent).toBe('')
    view.rerender(<AssistantSessions token="two" onBack={()=>{}}/>);await waitForReady()
    expect(composer().value).toBe('');expect(notice().textContent).toBe('');expect(posts).toHaveLength(0)
    console.log('Verified: oversized drafts and limits follow their worker, account changes discard drafts, and navigation never submits work.')
  })
  it('retains an uncertain retry while oversized edits are blocked',async()=>{
    const posts=chatFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    typeDraft('Retry this');fireEvent.click(sendButton());await settle(posts[0],'failure')
    typeDraft('x'.repeat(16001));fireEvent.keyDown(composer(),{key:'Enter'});expect(posts).toHaveLength(1)
    typeDraft('Retry this');fireEvent.click(sendButton());expect(posts).toHaveLength(2)
    expect(posts[1].body).toEqual(posts[0].body);await settle(posts[1],'success')
    console.log('Verified: rejecting an oversized edit creates no write or retry identity; an explicit retry of the original message retains its safe request ID.')
  })
  it('preserves read-only input and limit feedback without enabling sends',async()=>{
    const posts=chatFixture(undefined,false);render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
    await waitFor(()=>expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Read-only'))
    const long='x'.repeat(16001);typeDraft(long);expect(composer().value).toBe(long);expect(notice().textContent).not.toBe('')
    typeDraft('Short read-only draft');expect(notice().textContent).toBe('');expect(sendButton().disabled).toBe(true)
    fireEvent.keyDown(composer(),{key:'Enter'});fireEvent.submit(composer().closest('form')!);expect(posts).toHaveLength(0)
    console.log('Verified: read-only users keep complete drafts and length feedback but editing within the limit never grants send permission.')
  })
})

it('keeps separate drafts through worker switches, Chat/Work panes and prepared task requests', async () => {
  chatFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  typeDraft('First worker draft')
  await selectWorker(2)
  expect(composer().value).toBe('')
  typeDraft('Second worker draft')
  fireEvent.click(screen.getByRole('button',{name:/Work & tasks/}))
  await screen.findByRole('button',{name:'Prepare chat request for #71'})
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  expect(composer().value).toBe('Second worker draft')
  await selectWorker(1)
  expect(composer().value).toBe('First worker draft')
  fireEvent.click(screen.getByRole('button',{name:/Work & tasks/}))
  fireEvent.click(await screen.findByRole('button',{name:'Prepare chat request for #71'}))
  expect(composer().value).toMatch(/^First worker draft\n\nRead task #71/)
  await selectWorker(2)
  expect(composer().value).toBe('Second worker draft')
  console.log('Verified: each worker retains its own in-memory draft through pane changes and task preparation.')
})

it.each([
  ['success','pending'],['failure','pending'],['success','failed'],['failure','failed'],
] as const)('a late %s from worker one cannot change worker two while its send is %s', async (outcome,otherState) => {
  const posts=chatFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  typeDraft('First message')
  fireEvent.click(sendButton())
  await waitFor(()=>expect(posts).toHaveLength(1))
  await selectWorker(2)
  typeDraft('Second message')
  expect(sendButton().disabled).toBe(false)
  fireEvent.click(sendButton())
  await waitFor(()=>expect(posts).toHaveLength(2))
  if(otherState==='failed') await settle(posts[1],'failure')
  await settle(posts[0],outcome)
  expect(composer().value).toBe('Second message')
  expect(sendButton().disabled).toBe(otherState==='pending')
  if(otherState==='failed') expect(screen.getByRole('alert').textContent).toContain('codex-worker-2')
  else expect(screen.queryByRole('alert')).toBeNull()
  await selectWorker(1)
  expect(composer().value).toBe(outcome==='success'?'':'First message')
  if(outcome==='failure') expect(screen.getByRole('alert').textContent).toContain('codex-worker-1')
  else expect(screen.queryByRole('alert')).toBeNull()
  typeDraft('First worker can send again')
  expect(sendButton().disabled).toBe(false)
  await selectWorker(2)
  expect(composer().value).toBe('Second message')
  if(otherState==='pending') {
    expect(sendButton().disabled).toBe(true)
    await settle(posts[1],'success')
    expect(composer().value).toBe('')
  }
  console.log('Verified: late '+outcome+' changes only its originating worker, preserving the selected worker\'s draft/error/pending state.')
})

it('reuses an uncertain request ID after switching workers but never shares it across workers or successful messages', async () => {
  const posts=chatFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  typeDraft('Same message')
  fireEvent.click(sendButton())
  await settle(posts[0],'failure')
  await selectWorker(2)
  typeDraft('Same message')
  fireEvent.click(sendButton())
  expect(posts[1].body.requestId).not.toBe(posts[0].body.requestId)
  await selectWorker(1)
  expect(composer().value).toBe('Same message')
  expect(screen.getByRole('alert').textContent).toContain('codex-worker-1')
  fireEvent.click(sendButton())
  expect(posts[2].agent).toBe('codex-worker-1')
  expect(posts[2].body).toEqual(posts[0].body)
  await settle(posts[1],'success')
  expect(sendButton().disabled).toBe(true)
  expect(composer().value).toBe('Same message')
  await settle(posts[2],'success')
  expect(composer().value).toBe('')
  typeDraft('Same message')
  fireEvent.click(sendButton())
  expect(posts[3].body.requestId).not.toBe(posts[0].body.requestId)
  await settle(posts[3],'success')
  console.log('Verified: retries retain worker/message identity across switches; successful and other-worker messages get fresh identities.')
})

it.each(['New draft','Original message'])('does not clear an edited draft (%s) when the earlier send succeeds', async replacement => {
  const posts=chatFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  typeDraft('Original message')
  fireEvent.click(sendButton())
  typeDraft('Intermediate edit')
  typeDraft(replacement)
  await settle(posts[0],'success')
  expect(composer().value).toBe(replacement)
  expect(sendButton().disabled).toBe(false)
  console.log('Verified: a successful send cannot erase subsequent draft edits, including an edit back to the same text.')
})

it('locks a send synchronously across Enter and form submit, including switching away and back', async () => {
  const posts=chatFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  typeDraft('Only once')
  const input=composer(), form=input.closest('form')!
  act(()=>{
    fireEvent.keyDown(input,{key:'Enter'})
    fireEvent.submit(form)
    fireEvent.keyDown(input,{key:'Enter'})
  })
  expect(posts).toHaveLength(1)
  await selectWorker(2)
  await selectWorker(1)
  fireEvent.submit(composer().closest('form')!)
  expect(posts).toHaveLength(1)
  await settle(posts[0],'success')
  console.log('Verified: one pending operation per worker prevents duplicate submissions before render and across switches.')
})

it.each(['success','failure'] as const)('clears all account drafts/retries and ignores old-account %s after a token change', async outcome => {
  const posts=chatFixture()
  const view=render(<AssistantSessions token="account-one" onBack={()=>{}}/>)
  await waitForReady()
  typeDraft('Same message')
  fireEvent.click(sendButton())
  await settle(posts[0],'failure')
  fireEvent.click(sendButton())
  await selectWorker(2)
  typeDraft('Second account-one draft')
  fireEvent.click(sendButton())
  await settle(posts[2],'failure')
  view.rerender(<AssistantSessions token="account-two" onBack={()=>{}}/>)
  await waitForReady()
  expect(composer().value).toBe('')
  expect(screen.queryByRole('alert')).toBeNull()
  await selectWorker(2)
  expect(composer().value).toBe('')
  expect(screen.queryByRole('alert')).toBeNull()
  await selectWorker(1)
  typeDraft('Same message')
  fireEvent.click(sendButton())
  expect(posts[3].authorization).toBe('Bearer account-two')
  expect(posts[3].body.requestId).not.toBe(posts[1].body.requestId)
  await settle(posts[1],outcome)
  expect(composer().value).toBe('Same message')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(sendButton().disabled).toBe(true)
  await settle(posts[3],'success')
  view.rerender(<AssistantSessions token="account-one" onBack={()=>{}}/>)
  await waitForReady()
  await selectWorker(2)
  expect(composer().value).toBe('')
  expect(screen.queryByRole('alert')).toBeNull()
  console.log('Verified: token changes discard every worker draft/retry and isolate late old-account responses, even when returning to the old token.')
})

it.each(['success','failure'] as const)('a late control %s cannot overwrite another worker\'s pending send', async outcome => {
  const posts=chatFixture('codex-worker-1')
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  fireEvent.click(screen.getByRole('button',{name:'Stop assistant'}))
  expect(posts[0].body.action).toBe('stop')
  await selectWorker(2)
  typeDraft('Second worker')
  fireEvent.click(sendButton())
  await settle(posts[0],outcome)
  expect(composer().value).toBe('Second worker')
  expect(sendButton().disabled).toBe(true)
  expect(screen.queryByRole('alert')).toBeNull()
  await settle(posts[1],'success')
  console.log('Verified: control responses remain scoped to their originating worker.')
})

async function waitForReady() {
  await waitFor(()=>expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Ready'))
}

type FixtureItem = {id:string;kind:'text'|'activity'|'approval'|'question';text:string;promptId?:string;execpolicyAmendment?:unknown}
const transcriptTurn = (text: string) => ({id:'turn',principal:'fixture',prompt:'Question',createdAt:'2030-01-01T00:00:00Z',
  state:{status:'completed',items:[{id:'reply',kind:'text',text}] as FixtureItem[]}})
type StreamSnapshot = {agentId:string;workspace:string;model:string;online:boolean;connected:boolean;historyLimit:number;turns:ReturnType<typeof transcriptTurn>[]}
type Feed = {agent:string;snapshot:(patch?:Partial<StreamSnapshot>)=>void;raw:(session:unknown)=>void;cancelled:()=>boolean;end:()=>void;fail:()=>void}
function streamingFixture({hold=false,permission=true} = {}) {
  const feeds: Feed[]=[]
  const workers=['codex-worker-1','codex-worker-2'].map(agentId=>({agentId,workspace:agentId,model:'fixture',online:true,connected:true,canSend:permission}))
  vi.stubGlobal('fetch',vi.fn(async(input:string)=>{
    const url=new URL(input,'http://fixture')
    if(url.pathname.endsWith('/stream')) {
      const worker=workers.find(w=>url.pathname.includes(w.agentId))!
      let cancelled=false
      return new Response(new ReadableStream({start(controller){
        let value:StreamSnapshot={...worker,historyLimit:50,turns:[transcriptTurn('Initial reply')]}
        const feed:Feed={agent:worker.agentId,snapshot:patch=>{
          value={...value,...patch}
          controller.enqueue(new TextEncoder().encode(JSON.stringify({type:'snapshot',session:value})+'\n'))
        },raw:session=>controller.enqueue(new TextEncoder().encode(streamLine(session))),cancelled:()=>cancelled,
          end:()=>controller.close(),fail:()=>controller.error(new Error('private-fixture-secret'))}
        feeds.push(feed)
        if(!hold)feed.snapshot()
        // Deliberately ignore fetch abort: the stream reader itself must cancel an idle source.
      },cancel(){cancelled=true}}))
    }
    if(url.pathname==='/api/v1/tasks')return Response.json({items:[],hasMore:false})
    return Response.json({items:workers})
  }))
  return feeds
}
async function snapshot(feed:Feed, patch:Partial<StreamSnapshot> = {}) {
  await act(async()=>feed.snapshot(patch))
}

describe('responsive Chat tools disclosure',()=>{
  function viewportWidth(width:number) {
    let narrow=width<=600
    const listeners=new Set<()=>void>()
    vi.stubGlobal('matchMedia',vi.fn(()=>({get matches(){return narrow},
      addEventListener:(_event:string,listener:()=>void)=>listeners.add(listener),
      removeEventListener:(_event:string,listener:()=>void)=>listeners.delete(listener)})))
    return (next:number)=>act(()=>{narrow=next<=600;listeners.forEach(listener=>listener())})
  }
  const toggle=()=>screen.getByRole('button',{name:'Chat tools'})
  it.each([390,600,601,1200])('starts with the appropriate tools visibility at %ipx',async width=>{
    viewportWidth(width);streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    expect(toggle().getAttribute('aria-expanded')).toBe(String(width>600))
    const panel=document.getElementById(toggle().getAttribute('aria-controls')!)!
    expect(panel.hidden).toBe(width<=600)
    expect(Boolean(screen.queryByRole('searchbox'))).toBe(width>600)
    expect(Boolean(screen.queryByRole('button',{name:'Download loaded chat'}))).toBe(width>600)
    expect(composer()).toBeTruthy();expect(screen.getByText('Initial reply')).toBeTruthy()
    console.log('Verified: Chat tools initial visibility follows the 600px breakpoint; hidden tools are absent from accessible navigation.')
  })
  it('tracks default viewport changes until an explicit choice, then preserves that choice across resizing',async()=>{
    const resize=viewportWidth(390);streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    resize(1200);expect(toggle().getAttribute('aria-expanded')).toBe('true')
    resize(390);expect(toggle().getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle());resize(1200);resize(390)
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle());resize(1200)
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    console.log('Verified: responsive defaults yield permanently to an explicit user choice for this account workspace.')
  })
  it('preserves search, selected match, loaded rows, draft and scroll while keeping approvals outside collapsed tools',async()=>{
    viewportWidth(390);const f=historyFixture();await openHistory(f)
    const live=historyRange(51,100);live[49].state={status:'waiting',items:[{id:'approval',kind:'approval',text:'Live approval'}]}
    await snapshot(f.feeds[0],{turns:live})
    fireEvent.click(older());await act(async()=>f.requests[0].finish(historyRange(1,50)))
    // Scope repeated control queries to the toolbar so jsdom does not compute accessible names
    // for every button in the 100-turn transcript on each disclosure transition.
    const tools = within(document.querySelector<HTMLElement>('.assistant-history-tools')!)
    const disclosure = tools.getByRole('button', { name: 'Chat tools' })
    typeDraft('Keep my draft');fireEvent.click(disclosure)
    fireEvent.change(tools.getByRole('searchbox'),{target:{value:historyTurn(1).prompt}})
    fireEvent.click(tools.getByRole('button',{name:'Next match'}))
    const selected=document.querySelector('.assistant-search-match')?.getAttribute('data-turn-id')
    const scroll=scrollFixture();scroll.scroll(100)
    const requests=vi.mocked(fetch).mock.calls.length
    tools.getByRole('searchbox').focus();fireEvent.click(disclosure)
    expect(document.activeElement).toBe(disclosure)
    expect(tools.queryByRole('searchbox')).toBeNull();expect(tools.queryByRole('button',{name:'Download loaded chat'})).toBeNull()
    expect(screen.getByText(/Search active.*in loaded messages/)).toBeTruthy()
    expect(screen.getByRole('button',{name:'Approve once'})).toBeTruthy();expect(screen.getByRole('button',{name:'Stop assistant'})).toBeTruthy()
    expect(rows()).toHaveLength(100);expect(composer().value).toBe('Keep my draft');expect(scroll.top).toBe(100)
    fireEvent.click(disclosure)
    expect((tools.getByRole('searchbox') as HTMLInputElement).value).toBe(historyTurn(1).prompt)
    expect(document.querySelector('.assistant-search-match')?.getAttribute('data-turn-id')).toBe(selected)
    expect(scroll.top).toBe(100);expect(vi.mocked(fetch).mock.calls).toHaveLength(requests)
    expect(vi.mocked(fetch).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false)
    console.log('Verified: disclosure preserves loaded search/match/history/draft/scroll, returns hidden-tool focus, leaves approvals visible and has no request side effects.')
  })
  it('does not steal composer focus, including default resize collapse, and scopes search across worker/account switches',async()=>{
    const resize=viewportWidth(1200);streamingFixture()
    const view=render(<AssistantSessions token="one" onBack={()=>{}}/>);await waitForReady()
    composer().focus();resize(390);expect(document.activeElement).toBe(composer())
    fireEvent.click(toggle());fireEvent.change(screen.getByRole('searchbox'),{target:{value:'Initial'}})
    fireEvent.click(toggle());expect(screen.getByText(/Search active/)).toBeTruthy()
    await selectWorker(2);expect(toggle().getAttribute('aria-expanded')).toBe('false');expect(screen.queryByText(/Search active/)).toBeNull()
    fireEvent.click(toggle());expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('')
    view.rerender(<AssistantSessions token="two" onBack={()=>{}}/>);await waitForReady()
    expect(toggle().getAttribute('aria-expanded')).toBe('false');expect(screen.queryByText(/Search active/)).toBeNull()
    console.log('Verified: external focus is preserved, worker search clears without changing disclosure choice, and account change restores independent mobile defaults.')
  })
  it('returns focus to disclosure when responsive defaults collapse a focused tools panel',async()=>{
    const resize=viewportWidth(1200);streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    screen.getByRole('searchbox').focus();resize(390)
    expect(document.activeElement).toBe(toggle());expect(screen.queryByRole('searchbox')).toBeNull()
    console.log('Verified: responsive collapse never leaves keyboard focus in hidden tools.')
  })
})

describe('reuse loaded user prompts',()=>{
  const reuseButton=(id='turn')=>within(document.querySelector<HTMLElement>(`article[data-turn-id="${id}"]`)!).getByRole('button',{name:'Use as draft'})
  it('prepares exact Unicode/newline prompts for read-only users without submitting or changing search/history',async()=>{
    const feeds=streamingFixture({permission:false})
    render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await screen.findByText('Initial reply')
    const prompt='  Grüße 🌿\n\n第二段\n'
    await snapshot(feeds[0],{turns:[{...transcriptTurn('Never reuse assistant content'),prompt}]})
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:'Grüße'}})
    fireEvent.click(reuseButton())
    expect(composer().value).toBe(prompt);expect(document.activeElement).toBe(composer());expect(sendButton().disabled).toBe(true)
    expect(screen.getByText('Draft ready for editing. Nothing has been sent.')).toBeTruthy()
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('Grüße')
    expect(vi.mocked(fetch).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false)
    fireEvent.click(reuseButton());expect(screen.queryByRole('group',{name:'Replace existing draft?'})).toBeNull()
    console.log('Verified: read-only prompt reuse preserves exact original text and search, focuses the composer, and never submits.')
  })
  it('offers inline cancellation or explicit replacement for different drafts including whitespace',async()=>{
    streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    typeDraft('Keep draft');fireEvent.click(reuseButton())
    expect(screen.getByRole('group',{name:'Replace existing draft?'})).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button',{name:'Replace draft'}));expect(composer().value).toBe('Keep draft')
    fireEvent.click(screen.getByRole('button',{name:'Cancel'}));expect(composer().value).toBe('Keep draft');expect(document.activeElement).toBe(reuseButton())
    typeDraft('  ');fireEvent.click(reuseButton());fireEvent.click(screen.getByRole('button',{name:'Replace draft'}))
    expect(composer().value).toBe('Question');expect(document.activeElement).toBe(composer())
    expect(vi.mocked(fetch).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false)
    console.log('Verified: different drafts are protected by accessible inline choice; cancel preserves text and replace focuses the exact reused prompt.')
  })
  it('invalidates confirmation on edits including reverted text and worker/account switches',async()=>{
    streamingFixture();const view=render(<AssistantSessions token="one" onBack={()=>{}}/>);await waitForReady()
    typeDraft('Keep draft');fireEvent.click(reuseButton())
    const stale=screen.getByRole('button',{name:'Replace draft'})
    act(()=>{typeDraft('Edited');fireEvent.click(stale)})
    expect(composer().value).toBe('Edited');typeDraft('Keep draft')
    expect(screen.queryByRole('button',{name:'Replace draft'})).toBeNull()
    fireEvent.click(reuseButton());await selectWorker(2)
    expect(screen.queryByRole('button',{name:'Replace draft'})).toBeNull();expect(composer().value).toBe('')
    typeDraft('Other worker');await selectWorker(1)
    expect(composer().value).toBe('Keep draft');expect(screen.queryByRole('button',{name:'Replace draft'})).toBeNull()
    fireEvent.click(reuseButton());view.rerender(<AssistantSessions token="two" onBack={()=>{}}/>);await waitForReady()
    expect(composer().value).toBe('');expect(screen.queryByRole('button',{name:'Replace draft'})).toBeNull()
    console.log('Verified: draft revisions, worker navigation and account changes invalidate stale replacement authorization.')
  })
  it.each(['success','failure'] as const)('keeps a reused draft after an earlier pending send returns %s',async outcome=>{
    const f=controlFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    await f.update([{...transcriptTurn('Reply'),prompt:'Reuse this original prompt'}])
    typeDraft('In-flight message');fireEvent.click(sendButton());expect(f.posts).toHaveLength(1)
    fireEvent.click(reuseButton());fireEvent.click(screen.getByRole('button',{name:'Replace draft'}))
    expect(composer().value).toBe('Reuse this original prompt');expect(f.posts).toHaveLength(1)
    await settle(f.posts[0],outcome)
    expect(composer().value).toBe('Reuse this original prompt');expect(f.posts).toHaveLength(1)
    console.log('Verified: prompt reuse increments composer revision so a late '+outcome+' cannot erase or submit the new draft.')
  })
  it('rejects oversized prompts without truncation while allowing the exact composer limit',async()=>{
    const feeds=streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    typeDraft('Preserve me')
    await snapshot(feeds[0],{turns:[{...transcriptTurn('Reply'),prompt:'x'.repeat(16001)}]})
    fireEvent.click(reuseButton());expect(composer().value).toBe('Preserve me')
    expect(screen.getByText(/exceeds the 16,000-character draft limit/)).toBeTruthy()
    expect(screen.queryByRole('button',{name:'Replace draft'})).toBeNull()
    await snapshot(feeds[0],{turns:[{...transcriptTurn('Reply'),prompt:'x'.repeat(16000)}]})
    fireEvent.click(reuseButton());fireEvent.click(screen.getByRole('button',{name:'Replace draft'}))
    expect(composer().value).toBe('x'.repeat(16000));expect(composer().hasAttribute('maxlength')).toBe(false)
    expect(screen.getByText('16,000 / 16,000 characters to send')).toBeTruthy()
    console.log('Verified: oversized prompts explain the limit and preserve drafts; exact-limit prompts remain editable without truncation.')
  })
  it('reuses loaded historical task prompts without assigning or resending their tasks',async()=>{
    const f=historyFixture();await openHistory(f);fireEvent.click(older())
    const old={...historyTurn(1),prompt:'Original task instructions',taskId:71}
    await act(async()=>f.requests[0].finish([old]));fireEvent.click(reuseButton(old.id))
    expect(composer().value).toBe('Original task instructions');expect(f.requests).toHaveLength(1)
    expect(vi.mocked(fetch).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false)
    console.log('Verified: historical assigned-task prompt reuse only prepares text, without fetching more history, assigning or starting work.')
  })
})

describe('loaded chat downloads',()=>{
  const createDescriptor=Object.getOwnPropertyDescriptor(URL,'createObjectURL'),revokeDescriptor=Object.getOwnPropertyDescriptor(URL,'revokeObjectURL')
  afterEach(()=>{
    cleanup();vi.restoreAllMocks()
    for(const [key,descriptor] of [['createObjectURL',createDescriptor],['revokeObjectURL',revokeDescriptor]] as const) {
      if(descriptor)Object.defineProperty(URL,key,descriptor);else Reflect.deleteProperty(URL,key)
    }
  })
  function downloads() {
    const blobs:Blob[]=[],links:{href:string;name:string}[]=[]
    const create=vi.fn((blob:Blob)=>{blobs.push(blob);return `blob:fixture-${blobs.length}`}),revoke=vi.fn()
    Object.defineProperty(URL,'createObjectURL',{configurable:true,value:create})
    Object.defineProperty(URL,'revokeObjectURL',{configurable:true,value:revoke})
    const click=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(function(this:HTMLAnchorElement){links.push({href:this.href,name:this.download})})
    return {blobs,links,create,revoke,click}
  }
  const downloadButton=()=>screen.getByRole('button',{name:'Download loaded chat'}) as HTMLButtonElement
  const blobText=(blob:Blob)=>new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();reader.onload=()=>resolve(reader.result as string);reader.onerror=()=>reject(reader.error);reader.readAsText(blob)
  })
  it('exports only on explicit click for read-only users while preserving draft/search/scroll and snapshot content',async()=>{
    const d=downloads(),feeds=streamingFixture({permission:false})
    render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await screen.findByText('Initial reply')
    typeDraft('Unsent private draft')
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:'Initial'}})
    const scroll=scrollFixture();scroll.scroll(100)
    expect(d.create).not.toHaveBeenCalled();expect(sendButton().disabled).toBe(true)
    fireEvent.click(downloadButton())
    expect(d.links).toHaveLength(1);expect(d.blobs[0].type).toBe('text/plain;charset=utf-8')
    expect(document.querySelector('a[download]')).toBeNull()
    expect(screen.getByText('Download requested. Check your browser downloads.')).toBeTruthy()
    await snapshot(feeds[0],{turns:[transcriptTurn('Later live text')]})
    const text=await blobText(d.blobs[0])
    expect(text).toContain('Initial reply');expect(text).not.toContain('Later live text');expect(text).not.toContain('Unsent private draft')
    expect(composer().value).toBe('Unsent private draft');expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('Initial');expect(scroll.top).toBe(100)
    expect(vi.mocked(fetch).mock.calls.some(([url,options])=>String(url).includes('/history')||options?.method==='POST')).toBe(false)
    console.log('Verified: explicit read-only export captures loaded text at click without fetching history, writing to the board or changing draft/search/scroll.')
  })
  it('exports all loaded pages regardless of search and labels displaced active rows as saved',async()=>{
    const d=downloads(),f=historyFixture(),initial=historyRange(51,100)
    initial[0].state.status='running';await openHistory(f,initial)
    await snapshot(f.feeds[0],{turns:historyRange(52,101)})
    fireEvent.click(older());await act(async()=>f.requests[0].finish(historyRange(1,50)))
    fireEvent.change(screen.getByRole('searchbox'),{target:{value:'no matching text'}})
    fireEvent.click(downloadButton());const text=await blobText(d.blobs[0])
    expect(text).toContain('Loaded turns: 101');expect(text).toContain('Saved status: running')
    expect(text).toContain(historyTurn(1).prompt);expect(text).toContain(historyTurn(101).prompt)
    expect(f.requests).toHaveLength(1)
    console.log('Verified: export includes chronological loaded history and displaced live rows independently of search, without fetching extra pages.')
  })
  it('disables empty/unloaded downloads and isolates worker/account content and feedback',async()=>{
    const d=downloads(),feeds=streamingFixture({hold:true})
    const view=render(<AssistantSessions token="one" onBack={()=>{}}/>);await waitFor(()=>expect(feeds).toHaveLength(1))
    expect(downloadButton().disabled).toBe(true);await snapshot(feeds[0],{turns:[]});expect(downloadButton().disabled).toBe(true)
    await snapshot(feeds[0],{turns:[transcriptTurn('Worker one text')]});fireEvent.click(downloadButton())
    fireEvent.click(screen.getByRole('button',{name:/^codex-worker-2/}));await waitFor(()=>expect(feeds).toHaveLength(2))
    expect(downloadButton().disabled).toBe(true);expect(screen.queryByText('Download requested. Check your browser downloads.')).toBeNull()
    expect(d.revoke).toHaveBeenCalledWith('blob:fixture-1')
    await snapshot(feeds[1],{turns:[transcriptTurn('Worker two text')]});fireEvent.click(downloadButton())
    const text=await blobText(d.blobs[1]);expect(text).toContain('Assistant: codex-worker-2');expect(text).not.toContain('Worker one text')
    view.rerender(<AssistantSessions token="two" onBack={()=>{}}/>);await waitFor(()=>expect(feeds).toHaveLength(3))
    expect(downloadButton().disabled).toBe(true);expect(d.create).toHaveBeenCalledTimes(2)
    await snapshot(feeds[2],{turns:[transcriptTurn('New account text')]});fireEvent.click(downloadButton())
    expect(await blobText(d.blobs[2])).not.toContain('Worker two text')
    view.unmount();expect(d.revoke).toHaveBeenCalledTimes(3)
    console.log('Verified: empty/unloaded conversations cannot download; identity changes clear feedback/content and clean up URLs without automatic exports.')
  })
  it('revokes successful download URLs after the browser has had time to read them',async()=>{
    const d=downloads();streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    vi.useFakeTimers();fireEvent.click(downloadButton())
    expect(d.revoke).not.toHaveBeenCalled();act(()=>vi.advanceTimersByTime(1000))
    expect(d.revoke).toHaveBeenCalledExactlyOnceWith('blob:fixture-1')
    cleanup();expect(d.revoke).toHaveBeenCalledTimes(1)
    console.log('Verified: successful export URLs are revoked after a delay and cleanup does not revoke them twice.')
  })
  it.each(['url creation','link click'] as const)('reports %s failure truthfully and cleans partial resources',async failure=>{
    const d=downloads();streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
    if(failure==='url creation')d.create.mockImplementationOnce(()=>{throw new Error('private failure')})
    else d.click.mockImplementationOnce(()=>{throw new Error('private failure')})
    fireEvent.click(downloadButton())
    expect(screen.getByText('Could not download the loaded chat. Try again in a browser that supports file downloads.')).toBeTruthy()
    expect(screen.queryByText('Download requested. Check your browser downloads.')).toBeNull();expect(document.querySelector('a[download]')).toBeNull()
    expect(d.revoke).toHaveBeenCalledTimes(failure==='link click'?1:0)
    expect(document.body.textContent).not.toContain('private failure')
    fireEvent.click(downloadButton());expect(screen.getByText('Download requested. Check your browser downloads.')).toBeTruthy()
    console.log('Verified: '+failure+' failure is sanitized, leaves no temporary link/URL and supports explicit retry.')
  })
})

it('copies only public reply text in item order, retaining Markdown and Unicode, on an explicit click', async()=>{
  const writeText=vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator',{clipboard:{writeText}})
  const feeds=streamingFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  const turn={...transcriptTurn(''),prompt:'Never copy this prompt',principal:'private metadata',state:{status:'completed',items:[
    {id:'a',kind:'text' as const,text:'**Grüß dich 🌿**'},
    {id:'b',kind:'activity' as const,text:'Never copy activity'},
    {id:'c',kind:'approval' as const,text:'Never copy approval',promptId:'hidden-id'},
    {id:'d',kind:'question' as const,text:'Never copy question'},
    {id:'e',kind:'text' as const,text:'```ts\nconst x = 1\n```'},
  ]}}
  await snapshot(feeds[0],{turns:[turn,{...transcriptTurn('  '),id:'blank'},
    {...transcriptTurn(''),id:'activity-only',state:{status:'completed',items:[{id:'activity',kind:'activity',text:'Activity only'}]}}]})
  expect(writeText).not.toHaveBeenCalled()
  expect(screen.getAllByRole('button',{name:'Copy reply'})).toHaveLength(1)
  fireEvent.click(screen.getByRole('button',{name:'Copy reply'}))
  await screen.findByText('Copied.')
  expect(writeText).toHaveBeenCalledExactlyOnceWith('**Grüß dich 🌿**\n\n```ts\nconst x = 1\n```')
  expect(vi.mocked(fetch).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false)
  console.log('Verified: explicit copy includes only ordered public text, preserves Unicode/Markdown, omits empty replies and performs no board mutation.')
})

it('reports Clipboard API rejection without false success or an automatic fallback, and allows explicit retry', async()=>{
  const writeText=vi.fn().mockRejectedValueOnce(new Error('private browser error')).mockResolvedValue(undefined)
  const fallback=vi.fn(()=>true)
  Object.defineProperty(document,'execCommand',{configurable:true,value:fallback})
  vi.stubGlobal('navigator',{clipboard:{writeText}})
  streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  fireEvent.click(screen.getByRole('button',{name:'Copy reply'}))
  await screen.findByText('Could not copy. Select the reply text and copy it manually.')
  expect(screen.queryByText('Copied.')).toBeNull();expect(screen.queryByText('private browser error')).toBeNull()
  expect(fallback).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button',{name:'Copy reply'}));await screen.findByText('Copied.')
  expect(writeText).toHaveBeenCalledTimes(2)
  console.log('Verified: permission failures are truthful and sanitized; only a new click retries copying.')
})

it.each(['success','false','throw','unsupported'] as const)('HTTP fallback preserves focus and input selection and reports %s accurately', async outcome=>{
  vi.stubGlobal('navigator',{})
  const copy=vi.fn(()=>{
    const field=document.activeElement as HTMLTextAreaElement
    expect(field.value).toBe('Initial reply');expect(field.readOnly).toBe(true)
    expect(field.selectionStart).toBe(0);expect(field.selectionEnd).toBe(field.value.length)
    if(outcome==='throw')throw new Error('unsupported copy')
    return outcome==='success'
  })
  if(outcome!=='unsupported')Object.defineProperty(document,'execCommand',{configurable:true,value:copy})
  streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  typeDraft('Keep my draft');composer().focus();composer().setSelectionRange(2,8,'backward')
  const count=document.querySelectorAll('textarea').length
  fireEvent.click(screen.getByRole('button',{name:'Copy reply'}))
  expect(document.activeElement).toBe(composer())
  expect([composer().selectionStart,composer().selectionEnd,composer().selectionDirection]).toEqual([2,8,'backward'])
  expect(composer().value).toBe('Keep my draft');expect(document.querySelectorAll('textarea')).toHaveLength(count)
  await screen.findByText(outcome==='success'?'Copied.':'Could not copy. Select the reply text and copy it manually.')
  expect(copy).toHaveBeenCalledTimes(outcome==='unsupported'?0:1)
  console.log('Verified: synchronous HTTP fallback '+outcome+' restores the draft/caret/focus, cleans its temporary field, and reports the actual result.')
})

it('restores a document text selection and button focus after HTTP copying', async()=>{
  vi.stubGlobal('navigator',{})
  Object.defineProperty(document,'execCommand',{configurable:true,value:vi.fn(()=>true)})
  streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  const node=screen.getByText('Initial reply').firstChild!,range=document.createRange(),selection=window.getSelection()!
  const button=screen.getByRole('button',{name:'Copy reply'});button.focus()
  range.setStart(node,1);range.setEnd(node,8);selection.removeAllRanges();selection.addRange(range)
  expect(selection.toString()).toBe('nitial ')
  fireEvent.click(button);await screen.findByText('Copied.')
  expect(document.activeElement).toBe(button);expect(selection.toString()).toBe('nitial ')
  selection.removeAllRanges()
  console.log('Verified: fallback restores document selection and copy-button focus without altering conversation content.')
})

it.each(['resolve','reject'] as const)('ignores late clipboard %s after worker/account switches or unmount', async outcome=>{
  const pending:{resolve:()=>void;reject:()=>void}[]=[]
  const writeText=vi.fn(()=>new Promise<void>((resolve,reject)=>pending.push({resolve,reject:()=>reject(new Error('late clipboard error'))})))
  vi.stubGlobal('navigator',{clipboard:{writeText}})
  streamingFixture();const view=render(<AssistantSessions token="one" onBack={()=>{}}/>);await waitForReady()
  const click=()=>fireEvent.click(screen.getByRole('button',{name:'Copy reply'}))
  act(()=>{click();click()});expect(writeText).toHaveBeenCalledTimes(1)
  await selectWorker(2);click()
  await act(async()=>pending[0][outcome]())
  expect(screen.queryByText('Copied.')).toBeNull();expect(screen.queryByText(/Could not copy/)).toBeNull()
  expect(screen.getByText('Copying…')).toBeTruthy()
  view.rerender(<AssistantSessions token="two" onBack={()=>{}}/>);await waitForReady()
  await act(async()=>pending[1][outcome]())
  expect(screen.queryByText('Copied.')).toBeNull();expect(screen.queryByText(/Could not copy/)).toBeNull()
  click();view.unmount();await act(async()=>pending[2][outcome]())
  expect(screen.queryByText('Copied.')).toBeNull();expect(writeText).toHaveBeenCalledTimes(3)
  console.log('Verified: delayed clipboard '+outcome+' cannot leak feedback across workers/accounts/unmount, and double clicks submit once.')
})

it('scopes feedback to its turn and invalidates stale feedback when a streamed reply changes', async()=>{
  let finish!:()=>void
  const writeText=vi.fn(()=>new Promise<void>(resolve=>{finish=resolve}))
  vi.stubGlobal('navigator',{clipboard:{writeText}})
  const feeds=streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  await snapshot(feeds[0],{turns:[transcriptTurn('First'),{...transcriptTurn('Second'),id:'second'}]})
  const copyFor = (id:string) => within(document.querySelector<HTMLElement>(`article[data-turn-id="${id}"]`)!).getByRole('button',{name:'Copy reply'})
  fireEvent.click(copyFor('turn'))
  await snapshot(feeds[0],{turns:[transcriptTurn('First updated'),{...transcriptTurn('Second'),id:'second'}]})
  await act(async()=>finish());expect(screen.queryByText('Copied.')).toBeNull()
  fireEvent.click(copyFor('second'));await act(async()=>finish())
  expect(screen.getByText('Copied.').closest('article')?.dataset.turnId).toBe('second')
  expect(writeText.mock.calls).toEqual([['First'],['Second']])
  console.log('Verified: copy feedback belongs to its originating turn and cannot claim newer streamed text was copied.')
})

it('allows copying public replies without send permission or board mutations', async()=>{
  const writeText=vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator',{clipboard:{writeText}})
  streamingFixture({permission:false})
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await screen.findByText('Initial reply')
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Read-only')
  typeDraft('Unsent draft');expect(sendButton().disabled).toBe(true)
  const button=screen.getByRole('button',{name:'Copy reply'}) as HTMLButtonElement
  expect(button.disabled).toBe(false);fireEvent.click(button)
  await screen.findByText('Copied.')
  expect(writeText).toHaveBeenCalledExactlyOnceWith('Initial reply')
  expect(composer().value).toBe('Unsent draft')
  expect(vi.mocked(fetch).mock.calls.some(([,options])=>options?.method==='POST')).toBe(false)
  console.log('Verified: read-only users can explicitly copy public replies while send remains disabled and no board write occurs.')
})
it.each(['malformed','wrong worker'] as const)('retains valid content and drafts with disabled controls after %s data, then recovers on a valid stream', async invalid=>{
  vi.useFakeTimers()
  const feeds=streamingFixture({hold:true})
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await act(async()=>{})
  const turn=questionTurn()
  const turns=[{...turn,state:{...turn.state,items:[...turn.state.items,
    {id:'approval',kind:'approval' as const,text:'Allow?',promptId:'approval'},
    {id:'reply',kind:'text' as const,text:'Last valid reply'}]}}]
  await snapshot(feeds[0],{turns})
  typeDraft('Message draft');typeAnswer('Answer draft')
  await act(async()=>feeds[0].raw(invalid==='malformed'?{...validStreamSession(),turns:[null]}:{...validStreamSession(),agentId:'codex-worker-2',turns:[]}))
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Reconnecting')
  expect(screen.getByText('Last valid reply')).toBeTruthy()
  expect(composer().value).toBe('Message draft');expect(answerInput().value).toBe('Answer draft')
  for(const name of ['Stop assistant','Approve once','Decline','Send answer'])expect((screen.getByRole('button',{name}) as HTMLButtonElement).disabled).toBe(true)
  expect(feeds[0].cancelled()).toBe(true)
  await act(async()=>{await vi.advanceTimersByTimeAsync(1500)})
  expect(feeds).toHaveLength(2)
  await snapshot(feeds[1],{turns})
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Ready')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(answerInput().value).toBe('Answer draft');expect(composer().value).toBe('Message draft')
  for(const name of ['Stop assistant','Approve once','Decline','Send answer'])expect((screen.getByRole('button',{name}) as HTMLButtonElement).disabled).toBe(false)
  const requests=vi.mocked(fetch).mock.calls
  expect(requests.some(([,options])=>options?.method==='POST')).toBe(false)
  console.log('Verified: '+invalid+' updates retain valid display/drafts, disable every control, and recover only with a valid selected-worker snapshot.')
})

it('never enables message sending from an initial malformed snapshot and cancels idle streams on switch/unmount', async()=>{
  const feeds=streamingFixture({hold:true})
  const view=render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitFor(()=>expect(feeds).toHaveLength(1))
  typeDraft('Unsent')
  await act(async()=>feeds[0].raw(null))
  expect(sendButton().disabled).toBe(true);expect(composer().value).toBe('Unsent')
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Reconnecting')
  fireEvent.click(screen.getByRole('button',{name:/^codex-worker-2/}))
  await waitFor(()=>expect(feeds).toHaveLength(2))
  await snapshot(feeds[1])
  await waitForReady()
  fireEvent.click(screen.getByRole('button',{name:/^codex-worker-1/}))
  await waitFor(()=>expect(feeds).toHaveLength(3))
  expect(feeds[1].cancelled()).toBe(true)
  expect(composer().value).toBe('Unsent')
  view.unmount()
  await act(async()=>{})
  expect(feeds[2].cancelled()).toBe(true)
  console.log('Verified: an invalid first snapshot cannot enable sending; switching and unmounting cancel idle readers.')
})
const questionTurn = (id = 'question-turn', promptId = 'prompt') => ({...transcriptTurn(''),id,
  state:{status:'waiting',items:[{id:'reused-item',kind:'question' as const,text:'What should I do?',promptId}]}})
function controlFixture() {
  const feeds = streamingFixture({hold:true}), originalFetch = fetch
  const states: Record<string,StreamSnapshot['turns']> = {'codex-worker-1':[questionTurn()],'codex-worker-2':[questionTurn()]}
  const posts: PendingPost[] = []
  vi.stubGlobal('fetch',vi.fn(async (input:string,options?:RequestInit) => {
    const agent = input.includes('codex-worker-2') ? 'codex-worker-2' : 'codex-worker-1'
    if (options?.method === 'POST') return new Promise<Response>((resolve,reject) => posts.push({agent,
      authorization:new Headers(options.headers).get('Authorization'),body:JSON.parse(options.body as string),
      succeed:()=>resolve(Response.json({})),fail:()=>reject(new Error('Uncertain control delivery'))}))
    const response = await originalFetch(input,options)
    if (input.endsWith('/stream')) feeds.at(-1)!.snapshot({turns:states[agent]})
    return response
  }))
  return {posts,update:async (turns:StreamSnapshot['turns']) => {
    const feed=feeds.at(-1)!;states[feed.agent]=turns;await snapshot(feed,{turns})
  }}
}
const answerInput = () => screen.getByRole('textbox',{name:'Answer to assistant'}) as HTMLTextAreaElement
const typeAnswer = (text:string) => fireEvent.change(answerInput(),{target:{value:text}})

it('keeps question drafts by account, worker, turn and prompt through pane switches, pruning resolved and terminal prompts', async()=>{
  const fixture=controlFixture()
  const view=render(<AssistantSessions token="one" onBack={()=>{}}/>)
  await waitForReady();typeAnswer('Worker one')
  await selectWorker(2);expect(answerInput().value).toBe('');typeAnswer('Worker two')
  fireEvent.click(screen.getByRole('button',{name:/Work & tasks/}))
  fireEvent.click(screen.getByRole('button',{name:'Chat'}));expect(answerInput().value).toBe('Worker two')
  await selectWorker(1);expect(answerInput().value).toBe('Worker one')
  await fixture.update([questionTurn(),questionTurn('later-turn')])
  const inputs=['question-turn','later-turn'].map(id=>document.querySelector(`[data-turn-id="${id}"] textarea`) as HTMLTextAreaElement)
  expect(inputs.map(input=>input.value)).toEqual(['Worker one',''])
  fireEvent.change(inputs[1],{target:{value:'Later turn'}})
  await fixture.update([questionTurn('later-turn')]);expect(answerInput().value).toBe('Later turn')
  await fixture.update([questionTurn()]);expect(answerInput().value).toBe('')
  typeAnswer('Old prompt');await fixture.update([questionTurn('question-turn','new-prompt')]);expect(answerInput().value).toBe('')
  await fixture.update([questionTurn()]);expect(answerInput().value).toBe('')
  typeAnswer('Terminal draft')
  const terminal=questionTurn();terminal.state.status='completed'
  await fixture.update([terminal]);expect(screen.queryByRole('textbox',{name:'Answer to assistant'})).toBeNull()
  await fixture.update([questionTurn()]);expect(answerInput().value).toBe('')
  await selectWorker(2);expect(answerInput().value).toBe('Worker two')
  view.rerender(<AssistantSessions token="two" onBack={()=>{}}/>);await waitForReady()
  await selectWorker(2);expect(answerInput().value).toBe('');expect(fixture.posts).toHaveLength(0)
  console.log('Verified: question drafts survive navigation, isolate reused identities, prune stale prompts, and clear on account change without submitting.')
})

it.each(['answer','approve','decline','stop'])('retries uncertain %s only on explicit clicks with the same ID, guarding double clicks and clearing successful identities', async action=>{
  const fixture=controlFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  const turn=questionTurn()
  if(action==='approve'||action==='decline') {
    await fixture.update([{...turn,state:{...turn.state,items:[{...turn.state.items[0],kind:'approval'}]}}])
  }
  if(action==='answer')typeAnswer('Keep answer')
  const name={answer:'Send answer',approve:'Approve once',decline:'Decline',stop:'Stop assistant'}[action]!
  const click=()=>fireEvent.click(screen.getByRole('button',{name}))
  act(()=>{click();click();click()});expect(fixture.posts).toHaveLength(1)
  await selectWorker(2);typeAnswer('Other answer');fireEvent.click(screen.getByRole('button',{name:'Send answer'}))
  expect(fixture.posts[1].body.requestId).not.toBe(fixture.posts[0].body.requestId)
  await settle(fixture.posts[0],'failure');expect(answerInput().value).toBe('Other answer')
  expect(screen.queryByRole('alert')).toBeNull()
  await selectWorker(1);expect(fixture.posts).toHaveLength(2)
  if(action==='answer')expect(answerInput().value).toBe('Keep answer')
  click();expect(fixture.posts[2].body).toEqual(fixture.posts[0].body)
  await settle(fixture.posts[1],'success')
  expect((screen.getByRole('button',{name}) as HTMLButtonElement).disabled).toBe(true)
  await settle(fixture.posts[2],'success')
  expect((screen.getByRole('button',{name:'Stop assistant'}) as HTMLButtonElement).disabled).toBe(false)
  if(action==='answer'){expect(answerInput().value).toBe('');typeAnswer('Keep answer')}
  click();expect(fixture.posts[3].body.requestId).not.toBe(fixture.posts[0].body.requestId)
  await settle(fixture.posts[3],'success')
  console.log('Verified: '+action+' locks synchronously, isolates workers, retries explicitly with the same identity, and releases Stop after success.')
})

it('uses fresh control IDs after answer edits, action changes, prompt changes and reused prompts in new turns', async()=>{
  const {posts,update}=controlFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  const answer=()=>fireEvent.click(screen.getByRole('button',{name:'Send answer'}))
  typeAnswer('Original');answer();await settle(posts[0],'failure')
  typeAnswer('Edited');typeAnswer('Original');answer();await settle(posts[1],'failure')
  expect(posts[1].body.requestId).not.toBe(posts[0].body.requestId)
  fireEvent.click(screen.getByRole('button',{name:'Stop assistant'}));await settle(posts[2],'failure')
  answer();await settle(posts[3],'failure');expect(posts[3].body.requestId).not.toBe(posts[1].body.requestId)
  await update([questionTurn('question-turn','changed-prompt')]);typeAnswer('Original');answer();await settle(posts[4],'failure')
  await update([questionTurn('new-turn','changed-prompt')]);typeAnswer('Original');answer();await settle(posts[5],'failure')
  expect(new Set(posts.map(post=>post.body.requestId)).size).toBe(6)
  console.log('Verified: edited answers (including reverted edits), changed actions and new prompt/turn contexts never reuse an uncertain control ID.')
})

it.each(['success','failure'] as const)('preserves edits during an answer request and ignores old-account control %s', async outcome=>{
  const {posts}=controlFixture()
  const view=render(<AssistantSessions token="one" onBack={()=>{}}/>);await waitForReady()
  typeAnswer('Original');fireEvent.click(screen.getByRole('button',{name:'Send answer'}))
  typeAnswer('Edited');typeAnswer('Original');await settle(posts[0],outcome)
  expect(answerInput().value).toBe('Original')
  fireEvent.click(screen.getByRole('button',{name:'Send answer'}))
  expect(posts[1].body.requestId).not.toBe(posts[0].body.requestId)
  view.rerender(<AssistantSessions token="two" onBack={()=>{}}/>);await waitForReady()
  typeAnswer('New account');await settle(posts[1],outcome)
  expect(answerInput().value).toBe('New account');expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Send answer'}))
  expect(posts[2].authorization).toBe('Bearer two')
  expect(posts[2].body.requestId).not.toBe(posts[1].body.requestId)
  await settle(posts[2],'success')
  console.log('Verified: pending answer responses preserve subsequent edits and cannot affect a different account.')
})
function scrollFixture() {
  const region=screen.getByRole('region',{name:'Assistant conversation'})
  let top=0,height=1500
  const writes=vi.fn((value:number)=>{top=Math.max(0,Math.min(value,height-300))})
  Object.defineProperties(region,{
    scrollTop:{configurable:true,get:()=>top,set:writes},
    scrollHeight:{configurable:true,get:()=>height},
    clientHeight:{configurable:true,get:()=>300},
  })
  return {region,writes,get top(){return top},resize:(value:number)=>{height=value},
    scroll:(value:number)=>{top=value;fireEvent.scroll(region)},
    resetLayout:()=>{top=0}}
}

it('does not yank a scrolled-up reader; jump restores following without repeat scrolls for identical snapshots', async()=>{
  const feeds=streamingFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  const view=scrollFixture()
  typeDraft('Keep this draft')
  await snapshot(feeds[0],{turns:[transcriptTurn('First update')]})
  expect(view.top).toBe(1200)
  view.writes.mockClear()
  await snapshot(feeds[0])
  await snapshot(feeds[0],{model:'different metadata'})
  expect(view.writes).not.toHaveBeenCalled()
  view.scroll(120)
  const jump=screen.getByRole('button',{name:'Jump to latest'})
  expect(jump.getAttribute('aria-controls')).toBe(view.region.id)
  expect(view.region.tabIndex).toBe(0)
  await snapshot(feeds[0],{turns:[transcriptTurn('Second update')]})
  expect(view.top).toBe(120)
  expect(view.writes).not.toHaveBeenCalled()
  jump.focus()
  expect(document.activeElement).toBe(jump)
  fireEvent.click(jump)
  expect(view.top).toBe(1200)
  expect(document.activeElement).toBe(view.region)
  expect(screen.queryByRole('button',{name:'Jump to latest'})).toBeNull()
  view.resize(1800)
  await snapshot(feeds[0],{turns:[transcriptTurn('Third update')]})
  expect(view.top).toBe(1500)
  view.scroll(1490)
  view.writes.mockClear()
  await snapshot(feeds[0],{turns:[transcriptTurn('Update while reading just above the bottom')]})
  expect(view.top).toBe(1490)
  expect(view.writes).not.toHaveBeenCalled()
  expect(screen.getByRole('button',{name:'Jump to latest'})).toBeTruthy()
  expect(composer().value).toBe('Keep this draft')
  console.log('Verified: paused readers keep position, accessible jump restores following, and identical/metadata-only snapshots do not scroll.')
})

it('restores hidden Chat deliberately: followers catch up and paused readers retain their position', async()=>{
  const feeds=streamingFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  const view=scrollFixture()
  await snapshot(feeds[0],{turns:[transcriptTurn('Visible update')]})
  typeDraft('Draft across panes')
  fireEvent.click(screen.getByRole('button',{name:/Work & tasks/}))
  view.resize(0);view.resetLayout();view.scroll(0);view.writes.mockClear()
  await snapshot(feeds[0],{turns:[transcriptTurn('Hidden update')]})
  expect(view.writes).not.toHaveBeenCalled()
  view.resize(2100)
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  expect(view.top).toBe(1800)
  expect(screen.queryByRole('button',{name:'Jump to latest'})).toBeNull()
  view.scroll(160)
  fireEvent.click(screen.getByRole('button',{name:/Work & tasks/}))
  view.resize(0);view.resetLayout();view.scroll(0);view.writes.mockClear()
  await snapshot(feeds[0],{turns:[transcriptTurn('Another hidden update')]})
  expect(view.writes).not.toHaveBeenCalled()
  view.resize(2400)
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  expect(view.top).toBe(160)
  expect(screen.getByRole('button',{name:'Jump to latest'})).toBeTruthy()
  expect(composer().value).toBe('Draft across panes')
  view.writes.mockClear()
  await snapshot(feeds[0])
  expect(view.writes).not.toHaveBeenCalled()
  console.log('Verified: hidden panes never consume layout/scroll state; returning followers catch up and paused readers retain position.')
})

it('opens a switched worker at latest without inheriting another worker\'s paused state or losing drafts', async()=>{
  const feeds=streamingFixture()
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitForReady()
  const view=scrollFixture()
  typeDraft('Worker one')
  view.scroll(100)
  expect(screen.getByRole('button',{name:'Jump to latest'})).toBeTruthy()
  await selectWorker(2)
  expect(view.top).toBe(1200)
  expect(screen.queryByRole('button',{name:'Jump to latest'})).toBeNull()
  typeDraft('Worker two')
  view.scroll(200)
  fireEvent.click(screen.getByRole('button',{name:/Work & tasks/}))
  view.writes.mockClear()
  await selectWorker(1)
  expect(feeds.at(-1)?.agent).toBe('codex-worker-1')
  expect(view.writes).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  expect(view.top).toBe(1200)
  expect(screen.queryByRole('button',{name:'Jump to latest'})).toBeNull()
  expect(composer().value).toBe('Worker one')
  console.log('Verified: worker switches start at latest, including switches while hidden; draft ownership is unchanged.')
})

it('distinguishes initial connection, offline host, disconnected account and readiness without enabling approvals early', async()=>{
  const feeds=streamingFixture({hold:true})
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitFor(()=>expect(feeds).toHaveLength(1))
  const status=()=>screen.getByRole('status',{name:'Assistant connection'}).textContent
  expect(status()).toContain('Connecting')
  typeDraft('Draft while connecting')
  expect(sendButton().disabled).toBe(true)
  expect(screen.getByText(/prepare a draft while you wait/)).toBeTruthy()
  await snapshot(feeds[0],{online:false})
  expect(status()).toContain('Host offline')
  expect(sendButton().disabled).toBe(true)
  expect(screen.getByText(/Ask its operator to start or reconnect/)).toBeTruthy()
  await snapshot(feeds[0],{online:true,connected:false})
  expect(status()).toContain('Sign-in needed')
  expect(sendButton().disabled).toBe(true)
  expect(screen.getByText(/account needs sign-in/)).toBeTruthy()
  const waiting={...transcriptTurn('Approval requested'),state:{status:'waiting',items:[{id:'approval',kind:'approval' as const,text:'Allow fixture action?'}]}}
  await snapshot(feeds[0],{turns:[waiting]})
  expect((screen.getByRole('button',{name:'Approve once'}) as HTMLButtonElement).disabled).toBe(true)
  expect((screen.getByRole('button',{name:'Decline'}) as HTMLButtonElement).disabled).toBe(true)
  await snapshot(feeds[0],{connected:true})
  expect(status()).toContain('Ready')
  expect((screen.getByRole('button',{name:'Approve once'}) as HTMLButtonElement).disabled).toBe(false)
  expect((screen.getByRole('button',{name:'Decline'}) as HTMLButtonElement).disabled).toBe(false)
  expect(screen.queryByText(/account needs sign-in/)).toBeNull()
  expect(composer().value).toBe('Draft while connecting')
  console.log('Verified: a working stream does not imply host/account readiness; explanatory states and approval gating recover accurately.')
})

it('explains read-only authorization even when the host and account are connected', async()=>{
  const feeds=streamingFixture({permission:false})
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitFor(()=>expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Read-only'))
  typeDraft('Cannot send')
  expect(sendButton().disabled).toBe(true)
  expect(screen.getByText(/Ask the board owner to check/)).toBeTruthy()
  await snapshot(feeds[0])
  expect(sendButton().disabled).toBe(true)
  console.log('Verified: connected read-only conversations explain permission limits without changing authorization.')
})

it.each(['end','fail'] as const)('shows reconnecting after stream %s and clears stale errors when a new snapshot arrives', async outcome=>{
  const feeds=streamingFixture({hold:true})
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitFor(()=>expect(feeds).toHaveLength(1))
  await snapshot(feeds[0])
  await waitForReady()
  typeDraft('Kept during reconnect')
  await act(async()=>feeds[0][outcome]())
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Reconnecting')
  expect(screen.getByText(/Reconnecting automatically; sending is paused/)).toBeTruthy()
  expect(sendButton().disabled).toBe(true)
  expect(document.body.textContent).not.toContain('private-fixture-secret')
  if(outcome==='fail')expect(screen.getByRole('alert').textContent).toContain('Could not receive')
  await waitFor(()=>expect(feeds).toHaveLength(2),{timeout:3500})
  expect(sendButton().disabled).toBe(true)
  await snapshot(feeds[1])
  await waitForReady()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText(/sending is paused/)).toBeNull()
  expect(sendButton().disabled).toBe(false)
  expect(composer().value).toBe('Kept during reconnect')
  console.log('Verified: '+outcome+' triggers truthful reconnecting feedback; a fresh snapshot clears stale errors without losing drafts.')
})

it.each(['failure','success'] as const)('serializes slow roster %s through body decoding and restores availability on the next poll', async outcome=>{
  const feeds=streamingFixture()
  const fixtureFetch=globalThis.fetch
  let reads=0
  let finish!: () => void
  vi.stubGlobal('fetch',vi.fn((input:string,options?:RequestInit)=>{
    if(input==='/api/v1/assistant-sessions') {
      reads++
      if(reads===2) {
        // Headers have arrived, but availability is still unresolved until the body settles.
        return Promise.resolve(new Response(new ReadableStream({start(controller){
          finish=()=>{
            if(outcome==='failure')controller.error(new Error('delayed private roster failure'))
            else {
              controller.enqueue(new TextEncoder().encode(JSON.stringify({items:[
                {agentId:'codex-worker-1',workspace:'fixture',model:'fixture',online:true,connected:true,canSend:false},
              ]})))
              controller.close()
            }
          }
        }})))
      }
    }
    return fixtureFetch(input,options)
  }))
  vi.useFakeTimers()
  await act(async()=>{render(<AssistantSessions token="fixture" onBack={()=>{}}/>)})
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Ready')
  typeDraft('Keep through availability refresh')
  await act(async()=>{await vi.advanceTimersByTimeAsync(10000)})
  expect(reads).toBe(2)
  expect(sendButton().disabled).toBe(false)
  await act(async()=>{await vi.advanceTimersByTimeAsync(30000)})
  expect(reads).toBe(2)
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async()=>finish())
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Read-only')
  expect(sendButton().disabled).toBe(true)
  if(outcome==='failure')expect(screen.getByRole('alert').textContent).toContain('Could not refresh assistant availability')
  expect(document.body.textContent).not.toContain('delayed private roster failure')
  // The lock must release on both success and failure; the next poll is now authoritative.
  await act(async()=>{await vi.advanceTimersByTimeAsync(10000)})
  expect(reads).toBe(3)
  expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Ready')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(sendButton().disabled).toBe(false)
  expect(composer().value).toBe('Keep through availability refresh')
  const waiting={...transcriptTurn('Approval requested'),state:{status:'waiting',items:[{id:'approval',kind:'approval' as const,text:'Fixture approval'}]}}
  await snapshot(feeds[0],{turns:[waiting]})
  await act(async()=>{await vi.advanceTimersByTimeAsync(20000)})
  expect(reads).toBe(5)
  expect(screen.queryByRole('alert')).toBeNull()
  expect((screen.getByRole('button',{name:'Stop assistant'}) as HTMLButtonElement).disabled).toBe(false)
  expect((screen.getByRole('button',{name:'Approve once'}) as HTMLButtonElement).disabled).toBe(false)
  expect((screen.getByRole('button',{name:'Decline'}) as HTMLButtonElement).disabled).toBe(false)
  console.log('Verified: slow roster '+outcome+' cannot overlap newer polls; recovery keeps sending/Stop/approval enabled and preserves drafts.')
})

const historyTurn=(n:number)=>({...transcriptTurn('Reply '+n),id:'turn-'+String(n).padStart(3,'0'),prompt:'Question '+n,createdAt:new Date(Date.UTC(2030,0,1,0,0,n)).toISOString()})
const historyRange=(a:number,b:number)=>Array.from({length:b-a+1},(_,i)=>historyTurn(a+i))
function historyFixture() {
  const feeds=streamingFixture({hold:true}), original=globalThis.fetch
  const requests:{url:string;signal?:AbortSignal|null;raw:(value:unknown)=>void;finish:(items:ReturnType<typeof historyTurn>[],hasMore?:boolean)=>void;fail:()=>void}[]=[]
  vi.stubGlobal('fetch',vi.fn((input:string,options?:RequestInit)=>{
    if(input.includes('/history?'))return new Promise<Response>(resolve=>requests.push({url:input,signal:options?.signal,
      raw:value=>resolve(Response.json(value)),
      finish:(items,hasMore=false)=>resolve(Response.json({agentId:'codex-worker-1',items,hasMore,nextBeforeTurnId:hasMore?items[0].id:null})),
      fail:()=>resolve(Response.json({title:'private failure'},{status:500}))}))
    return original(input,options)
  }))
  return {feeds,requests}
}
async function openHistory(f:ReturnType<typeof historyFixture>,turns=historyRange(51,100)) {
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>)
  await waitFor(()=>expect(f.feeds).toHaveLength(1));await snapshot(f.feeds[0],{turns})
}
const older=()=>screen.getByRole('button',{name:'Load older messages'})
const rows=()=>[...document.querySelectorAll<HTMLElement>('[data-turn-id]')]
it('retains over fifty turns through rolling live updates and serializes explicit paging',async()=>{
 const f=historyFixture();await openHistory(f);await snapshot(f.feeds[0],{turns:historyRange(52,101)})
 const b=older();fireEvent.click(b);fireEvent.click(b);expect(f.requests).toHaveLength(1)
 expect(f.requests[0].url).toContain('beforeTurnId=turn-051')
 await act(async()=>f.requests[0].finish(historyRange(1,50)))
 expect(rows().map(r=>r.dataset.turnId)).toEqual(historyRange(1,101).map(t=>t.id))
 expect(screen.getByText('Beginning of conversation')).toBeTruthy()
 console.log('Verified: explicit history retains 101 ordered unique turns across live churn with synchronous loading lock.')
})
it('refreshes stale outage rows without replacing live updates received during paging',async()=>{
 const f=historyFixture(),initial=historyRange(1,50);initial[49].state.status='running';await openHistory(f,initial)
 await snapshot(f.feeds[0],{turns:historyRange(51,100)});expect(screen.getByText('Saved status: Working')).toBeTruthy();fireEvent.click(older())
 const old=historyRange(1,50);old[49].state.items[0].text='Recovered completion'
 const live=historyTurn(49);live.state.items[0].text='Newest revision';await snapshot(f.feeds[0],{turns:[live]})
 await act(async()=>f.requests[0].finish(old))
 expect(screen.getByText('Recovered completion')).toBeTruthy();expect(screen.getByText('Newest revision')).toBeTruthy();expect(rows()).toHaveLength(100)
 console.log('Verified: history refreshes stale cached statuses while newer live revisions win.')
})
it('exposes history after an empty snapshot misses fifty turns and retains rows and cursor on retry',async()=>{
 const f=historyFixture();await openHistory(f,[]);await snapshot(f.feeds[0],{turns:historyRange(51,100)})
 fireEvent.click(older());await act(async()=>f.requests[0].fail());expect(rows()).toHaveLength(50)
 expect(document.body.textContent).not.toContain('private failure');fireEvent.click(screen.getByRole('button',{name:'Retry older messages'}))
 expect(f.requests[1].url).toBe(f.requests[0].url);await act(async()=>f.requests[1].finish(historyRange(1,50)));expect(rows()).toHaveLength(100)
 console.log('Verified: empty-to-full gaps expose history and failed reads keep rows and retry the same cursor.')
})
it('searches loaded prompt and reply text without hiding live controls or activating historical approvals',async()=>{
 const f=historyFixture(),live=historyRange(51,100);live[49].state={status:'waiting',items:[{id:'approval',kind:'approval',text:'Live approval'}]};await openHistory(f,live)
 fireEvent.change(screen.getByRole('searchbox',{name:'Search loaded messages'}),{target:{value:'needle'}});expect(f.requests).toHaveLength(0);fireEvent.click(older())
 const old=historyRange(1,50);old[0].prompt='Needle prompt';old[1].state.items[0].text='Needle reply';old[2].state={status:'waiting',items:[{id:'old',kind:'approval',text:'needle approval'}]}
 await act(async()=>f.requests[0].finish(old));expect(screen.getAllByRole('button',{name:'Approve once'})).toHaveLength(1);expect(screen.getByText('Saved status: Waiting for you')).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Next match'}));expect(document.activeElement?.getAttribute('data-turn-id')).toBe('turn-001')
 fireEvent.click(screen.getByRole('button',{name:'Next match'}));expect(document.activeElement?.getAttribute('data-turn-id')).toBe('turn-002')
 expect(screen.getByRole('button',{name:'Approve once'})).toBeTruthy()
 console.log('Verified: loaded-only prompt/reply search navigates matches and preserves live-only approval controls.')
})
it('ignores delayed history across worker switches',async()=>{
 const f=historyFixture();await openHistory(f);fireEvent.click(older());fireEvent.click(screen.getByRole('button',{name:/codex-worker-2/}))
 await waitFor(()=>expect(f.feeds).toHaveLength(2));await snapshot(f.feeds[1],{turns:[historyTurn(200)]});expect(f.requests[0].signal?.aborted).toBe(true)
 await act(async()=>f.requests[0].finish(historyRange(1,50)));expect(rows().map(r=>r.dataset.turnId)).toEqual(['turn-200'])
 console.log('Verified: worker switches abort history requests and ignore late delivery.')
})
it('preserves microseconds before UUID ordering for paginated turns',async()=>{
 const f=historyFixture();await openHistory(f);fireEvent.click(older())
 const a={...historyTurn(1),id:'z',createdAt:'2030-01-01T00:00:00.000001Z'},b={...historyTurn(2),id:'a',createdAt:'2030-01-01T00:00:00.000002Z'},c={...historyTurn(3),id:'b',createdAt:'2030-01-01T00:00:00.000002Z'}
 await act(async()=>f.requests[0].finish([a,b,c]));expect(rows().slice(0,3).map(r=>r.dataset.turnId)).toEqual(['z','a','b'])
 console.log('Verified: page order preserves microseconds and deterministic equal-time ID ties.')
})

it('keeps the visible turn anchored when older rows prepend',async()=>{
 const f=historyFixture();await openHistory(f);const view=scrollFixture();view.scroll(120)
 const row=rows()[0];vi.spyOn(row,'getBoundingClientRect').mockImplementation(()=>({top:rows().length>50?400:100,bottom:rows().length>50?450:150} as DOMRect))
 fireEvent.click(older());await act(async()=>f.requests[0].finish(historyRange(1,50)))
 expect(view.top).toBe(420);expect(screen.getByRole('button',{name:'Jump to latest'})).toBeTruthy()
 console.log('Verified: prepending history preserves the visible turn pixel offset without enabling follow.')
})
it('does not leave a stale anchor after an empty page or override a later jump to latest',async()=>{
 const f=historyFixture();await openHistory(f);const view=scrollFixture();view.scroll(120);fireEvent.click(older())
 await act(async()=>f.requests[0].finish([]));fireEvent.click(screen.getByRole('button',{name:'Jump to latest'}));view.resize(1800)
 await snapshot(f.feeds[0],{turns:historyRange(52,101)});expect(view.top).toBe(1500)
 console.log('Verified: no-op history pages cannot defer stale anchors into later live updates.')
})
it('discards account history and search and ignores a previous account response',async()=>{
 const f=historyFixture();const ui=render(<AssistantSessions token="first" onBack={()=>{}}/>);await waitFor(()=>expect(f.feeds).toHaveLength(1));await snapshot(f.feeds[0],{turns:historyRange(51,100)})
 fireEvent.change(screen.getByRole('searchbox',{name:'Search loaded messages'}),{target:{value:'Question'}});fireEvent.click(older())
 ui.rerender(<AssistantSessions token="second" onBack={()=>{}}/>);await waitFor(()=>expect(f.feeds).toHaveLength(2));await snapshot(f.feeds[1],{turns:[historyTurn(200)]})
 await act(async()=>f.requests[0].finish(historyRange(1,50)))
 expect(rows().map(r=>r.dataset.turnId)).toEqual(['turn-200']);expect((screen.getByRole('searchbox',{name:'Search loaded messages'}) as HTMLInputElement).value).toBe('')
 console.log('Verified: account changes discard search/history and fence late responses.')
})
it('advances page cursors only on valid older pages and keeps loaded rows on a non-advancing response',async()=>{
 const f=historyFixture();await openHistory(f,historyRange(101,150));fireEvent.click(older())
 await act(async()=>f.requests[0].finish(historyRange(51,100),true));expect(rows()).toHaveLength(100);fireEvent.click(older())
 expect(f.requests[1].url).toContain('beforeTurnId=turn-051');await act(async()=>f.requests[1].finish(historyRange(51,100),true))
 expect(rows()).toHaveLength(100);expect(screen.getByRole('button',{name:'Retry older messages'})).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Retry older messages'}));expect(f.requests[2].url).toBe(f.requests[1].url)
 await act(async()=>f.requests[2].finish(historyRange(1,50)));expect(rows()).toHaveLength(150)
 console.log('Verified: cursor advancement is bounded to valid older pages and invalid responses preserve all loaded rows for retry.')
})
it.each(['wrong agent','duplicates','unsorted','oversized','cursor mismatch'] as const)('rejects %s history without changing rows or cursor',async invalid=>{
 const f=historyFixture();await openHistory(f);fireEvent.click(older())
 const page={agentId:'codex-worker-1',items:historyRange(1,50),hasMore:true,nextBeforeTurnId:'turn-001'}
 if(invalid==='wrong agent')page.agentId='codex-worker-2'
 if(invalid==='duplicates')page.items[1]=page.items[0]
 if(invalid==='unsorted')page.items.reverse()
 if(invalid==='oversized')page.items=historyRange(1,51)
 if(invalid==='cursor mismatch')page.nextBeforeTurnId='turn-002'
 await act(async()=>f.requests[0].raw(page));expect(rows().map(r=>r.dataset.turnId)).toEqual(historyRange(51,100).map(t=>t.id))
 expect(screen.queryByRole('button',{name:'Approve once'})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Retry older messages'}));expect(f.requests[1].url).toBe(f.requests[0].url)
 console.log('Verified: '+invalid+' history is rejected atomically while loaded rows and retry cursor remain intact.')
})

function ruleTurn(rule:unknown=['git','status']) {
  const turn=questionTurn()
  return {...turn,state:{status:'waiting',items:[{id:'rule-item',kind:'approval' as const,text:'Run git status',promptId:'rule-prompt',execpolicyAmendment:rule}]}}
}
function openRule() {fireEvent.click(screen.getByRole('button',{name:'Remember this command rule'}))}
function saveRule() {fireEvent.click(screen.getByRole('button',{name:'Approve and save rule'}))}
it('requires explicit command rule confirmation and retries only the exact echoed payload',async()=>{
  const f=controlFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  const rule=['git','-C','a b','status'];await f.update([ruleTurn(rule)]);openRule()
  expect(f.posts).toHaveLength(0)
  expect(screen.getByLabelText('Exact command prefix').textContent).toBe(JSON.stringify(rule))
  expect(screen.getByText(/across sessions and restarts/).textContent).toContain('including other workspaces')
  expect(screen.getByText(/Board permission changes/).textContent).toContain('remove the saved rule')
  fireEvent.click(screen.getByRole('button',{name:'Cancel rule'}));expect(f.posts).toHaveLength(0)
  openRule();const old=screen.getByRole('button',{name:'Approve and save rule'});act(()=>{fireEvent.click(old);fireEvent.click(old)})
  expect(f.posts).toHaveLength(1);expect(f.posts[0].body).toMatchObject({action:'approveRule',execpolicyAmendment:rule,promptId:'rule-prompt'})
  await settle(f.posts[0],'failure');openRule();saveRule();expect(f.posts[1].body).toEqual(f.posts[0].body)
  await settle(f.posts[1],'failure');await f.update([ruleTurn(['git','diff'])]);openRule();saveRule()
  expect(f.posts[2].body.requestId).not.toBe(f.posts[0].body.requestId)
  expect(f.posts[2].body.execpolicyAmendment).toEqual(['git','diff']);await settle(f.posts[2],'success')
  expect(screen.getByText('Command approval and rule save requested. Waiting for the assistant to confirm.')).toBeTruthy()
  console.log('Verified: remembering requires an explicit exact-prefix confirmation and only identical retries reuse the control ID.')
})
it.each([undefined,null,[],[' '],['x'.repeat(1025)],Array(33).fill('x'),Array(9).fill('x'.repeat(1024)),['git',1],{}])('hides malformed or absent command rule %j while keeping once and decline',async rule=>{
  const f=controlFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  const turn=ruleTurn(rule);turn.state.items[0].execpolicyAmendment=rule
  await f.update([turn]);expect(screen.queryByRole('button',{name:'Remember this command rule'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Approve once'}));expect(f.posts[0].body.action).toBe('approve')
  expect(f.posts[0].body).not.toHaveProperty('execpolicyAmendment');await settle(f.posts[0],'success')
  expect(screen.getByRole('button',{name:'Decline'})).toBeTruthy()
  console.log('Verified: absent or malformed rules retain one-time approval without offering persistent access.')
})
it.each(['rule','text','item','prompt','turn','terminal','worker','account'] as const)('invalidates command rule confirmation after %s changes without granting',async change=>{
  const f=controlFixture();const view=render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  await f.update([ruleTurn()]);openRule();const stale=screen.getByRole('button',{name:'Approve and save rule'})
  const staleClick=Object.entries(stale).find(([key])=>key.startsWith('__reactProps$'))?.[1].onClick as ()=>void
  const next=ruleTurn()
  if(change==='rule')next.state.items[0].execpolicyAmendment=['git','diff']
  if(change==='text')next.state.items[0].text='Changed request'
  if(change==='item')next.state.items[0].id='another'
  if(change==='prompt')next.state.items[0].promptId='another'
  if(change==='turn')next.id='another'
  if(change==='terminal')next.state.status='completed'
  if(change==='worker')await selectWorker(2)
  else if(change==='account'){view.rerender(<AssistantSessions token="other-account" onBack={()=>{}}/>);await waitForReady()}
  else await f.update([next])
  act(()=>staleClick());expect(f.posts).toHaveLength(0)
  expect(screen.queryByRole('button',{name:'Approve and save rule'})).toBeNull()
  console.log('Verified: '+change+' invalidates pending rule confirmation without a control submission.')
})
it('hides command rules in read-only sessions and after stream permission loss',async()=>{
  const feeds=streamingFixture({permission:false});render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await screen.findByText('Initial reply')
  await snapshot(feeds.at(-1)!,{turns:[ruleTurn()]})
  expect(screen.queryByRole('button',{name:'Remember this command rule'})).toBeNull()
  cleanup()
  const writable=streamingFixture();render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady()
  await snapshot(writable.at(-1)!,{turns:[ruleTurn()]});openRule()
  const stale=screen.getByRole('button',{name:'Approve and save rule'})
  await snapshot(writable.at(-1)!,{turns:[ruleTurn()],connected:false})
  fireEvent.click(stale);expect(screen.queryByRole('button',{name:'Approve and save rule'})).toBeNull()
  expect(screen.queryByRole('button',{name:'Remember this command rule'})).toBeNull()
  console.log('Verified: read-only and disconnected sessions cannot confirm persistent command rules.')
})

it('revoking roster permission invalidates an already-open command rule confirmation',async()=>{
  const interval=vi.spyOn(window,'setInterval')
  const f=controlFixture(),original=fetch;let revoked=false
  vi.stubGlobal('fetch',vi.fn(async(input:string,options?:RequestInit)=>{
    const response=await original(input,options)
    if(revoked && input==='/api/v1/assistant-sessions') {
      const roster=await response.json();return Response.json({...roster,items:roster.items.map((worker:Record<string,unknown>)=>({...worker,canSend:false}))})
    }
    return response
  }))
  render(<AssistantSessions token="fixture" onBack={()=>{}}/>);await waitForReady();await f.update([ruleTurn()]);openRule()
  const button=screen.getByRole('button',{name:'Approve and save rule'})
  const staleClick=Object.entries(button).find(([key])=>key.startsWith('__reactProps$'))?.[1].onClick as ()=>void
  revoked=true
  const poll=interval.mock.calls.find(([,delay])=>delay===10000)![0] as ()=>void
  await act(async()=>poll());await waitFor(()=>expect(screen.getByRole('status',{name:'Assistant connection'}).textContent).toContain('Read-only'))
  act(()=>staleClick());expect(f.posts).toHaveLength(0)
  expect(screen.queryByRole('button',{name:'Remember this command rule'})).toBeNull()
  expect(screen.queryByRole('button',{name:'Approve and save rule'})).toBeNull()
  console.log('Verified: roster permission revocation invalidates even a captured stale confirmation handler.')
})
