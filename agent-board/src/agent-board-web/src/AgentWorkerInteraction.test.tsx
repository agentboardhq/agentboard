import { workerHubChanged, WorkerHubSource } from './workerHub'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { AgentWorkerInteraction, localViewerHref, workerDeliveryReceipt } from './AgentWorkerInteraction'
import type { Api, Message } from './api'
afterEach(cleanup)
afterEach(() => vi.useRealTimers())

test('worker receipts require the verified author and exact structured reply chain, never body text', () => {
 const sent = {id: 100, recipient:'worker', channel:'engineering', replyTo:90} as Message
 const receipt: Message = {id:101, sender:'worker', recipient:null, clientMessageId:'receipt-1', createdAt:'2026-11-08T00:00:00Z', resolvedAt:null, resolvedBy:null, principal:'agent:worker', channel:'engineering', replyTo:100, kind:'update', body:'Cancellation confirmed', meta:{workerControlReceipt:{version:1,runId:'run',taskId:42,messageId:100,targetMessageId:90,state:'steering-accepted'}}}
 expect(workerDeliveryReceipt(sent,[receipt],'worker')).toEqual({state:'steering-accepted',receiptId:101})
 for (const change of [{principal:'operator'}, {channel:'elsewhere'}, {replyTo:99}, {meta:null}, {id:99}, {kind:'message'}]) {
  expect(workerDeliveryReceipt(sent,[{...receipt,...change}],'worker')).toBeNull()
 }
 for (const change of [{version:2}, {messageId:99}, {targetMessageId:89}, {runId:''}, {taskId:0}, {state:'cancellation-confirmed'}, {state:'__proto__'}]) {
  expect(workerDeliveryReceipt(sent,[{...receipt,meta:{workerControlReceipt:{...receipt.meta!.workerControlReceipt as object,...change}}}],'worker')).toBeNull()
 }
 expect(workerDeliveryReceipt({...sent,recipient:'other'},[receipt],'worker')).toBeNull()
 console.log('Verified: delivery presentation uses an exact authenticated worker claim, not prose, copied labels or HTTP success.')
})

test('structured stop control selects the exact channel and target without automatic posting', async () => {
 const writes: Record<string,unknown>[] = []
 const api=vi.fn(async(path:string, options?:RequestInit)=>{
  if(path==='/channels')return [{name:'engineering'}]
  if(path==='/whoami')return {humanName:'Human'}
  if(path.startsWith('/messages?'))return {items:[],hasOlder:false}
  writes.push(JSON.parse(String(options?.body)));return {id:42}
 }) as Api
 const request={messageId:77,channel:'engineering',body:'/stop #123',taskId:123,mode:'clarification',sequence:1}
 const view=render(<AgentWorkerInteraction api={api} agentId="worker" controlRequest={request}/> )
 await screen.findByRole('option',{name:'engineering'})
 expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('')
 expect(writes).toHaveLength(0)
 view.rerender(<AgentWorkerInteraction api={api} agentId="worker" controlRequest={{...request,messageId:88,sequence:2}}/> )
 await screen.findByText(/Finish or clear the current draft/)
 fireEvent.click(screen.getByRole('button',{name:'Stop task'}))
 await screen.findByText(/Posted to board · worker delivery unconfirmed/)
 expect(writes[0]).toMatchObject({replyTo:77,channel:'engineering',recipient:'worker',body:'/stop #123'})
 console.log('Verified: structured controls prepare exact replies, never auto-post or overwrite an existing draft.')
})
test('conversation shows verified worker replies and pages past unrelated messages', async () => {
  const api=vi.fn(async(path:string)=>{
    if(path==='/channels')return [{name:'engineering'}]
    if(path==='/whoami')return {agentId:null,humanName:'Human'}
    return {items:[
      {id:10,sender:'worker',principal:'agent:impostor',body:'spoofed reply'},
      {id:11,sender:'worker',principal:'agent:worker',body:'verified reply'},
      {id:12,sender:'Human',recipient:'worker',body:'operator message'},
    ],hasOlder:true}
  })
  render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>);
  fireEvent.click(screen.getByRole('button',{name:'Chat'}));await screen.findByRole('option',{name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  await screen.findByText('verified reply');expect(screen.queryByText('spoofed reply')).toBeNull()
  expect(screen.getByText('operator message')).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'Older channel page'}))
  await screen.findByText('verified reply')
  expect(api.mock.calls.some(([path])=>path.includes('beforeId=10'))).toBe(true)
  console.log('Verified: conversation uses authenticated authors and explicit channel pagination instead of trusting sender labels.')
})
test('board chat opens by default while private viewer capabilities stay local', async () => {
  for (const url of ['https://evil.test/#'+'a'.repeat(40), 'http://127.0.0.1.evil.test:8770/#'+'a'.repeat(40), 'javascript:alert(1)', 'http://user@127.0.0.1:8770/#'+'a'.repeat(40)]) expect(localViewerHref(url)).toBeNull()
  const api=vi.fn(async(path:string)=>path==='/channels' ? [{name:'engineering'}] : {humanName:'Human'}); render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>);
  await screen.findByRole('option',{name:'engineering'})
  expect(screen.getByRole('button',{name:'Chat'}).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByLabelText('Message to worker')).toBeTruthy()
  expect(screen.queryByLabelText('Private viewer link')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Local viewer'}))
  const url='http://127.0.0.1:8770/#'+'a'.repeat(40)
  fireEvent.change(screen.getByLabelText('Private viewer link'),{target:{value:url}})
  expect(screen.getByRole('link',{name:'Open local activity viewer'}).getAttribute('href')).toBe(url)
  expect(api.mock.calls.every(([path])=>path==='/channels'||path==='/whoami')).toBe(true)
  console.log('Verified: board chat opens without posting, and private viewer capability stays local and cannot redirect to a remote origin.')
})
test('uncertain message retries preserve identity and never claim worker delivery', async () => {
  const writes: Record<string,unknown>[]=[]
  const api=vi.fn(async(path:string, options?:RequestInit)=>{
    if(path==='/channels')return [{name:'engineering'}]
    if(path==='/whoami')return {agentId:null,humanName:'Human'}
    if(path.startsWith('/messages?'))return {items:[],hasOlder:false}
    const data=JSON.parse(String(options?.body));writes.push(data)
    if(writes.length===1)throw Error('connection lost')
    return {id:42}
  })
  render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>);
  fireEvent.click(screen.getByRole('button',{name:'Chat'}));await screen.findByRole('option',{name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'Please report progress'}})
  fireEvent.click(screen.getByRole('button',{name:'Post board message'}));await screen.findByText(/Send not confirmed/)
  fireEvent.click(screen.getByRole('button',{name:'Retry same message'}));await screen.findByText(/Posted to board · worker delivery unconfirmed/)
  expect(writes[0]).toEqual(writes[1]);expect(writes[0].kind).toBe('message');expect(writes[0].recipient).toBe('worker')
  console.log('Verified: uncertain retries use one message identity and board posting never claims model delivery.')
})


test('reply selection preserves the exact question across uncertain retries', async () => {
  const writes: Record<string,unknown>[]=[]
  const api=vi.fn(async(path:string, options?:RequestInit)=>{
    if(path==='/channels')return [{name:'engineering'}]
    if(path==='/whoami')return {humanName:'Human'}
    if(path.startsWith('/messages?'))return {items:[{id:88,sender:'worker',principal:'agent:worker',kind:'question',body:'Which format?'}],hasOlder:false}
    const data=JSON.parse(String(options?.body));writes.push(data)
    if(writes.length===1)throw Error('lost')
    return {id:89}
  })
  render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>);
  fireEvent.click(screen.getByRole('button',{name:'Chat'}));await screen.findByRole('option',{name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  fireEvent.click(await screen.findByRole('button',{name:'Reply to message 88'}))
  expect(screen.getByText('Reply draft · not sent')).toBeTruthy()
  expect(within(screen.getByRole('region',{name:'Selected reply target'})).getByText('Which format?')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'CSV please'}})
  fireEvent.click(screen.getByRole('button',{name:'Post board message'}));await screen.findByText(/Send not confirmed/)
  expect(screen.getByRole('alert').textContent).toContain('Send not confirmed')
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('CSV please')
  expect(within(screen.getByRole('region',{name:'Selected reply target'})).getByText('Which format?')).toBeTruthy()
  expect((screen.getByRole('button',{name:'Cancel reply'}) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByRole('button',{name:'Prepare stop request'})).toBeNull()
  expect((screen.getByLabelText('Message channel') as HTMLSelectElement).disabled).toBe(true)
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).disabled).toBe(true)
  expect(screen.queryByText('Reply draft · not sent')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Retry same message'}));await screen.findByText(/Posted to board · worker delivery unconfirmed/)
  const receipts = screen.getByRole('log',{name:'Board message receipts'})
  expect(receipts.getAttribute('aria-relevant')).toBe('additions')
  expect(within(receipts).getAllByRole('listitem')).toHaveLength(1)
  expect(within(receipts).getByRole('link',{name:'Message 89'})).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('')
  expect(screen.queryByRole('region',{name:'Selected reply target'})).toBeNull()
  expect(writes[0].replyTo).toBe(88);expect(writes[0].sender).toBe('Human');expect(writes[1]).toEqual(writes[0])
  console.log('Verified: replies target the selected question and uncertain retries cannot retarget it.')
})

test('history announces loading and older availability without repeating feedback on live refresh or polling', async () => {
  let resolvePage!: (page: unknown) => void
  const api = vi.fn(async (path: string) => {
    if (path === '/channels') return [{name:'engineering'}]
    if (path === '/whoami') return {humanName:'Human'}
    return new Promise(resolve => { resolvePage = resolve })
  }) as Api
  render(<AgentWorkerInteraction api={api} agentId="worker"/>)
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  await screen.findByRole('option',{name:'engineering'})
  vi.useFakeTimers()
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  const status = screen.getByRole('status',{name:'Message history status'})
  expect(status.textContent).toBe('Reading messages…')
  const page = {items:[{id:10, principal:'agent:worker', sender:'worker', body:'Reply'}],hasOlder:true}
  await act(async () => resolvePage(page))
  expect(status.textContent).toBe('Messages loaded. Older channel messages are available.')
  const mutations: MutationRecord[] = []
  const observer = new MutationObserver(records => mutations.push(...records))
  observer.observe(status,{childList:true,characterData:true,subtree:true})
  act(() => workerHubChanged(api,'Live'))
  expect(status.textContent).toBe('Messages loaded. Older channel messages are available.')
  await act(async () => resolvePage(page))
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  await act(async () => resolvePage(page))
  expect(mutations).toHaveLength(0)
  observer.disconnect()
  fireEvent.click(screen.getByRole('button',{name:'Older channel page'}))
  expect(status.textContent).toBe('Reading messages…')
  await act(async () => resolvePage({items:[],hasOlder:false}))
  expect(status.textContent).toBe('Messages loaded. No older channel messages are available.')
  console.log('Verified: explicit history navigation announces loading and older availability; unchanged live refresh and polling do not mutate the live status.')
})


test('manually entering a stop needs an explicit post and preserves its exact target', async()=>{
 const writes:Record<string,unknown>[]=[]
 const api=vi.fn(async(path:string,options?:RequestInit)=>{
  if(path==='/channels')return [{name:'engineering'}]
  if(path==='/whoami')return {humanName:'Human'}
  if(path.startsWith('/messages?'))return {items:[{id:88,sender:'worker',principal:'agent:worker',body:'Active run'}],hasOlder:false}
  writes.push(JSON.parse(String(options?.body)));return {id:89}
 })
 render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>);
 fireEvent.click(screen.getByRole('button',{name:'Chat'}));await screen.findByRole('option',{name:'engineering'})
 fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
 fireEvent.click(await screen.findByRole('button',{name:'Reply to message 88'}))
 expect(screen.queryByRole('button',{name:'Prepare stop request'})).toBeNull()
 fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'/stop'}})
 expect(screen.getByText('Stop request draft · not sent')).toBeTruthy()
 expect(writes).toHaveLength(0)
 fireEvent.click(screen.getByRole('button',{name:'Post board message'}));await screen.findByText(/Posted to board · worker delivery unconfirmed/)
 expect(writes[0].body).toBe('/stop');expect(writes[0].replyTo).toBe(88)
 console.log('Verified: manual stop sends nothing until explicit post and preserves the selected message target.')
})

test('reply preview is bounded readable text and cancelling cannot send an untargeted stop', async () => {
 const writes: unknown[] = []
 const api = vi.fn(async (path: string, options?: RequestInit) => {
  if (path === '/channels') return [{name:'engineering'}]
  if (path === '/whoami') return {humanName:'Human'}
  if (path.startsWith('/messages?')) return {items:[{id:88,sender:'Worker label',principal:'agent:worker',body:'raw BAL',rendered:'Readable\n  text ' + '<img src=x>'.repeat(40)}],hasOlder:false}
  writes.push(options); return {id:89}
 })
 render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>)
 fireEvent.click(screen.getByRole('button',{name:'Chat'})); await screen.findByRole('option',{name:'engineering'})
 fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
 expect(screen.getByText('Ordinary message draft · not sent')).toBeTruthy()
 fireEvent.click(await screen.findByRole('button',{name:'Reply to message 88'}))
 const target = screen.getByRole('region',{name:'Selected reply target'})
 expect(within(target).getByText(/Worker label · Verified worker author/)).toBeTruthy()
 const preview = within(target).getByText(/^Readable text/)
 expect(preview.textContent).toHaveLength(241)
 expect(preview.textContent?.endsWith('…')).toBe(true)
 expect(target.querySelector('img')).toBeNull()
 expect(within(target).queryByText('raw BAL')).toBeNull()
 expect(screen.queryByRole('button',{name:'Prepare stop request'})).toBeNull()
 fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'/stop'}})
 fireEvent.click(screen.getByRole('button',{name:'Cancel reply'}))
 expect(screen.queryByRole('region',{name:'Selected reply target'})).toBeNull()
 expect(screen.getByText('Select the exact worker message before posting /stop; this panel cannot verify that it targets an active run.')).toBeTruthy()
 expect((screen.getByRole('button',{name:'Post board message'}) as HTMLButtonElement).disabled).toBe(true)
 fireEvent.submit(screen.getByRole('button',{name:'Post board message'}).closest('form')!)
 expect(writes).toHaveLength(0)
 fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'Ordinary update'}})
 expect(screen.getByText('Ordinary message draft · not sent')).toBeTruthy()
 expect((screen.getByRole('button',{name:'Post board message'}) as HTMLButtonElement).disabled).toBe(false)
 console.log('Verified: reply previews use bounded escaped readable text and stop drafts require an exact parent even after cancelling a reply.')
})

test('older history stays stable while reconnect catches relevant messages and latest clears only on success', async () => {
  let revision = 0
  let failLatest = false
  const source = vi.fn() as Api
  const api = vi.fn(async (path: string) => {
    if (path === '/channels') return [{name:'engineering'}]
    if (path === '/whoami') return {humanName:'Human'}
    const query = new URLSearchParams(path.split('?')[1])
    if (query.has('afterId')) {
      if (revision < 2) return {items:[
        {id:3, channel:'engineering', sender:'worker', principal:'agent:other', body:'spoof'},
        {id:4, channel:'other', principal:'agent:worker', body:'other channel'},
      ], hasMore:false}
      const message = {id:5, channel:'engineering', sender:'Human', recipient:'worker', body:'new directed message'}
      return {items:[message, message], hasMore:false}
    }
    if (query.get('beforeId') === '2') return {items:[{id:1, sender:'worker', principal:'agent:worker', body:'older reply'}], hasOlder:false}
    if (failLatest) throw Error('offline')
    const message = {id:revision >= 2 ? 5 : 2, sender:'worker', principal:'agent:worker', body:'reply ' + revision}
    return {items:[message, message], hasOlder:true}
  }) as Api
  const panel = render(<WorkerHubSource.Provider value={source}><AgentWorkerInteraction api={api} agentId="worker"/></WorkerHubSource.Provider>)
  fireEvent.click(screen.getByRole('button', {name:'Chat'}))
  await screen.findByRole('option', {name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'), {target:{value:'engineering'}})
  await screen.findByText('reply 0')
  revision = 1
  act(() => workerHubChanged(source, 'Live'))
  expect((await screen.findAllByText('reply 1')).length).toBe(1)
  fireEvent.click(screen.getByRole('button', {name:'Reply to message 2'}))
  fireEvent.change(screen.getByLabelText('Message to worker'), {target:{value:'Keep this draft'}})
  fireEvent.click(screen.getByRole('button', {name:'Older channel page'}))
  await screen.findByText('older reply')
  act(() => workerHubChanged(source, 'Live'))
  await waitFor(() => expect(vi.mocked(api).mock.calls.some(([path]) => path.includes('afterId=2'))).toBe(true))
  expect(screen.queryByText(/New worker correspondence/)).toBeNull()
  revision = 2
  act(() => workerHubChanged(source, 'Reconnecting'))
  act(() => workerHubChanged(source, 'Live'))
  await screen.findByText(/New worker correspondence/)
  act(() => workerHubChanged(source, 'Live'))
  await waitFor(() => expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toContain('afterId=5'))
  expect(screen.getAllByText(/New worker correspondence/)).toHaveLength(1)
  expect(screen.getByText('older reply')).toBeTruthy()
  expect(screen.queryByText('new directed message')).toBeNull()
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('Keep this draft')
  expect(within(screen.getByRole('region',{name:'Selected reply target'})).getByText('reply 1')).toBeTruthy()
  failLatest = true
  fireEvent.click(screen.getByRole('button', {name:'Latest messages'}))
  await screen.findByText(/Message history unavailable/)
  expect(screen.getByText(/New worker correspondence/)).toBeTruthy()
  expect(screen.getByText('older reply')).toBeTruthy()
  failLatest = false
  fireEvent.click(screen.getByRole('button', {name:'Latest messages'}))
  await screen.findByText('reply 2')
  expect(screen.queryByText(/New worker correspondence/)).toBeNull()
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('Keep this draft')
  expect(within(screen.getByRole('region',{name:'Selected reply target'})).getByText('reply 1')).toBeTruthy()
  panel.unmount()
  const count = vi.mocked(api).mock.calls.length
  act(() => workerHubChanged(source, 'Live'))
  expect(vi.mocked(api).mock.calls.length).toBe(count)
  console.log('Verified: reconnect and duplicate hints preserve older history, reply and draft; only relevant messages raise a status and only successful latest loading clears it.')
})

test.each(['channel', 'worker', 'latest'] as const)('a stale catch-up response cannot affect the selected %s', async destination => {
  let resolveProbe!: (page: unknown) => void
  const api = vi.fn(async (path: string) => {
    if (path === '/channels') return [{name:'engineering'}, {name:'other'}]
    if (path === '/whoami') return {humanName:'Human'}
    const query = new URLSearchParams(path.split('?')[1])
    if (query.has('afterId')) return new Promise(resolve => { resolveProbe = resolve })
    const id = query.get('beforeId') === '10' ? 1 : 10
    return {items:[{id, channel:query.get('channel'), principal:'agent:worker', sender:'worker', body:'history ' + id}], hasOlder:true}
  }) as Api
  const panel = render(<AgentWorkerInteraction api={api} agentId="worker"/>)
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  await screen.findByRole('option',{name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  await screen.findByText('history 10')
  fireEvent.click(screen.getByRole('button',{name:'Older channel page'}))
  await screen.findByText('history 1')
  act(() => workerHubChanged(api, 'Live'))
  await waitFor(() => expect(resolveProbe).toBeTypeOf('function'))
  if (destination === 'channel') fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'other'}})
  if (destination === 'worker') panel.rerender(<AgentWorkerInteraction api={api} agentId="different-worker"/>)
  if (destination === 'latest') fireEvent.click(screen.getByRole('button',{name:'Latest messages'}))
  await act(async () => resolveProbe({items:[{id:11, channel:'engineering', principal:'agent:worker', body:'stale reply'}],hasMore:false}))
  expect(screen.queryByText(/New worker correspondence/)).toBeNull()
  expect(screen.queryByText('stale reply')).toBeNull()
  console.log('Verified: late catch-up results are ignored after selecting ' + destination + '.')
})

test('recovery polling follows intervening broadcast pages to find verified worker correspondence', async () => {
  const api = vi.fn(async (path: string) => {
    if (path === '/channels') return [{name:'engineering'}]
    if (path === '/whoami') return {humanName:'Human'}
    const query = new URLSearchParams(path.split('?')[1])
    if (query.get('afterId') === '10') return {items:[{id:110, channel:'engineering', principal:'agent:other', body:'broadcast'}],hasMore:true}
    if (query.get('afterId') === '110') return {items:[{id:111, channel:'engineering', principal:'agent:worker', body:'missed reply'}],hasMore:false}
    const id = query.get('beforeId') === '10' ? 1 : 10
    return {items:[{id, channel:'engineering', principal:'agent:worker', sender:'worker', body:'history ' + id}],hasOlder:true}
  }) as Api
  render(<AgentWorkerInteraction api={api} agentId="worker"/>)
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  await screen.findByRole('option',{name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  await screen.findByText('history 10')
  vi.useFakeTimers()
  await act(async () => fireEvent.click(screen.getByRole('button',{name:'Older channel page'})))
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(screen.getByText(/New worker correspondence/)).toBeTruthy()
  expect(screen.getByText('history 1')).toBeTruthy()
  expect(screen.queryByText('missed reply')).toBeNull()
  expect(vi.mocked(api).mock.calls.some(([path]) => path.includes('afterId=110'))).toBe(true)
  console.log('Verified: recovery polling catches relevant replies beyond unrelated channel pages without replacing older history.')
})

test('busy channel catch-up is bounded per cycle and resumes from its saved cursor', async () => {
  const cursors: number[] = []
  const api = vi.fn(async (path: string) => {
    if (path === '/channels') return [{name:'engineering'}]
    if (path === '/whoami') return {humanName:'Human'}
    const query = new URLSearchParams(path.split('?')[1])
    if (query.has('afterId')) {
      const cursor = Number(query.get('afterId')); cursors.push(cursor)
      return {items:[{id:cursor + 1, channel:'engineering', principal:cursor === 15 ? 'agent:worker' : 'agent:other', body:'catch-up'}],hasMore:cursor < 15}
    }
    const id = query.get('beforeId') === '10' ? 1 : 10
    return {items:[{id, channel:'engineering', principal:'agent:worker', sender:'worker', body:'history ' + id}],hasOlder:true}
  }) as Api
  render(<AgentWorkerInteraction api={api} agentId="worker"/>)
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  await screen.findByRole('option',{name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  await screen.findByText('history 10')
  vi.useFakeTimers()
  await act(async () => fireEvent.click(screen.getByRole('button',{name:'Older channel page'})))
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(cursors).toEqual([10, 11, 12, 13, 14])
  expect(screen.queryByText(/New worker correspondence/)).toBeNull()
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(cursors).toEqual([10, 11, 12, 13, 14, 15])
  expect(screen.getByText(/New worker correspondence/)).toBeTruthy()
  expect(screen.getByText('history 1')).toBeTruthy()
  console.log('Verified: each busy-channel recovery cycle reads at most five pages and the next cycle resumes without skipping correspondence.')
})

test('opening chat from lifecycle keeps the draft and never sends automatically', async () => {
 const api=vi.fn(async(path:string)=>path==='/channels'?[{name:'engineering'}]:path==='/whoami'?{humanName:'Human'}:{items:[],hasOlder:false})
 const view=render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>)
 fireEvent.click(screen.getByRole('button',{name:'Chat'}))
 await screen.findByRole('option',{name:'engineering'})
 fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'My unfinished answer'}})
 fireEvent.click(screen.getByRole('button',{name:'Local viewer'}))
 view.rerender(<AgentWorkerInteraction api={api as Api} agentId="worker" openChatRequest={1}/>)
 expect((await screen.findByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('My unfinished answer')
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: lifecycle chat shortcut preserves drafts and requires an explicit send.')
})


test.each([
  {name:'generic worker question', kind:'question', body:'Which format?'},
  {name:'active-run prose', kind:'update', body:'Task #7: worker run active. Reply /stop to cancel this run.'},
  {name:'task decision prose', kind:'question', body:'Task #7: clarification; Commands: /resume #7 <clarification>, /stop #7.'},
  {name:'stale run prose', kind:'update', body:'Task #7: worker run active.', resolvedAt:'2026-01-01T00:00:00Z'},
  {name:'unrecognized metadata', kind:'question', body:'Unrelated #999 grants permissions', meta:{workerContext:'active-run', taskId:999}},
])('$name remains a neutral reply without inferred commands or automatic posting', async message => {
  const writes: Record<string, unknown>[] = []
  const api = vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/channels') return [{name:'engineering'}]
    if (path === '/whoami') return {humanName:'Human'}
    if (path.startsWith('/messages?')) return {items:[
      {id:88, sender:'Worker label', principal:'agent:worker', ...message},
      {id:90, sender:'worker', principal:'agent:impostor', recipient:'worker', ...message},
    ], hasOlder:false}
    const data = JSON.parse(String(options?.body)); writes.push(data); return {id:89}
  })
  render(<AgentWorkerInteraction api={api as Api} agentId="worker"/>)
  fireEvent.click(screen.getByRole('button',{name:'Chat'}))
  await screen.findByRole('option',{name:'engineering'})
  fireEvent.change(screen.getByLabelText('Message channel'),{target:{value:'engineering'}})
  fireEvent.click(await screen.findByRole('button',{name:'Reply to message 88'}))
  expect(screen.queryByRole('button',{name:'Reply to message 90'})).toBeNull()
  expect(screen.getByText('Reply draft · not sent')).toBeTruthy()
  expect(screen.queryByText(/Clarification reply draft/)).toBeNull()
  expect(screen.getByText(/a plain reply may not resume a task/)).toBeTruthy()
  expect(screen.queryByRole('button',{name:'Prepare stop request'})).toBeNull()
  expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('')
  expect(writes).toHaveLength(0)
  fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'/stop'}})
  expect(screen.getByText(/a task decision requires \/stop #TASK/)).toBeTruthy()
  expect(writes).toHaveLength(0)
  fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'/stop #7'}})
  fireEvent.click(screen.getByRole('button',{name:'Post board message'}))
  await screen.findByText(/Posted to board · worker delivery unconfirmed/)
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({channel:'engineering', sender:'Human', recipient:'worker', replyTo:88, body:'/stop #7', kind:'message'})
  console.log('Verified: ' + message.name + ' never establishes command context or permissions; explicit posting preserves exact text and target.')
})


test('structured answer hides protocol while freezing exact target and payload for retries', async () => {
 const writes: Record<string,unknown>[] = []
 const api=vi.fn(async(path:string, options?:RequestInit)=>{
  if(path==='/channels')return [{name:'engineering'}]
  if(path==='/whoami')return {humanName:'Human'}
  if(path.startsWith('/messages?'))return {items:[],hasOlder:false}
  writes.push(JSON.parse(String(options?.body)))
  if(writes.length===1)throw Error('lost receipt')
  return {id:42}
 }) as Api
 render(<AgentWorkerInteraction api={api} agentId="worker" controlRequest={{messageId:77,channel:'engineering',body:'/resume #123 ',taskId:123,mode:'clarification',sequence:1}}/>)
 await screen.findByRole('option',{name:'engineering'})
 expect((screen.getByLabelText('Message to worker') as HTMLTextAreaElement).value).toBe('')
 expect((screen.getByRole('button',{name:'Send answer'}) as HTMLButtonElement).disabled).toBe(true)
 fireEvent.change(screen.getByLabelText('Message to worker'),{target:{value:'Use the smaller dataset.'}})
 expect(writes).toHaveLength(0)
 fireEvent.click(screen.getByRole('button',{name:'Send answer'}))
 await screen.findByText(/Send not confirmed/)
 fireEvent.click(screen.getByRole('button',{name:'Retry same message'}))
 await screen.findByText(/Posted to board · worker delivery unconfirmed/)
 expect(writes).toHaveLength(2)
 expect(writes[0]).toEqual(writes[1])
 expect(writes[0]).toMatchObject({replyTo:77,recipient:'worker',body:'/resume #123 Use the smaller dataset.'})
 console.log('Verified: structured answers require explicit sending, hide protocol syntax and retry the same targeted command.')
})
