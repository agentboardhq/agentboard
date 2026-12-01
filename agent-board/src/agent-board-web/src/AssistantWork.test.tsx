import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, render, screen, within, fireEvent } from '@testing-library/react'
import { AssistantWork } from './AssistantWork'
import type { Api } from './api'

afterEach(cleanup)

const searchTasks=(value:string)=>fireEvent.change(screen.getByRole('searchbox',{name:'Search loaded tasks'}),{target:{value}})
test('local search matches trimmed title, channel and exact #ID with truthful counts and no side effects',async()=>{
  const onTask=vi.fn(),onChat=vi.fn()
  const api=vi.fn(async(path:string)=>{
    const state=new URL('http://fixture'+path).searchParams.get('state')
    const items=state==='claimed'?[{...row(12),title:'Grüße to the Team',channel:'Engineering'}]:state==='open'?
      [{...row(123,'worker','open'),title:'Expired work',channel:'Reviews',storedState:'claimed'}]:[]
    return {items,hasMore:state==='claimed',nextCursor:12}
  }) as unknown as Api
  render(<AssistantWork api={api} agentId="worker" loaded online onTask={onTask} onChat={onChat}
    current={{prompt:'Current work stays visible',state:{status:'running',items:[]}}}/>)
  await screen.findByRole('link',{name:'#12 · Grüße to the Team'})
  for(const query of ['  GRÜßE  ','eNGINEERing',' #12 ']) {
    searchTasks(query);expect(screen.getByRole('link',{name:'#12 · Grüße to the Team'})).toBeTruthy()
    expect(screen.queryByRole('link',{name:'#123 · Expired work'})).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('1 of 2 loaded tasks match.')
  }
  searchTasks('reviews');expect(screen.getByText('Expired ownership · needs review')).toBeTruthy()
  searchTasks('missing');expect(screen.getByRole('status').textContent).toBe('0 of 2 loaded tasks match.')
  expect(screen.getAllByText('No matches in these loaded tasks.')).toHaveLength(2)
  expect(screen.getByText('No waiting tasks assigned to this assistant.')).toBeTruthy()
  expect(screen.getByText('Current work stays visible')).toBeTruthy();expect(screen.getByRole('button',{name:'Load more claimed tasks'})).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'Clear search'}))
  expect(screen.getByRole('status').textContent).toBe('2 tasks loaded.');expect(document.activeElement).toBe(screen.getByRole('searchbox'))
  expect(screen.getByRole('link',{name:'#123 · Expired work'})).toBeTruthy()
  expect(api).toHaveBeenCalledTimes(4);expect(onTask).not.toHaveBeenCalled();expect(onChat).not.toHaveBeenCalled()
  expect(vi.mocked(api).mock.calls.every(([,options])=>!options?.method || options.method==='GET')).toBe(true)
  console.log('Verified: loaded-only local search matches title/channel/#ID, distinguishes empty categories from unmatched rows, preserves current work/paging, and performs no extra request or action.')
})

test('loaded-only query persists through next pages, failures and refresh while new matches join results',async()=>{
  let fail=false,refreshed=false
  const api=vi.fn(async(path:string)=>{
    if(fail)throw new Error('private failure')
    const q=new URL('http://fixture'+path).searchParams
    return {items:q.get('state')==='claimed'?[{...row(q.has('afterId')?2:1),title:q.has('afterId')||refreshed?'Target task':'Other task'}]:[],hasMore:q.get('state')==='claimed'&&!q.has('afterId'),nextCursor:q.has('afterId')?2:1}
  }) as unknown as Api
  render(<AssistantWork api={api} agentId="worker" loaded online onChat={()=>{}}/>)
  await screen.findByRole('link',{name:'#1 · Other task'});searchTasks('target')
  expect(screen.getByRole('status').textContent).toBe('0 of 1 loaded tasks match.')
  fireEvent.click(screen.getByRole('button',{name:'Load more claimed tasks'}));await screen.findByRole('link',{name:'#2 · Target task'})
  expect(screen.getByRole('status').textContent).toBe('1 of 2 loaded tasks match.')
  expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('target')
  fail=true;fireEvent.click(screen.getByRole('button',{name:'Refresh tasks'}));await screen.findByRole('alert')
  expect(screen.getByRole('link',{name:'#2 · Target task'})).toBeTruthy()
  fail=false;refreshed=true;fireEvent.click(screen.getByRole('button',{name:'Refresh tasks'}));await screen.findByRole('link',{name:'#1 · Target task'})
  expect(screen.queryByRole('link',{name:'#2 · Target task'})).toBeNull();expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('target')
  expect(screen.getByRole('status').textContent).toBe('1 of 1 loaded tasks match.')
  expect(screen.getByRole('button',{name:'Load more claimed tasks'})).toBeTruthy()
  expect(vi.mocked(api).mock.calls[4][0]).toContain('afterId=1')
  console.log('Verified: paging adds matching loaded rows, refresh preserves the query while resetting pages, and failures retain truthful prior results.')
})

for(const identity of ['worker','account'] as const) {
  test(`${identity} change clears query and rows immediately and rejects delayed old pages`,async()=>{
    const next=deferred()
    const api=(async(path:string)=>{
      const q=new URL('http://fixture'+path).searchParams
      if(q.has('afterId'))return next.promise
      return {items:q.get('state')==='claimed'?[row(1,q.get('assignee')!)]:[],hasMore:q.get('state')==='claimed',nextCursor:1}
    }) as Api
    const props={agentId:'worker',api,loaded:true,online:true,onChat:()=>{}}
    const view=render(<AssistantWork {...props}/>);await screen.findByRole('link',{name:'#1 · Task 1'})
    searchTasks('missing');fireEvent.click(screen.getByRole('button',{name:'Load more claimed tasks'}))
    const newApi=(async()=>({items:[],hasMore:false,nextCursor:0})) as Api
    view.rerender(<AssistantWork {...props} {...(identity==='worker'?{agentId:'other'}:{api:newApi})}/>)
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('');expect(screen.queryByRole('link',{name:'#1 · Task 1'})).toBeNull()
    await act(async()=>next.resolve({items:[row(99)],hasMore:false,nextCursor:99}))
    expect(screen.queryByRole('link',{name:'#99 · Task 99'})).toBeNull()
    console.log('Verified: '+identity+' change resets loaded-task query and results and fences old pagination responses.')
  })
}

test('empty loaded tasks and unavailable reads remain distinct under search',async()=>{
  const api=(async()=>({items:[],hasMore:false,nextCursor:0})) as Api
  const view=render(<AssistantWork api={api} agentId="worker" loaded online onChat={()=>{}}/>)
  await screen.findByText('No active board claims.');searchTasks('nothing')
  expect(screen.getByRole('status').textContent).toBe('0 of 0 loaded tasks match.');expect(screen.queryByText('No matches in these loaded tasks.')).toBeNull()
  const failed=(async()=>{throw new Error('offline')}) as Api
  view.rerender(<AssistantWork api={failed} agentId="worker" loaded online onChat={()=>{}}/>)
  await screen.findByRole('alert');searchTasks('nothing')
  expect(screen.queryByRole('status')).toBeNull();expect(screen.queryByText('No active board claims.')).toBeNull()
  console.log('Verified: no loaded tasks is distinct from a filter miss and from an unavailable task read.')
})

test('switching workers clears old tasks immediately and ignores late responses', async () => {
  let finish: (value: unknown) => void = () => {}
  const oldResponse = new Promise<unknown>(resolve => { finish = resolve })
  const api = (async (path: string) => {
    if (path.includes('assignee=first')) return oldResponse
    return {items:[],hasMore:false}
  }) as Api
  const props = {api,loaded:true,online:true,onChat:()=>{}}
  const view = render(<AssistantWork {...props} agentId="first"/>)
  view.rerender(<AssistantWork {...props} agentId="second"/>)
  await screen.findByText('No active board claims.')
  await act(async () => finish({items:[{id:99,title:'Old workspace',assignee:'first',state:'claimed'}],hasMore:false}))
  expect(screen.queryByText(/Old workspace/)).toBeNull()
  console.log('Verified: a late task response cannot leak across assistant selection.')
})

test('refresh failures retain the last successful tasks and retry clears the error', async () => {
  let fail = false
  const api = (async (path: string) => {
    if (fail) throw new Error('offline')
    return {items:path.includes('state=claimed') ? [{id:7,title:'Current task',assignee:'worker',state:'claimed',storedState:'claimed'}] : [],hasMore:false}
  }) as Api
  render(<AssistantWork api={api} agentId="worker" loaded online onChat={()=>{}}
    current={{taskId:7,prompt:'Work',state:{status:'running',items:[]}}}/>)
  await screen.findByRole('link',{name:'#7 · Current task'})
  expect(screen.getByText('Linked to current chat request')).toBeTruthy()
  expect(screen.getByRole('link',{name:'Open current task #7'}).getAttribute('href')).toBe('#task/7?in=')
  fail = true
  fireEvent.click(screen.getByRole('button',{name:'Refresh tasks'}))
  await screen.findByRole('alert')
  expect(screen.getByRole('link',{name:'#7 · Current task'})).toBeTruthy()
  fail = false
  fireEvent.click(screen.getByRole('button',{name:'Refresh tasks'}))
  await act(async () => {})
  expect(screen.queryByRole('alert')).toBeNull()
  console.log('Verified: failed refresh preserves evidence, retry recovers, and current tasks link to the board.')
})

test('work menu separates current chat, live claims and expired ownership for the selected assistant', async () => {
  const base = {assignee:'codex-worker-1',channel:'engineering',leaseExpiresAt:'2026-10-01T00:00:00Z'}
  const rows = {
    claimed:[{...base,id:1,title:'Live board task',state:'claimed',storedState:'claimed'},
      {...base,assignee:'another-agent',id:9,title:'Another agent task',state:'claimed',storedState:'claimed'}],
    open:[{...base,id:2,title:'Expired board task',state:'open',storedState:'claimed'}],
    blocked:[{...base,id:3,title:'Waiting for dependency',state:'blocked',storedState:'open',blockedReason:'Needs #8'}],
    orphaned:[]
  }
  const calls:string[]=[]
  const api = (async (path:string) => {
    calls.push(path)
    const state = new URL('http://fixture'+path).searchParams.get('state') as keyof typeof rows
    return {items:rows[state],hasMore:state==='open',nextCursor:2}
  }) as Api
  const onChat = vi.fn()
  const onTask = vi.fn()
  render(<AssistantWork api={api} agentId="codex-worker-1" loaded online onChat={onChat} onTask={onTask}
    current={{prompt:'Review the workspace',state:{status:'waiting',items:[{kind:'activity',text:'Read README.md'}]}}}/>)
  await screen.findByRole('link',{name:'#1 · Live board task'})
  const live = screen.getByRole('heading',{name:/Active board claims/}).parentElement!
  const expired = screen.getByRole('heading',{name:/Expired claims/}).parentElement!
  expect(within(live).queryByText(/Expired board task/)).toBeNull()
  expect(within(expired).getByRole('link',{name:'#2 · Expired board task'}).getAttribute('href')).toBe('#task/2?in=')
  expect(screen.queryByText(/Another agent task/)).toBeNull()
  expect(screen.getByText('Waiting for you')).toBeTruthy()
  expect(screen.getByText('Read README.md')).toBeTruthy()
  expect(screen.getByRole('button', {name:'Load more open tasks'})).toBeTruthy()
  expect(calls.every(path=>path.includes('assignee=codex-worker-1'))).toBe(true)
  fireEvent.click(screen.getByRole('button',{name:'Open conversation'}))
  expect(onChat).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button',{name:'Prepare chat request for #1'}))
  expect(onTask).toHaveBeenCalledExactlyOnceWith(1)
  console.log('Verified: current chat and selected-agent tasks stay separate; expired claims never appear as active work and truncated pages are disclosed.')
})

test('a failed task read shows uncertainty rather than falsely claiming no tasks', async () => {
  const api = (async () => {throw new Error('offline')}) as Api
  render(<AssistantWork api={api} agentId="codex-worker-2" loaded online={false} onChat={()=>{}}/>)
  await screen.findByRole('alert')
  expect(screen.queryByText('No active board claims.')).toBeNull()
  expect(screen.getByText('Host offline. No active chat request recorded.')).toBeTruthy()
  console.log('Verified: failed reads and offline hosts remain explicit rather than reporting empty or active work.')
})

const row = (id: number, assignee = 'worker', state = 'claimed') => ({id, title:`Task ${id}`, assignee, state, storedState:state})
const deferred = () => {
  let resolve!: (value: unknown) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no })
  return {promise, resolve, reject}
}

test('explicit pages keep state and assignee filters, deduplicate and stop after an empty terminal page', async () => {
  const calls: URLSearchParams[] = []
  const api = (async (path: string) => {
    const q = new URL('http://fixture'+path).searchParams
    calls.push(q)
    if (q.get('state') !== 'claimed') return {items:[],hasMore:false,nextCursor:0}
    if (!q.has('afterId')) return {items:Array.from({length:25},(_,i)=>row(i+1)),hasMore:true,nextCursor:25}
    if (q.get('afterId') === '25') return {items:[row(25),row(26)],hasMore:true,nextCursor:26}
    return {items:[],hasMore:false,nextCursor:26}
  }) as Api
  render(<AssistantWork api={api} agentId="worker" loaded online onChat={()=>{}}/>)
  await screen.findByRole('link',{name:'#25 \u00b7 Task 25'})
  expect(calls).toHaveLength(4)
  fireEvent.click(screen.getByRole('button',{name:'Load more claimed tasks'}))
  await screen.findByRole('link',{name:'#26 \u00b7 Task 26'})
  expect(screen.getAllByRole('link',{name:'#25 \u00b7 Task 25'})).toHaveLength(1)
  expect(calls.at(-1)?.get('afterId')).toBe('25')
  fireEvent.click(screen.getByRole('button',{name:'Load more claimed tasks'}))
  await act(async()=>{})
  expect(screen.queryByRole('button',{name:'Load more claimed tasks'})).toBeNull()
  expect(screen.getByText(/claimed: 26 loaded/)).toBeTruthy()
  expect(calls.every(q=>q.get('assignee')==='worker' && q.get('limit')==='25')).toBe(true)
  expect(calls.slice(4).every(q=>q.get('state')==='claimed')).toBe(true)
  expect(calls.at(-1)?.get('afterId')).toBe('26')
  console.log('Verified: more than 25 tasks are reachable with bounded, filtered, deduplicated pages and no automatic next-page fetch.')
})

test('next-page failure preserves rows and cursor, while repeated clicks cannot overlap', async () => {
  const next = deferred()
  let attempts = 0
  const cursors: string[] = []
  const api = (async (path: string) => {
    const q = new URL('http://fixture'+path).searchParams
    if (q.has('afterId')) {
      cursors.push(q.get('afterId')!)
      if (++attempts===1) return next.promise
      return {items:[row(2)],hasMore:false,nextCursor:2}
    }
    return {items:q.get('state')==='claimed'?[row(1)]:[],hasMore:q.get('state')==='claimed',nextCursor:1}
  }) as Api
  render(<AssistantWork api={api} agentId="worker" loaded online onChat={()=>{}}/>)
  const button = await screen.findByRole('button',{name:'Load more claimed tasks'})
  fireEvent.click(button)
  fireEvent.click(button)
  expect(attempts).toBe(1)
  await act(async()=>next.reject(new Error('offline')))
  expect(screen.getByRole('alert').textContent).toContain('Could not load more claimed tasks')
  expect(screen.getByRole('link',{name:'#1 \u00b7 Task 1'})).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:'Load more claimed tasks'}))
  await screen.findByRole('link',{name:'#2 \u00b7 Task 2'})
  expect(cursors).toEqual(['1','1'])
  expect(screen.queryByRole('alert')).toBeNull()
  console.log('Verified: failed next pages retain known rows and retry the same cursor; rapid clicks cannot overlap.')
})

for (const action of ['refresh','worker switch'] as const) {
  test(`${action} rejects a late next page and starts with fresh cursors`, async () => {
    const next = deferred()
    const calls: string[] = []
    let generation = 0
    const api = (async (path: string) => {
      calls.push(path)
      const q = new URL('http://fixture'+path).searchParams
      if (q.has('afterId')) return next.promise
      return {items:q.get('state')==='claimed'?[row(generation+1,q.get('assignee')!)]:[],hasMore:q.get('state')==='claimed',nextCursor:generation+1}
    }) as Api
    const props = {api,loaded:true,online:true,onChat:()=>{}}
    const view = render(<AssistantWork {...props} agentId="worker"/>)
    fireEvent.click(await screen.findByRole('button',{name:'Load more claimed tasks'}))
    generation = 10
    if(action==='refresh') fireEvent.click(screen.getByRole('button',{name:'Refresh tasks'}))
    else view.rerender(<AssistantWork {...props} agentId="other"/>)
    await screen.findByRole('link',{name:'#11 \u00b7 Task 11'})
    await act(async()=>next.resolve({items:[row(99)],hasMore:false,nextCursor:99}))
    expect(screen.queryByText(/Task 99/)).toBeNull()
    expect(screen.queryByRole('link',{name:'#1 \u00b7 Task 1'})).toBeNull()
    expect(calls.slice(-4).every(path=>!path.includes('afterId'))).toBe(true)
    expect(calls.slice(-4).every(path=>path.includes('assignee='+ (action==='refresh'?'worker':'other')))).toBe(true)
    console.log(`Verified: ${action} resets page cursors and ignores stale append responses.`)
  })
}

test('expanded pages pause polling until an explicit refresh resets the browsing snapshot', async () => {
  vi.useFakeTimers()
  try {
    const api = vi.fn(async (path: string) => {
      const q = new URL('http://fixture'+path).searchParams
      return {items:q.get('state')==='claimed'?[row(q.has('afterId')?2:1)]:[],hasMore:q.get('state')==='claimed'&&!q.has('afterId'),nextCursor:q.has('afterId')?2:1}
    }) as unknown as Api
    render(<AssistantWork api={api} agentId="worker" loaded online onChat={()=>{}}/>)
    await act(async()=>{})
    fireEvent.click(screen.getByRole('button',{name:'Load more claimed tasks'}))
    await act(async()=>{})
    await act(async()=>vi.advanceTimersByTime(30000))
    expect(api).toHaveBeenCalledTimes(5)
    expect(screen.getByRole('link',{name:'#2 \u00b7 Task 2'})).toBeTruthy()
    fireEvent.click(screen.getByRole('button',{name:'Refresh tasks'}))
    await act(async()=>{})
    expect(api).toHaveBeenCalledTimes(9)
    expect(screen.queryByRole('link',{name:'#2 \u00b7 Task 2'})).toBeNull()
    expect(screen.queryByText(/Automatic refresh is paused/)).toBeNull()
    console.log('Verified: polling cannot erase expanded pages; explicit refresh restores the first-page snapshot.')
  } finally {vi.useRealTimers()}
})

test('non-advancing next cursors retain known rows and offer a bounded retry', async () => {
  const api = (async (path:string) => {
    const q = new URL('http://fixture'+path).searchParams
    return {items:q.get('state')==='claimed'?[row(q.has('afterId')?2:1)]:[],hasMore:q.get('state')==='claimed',nextCursor:1}
  }) as Api
  render(<AssistantWork api={api} agentId="worker" loaded online onChat={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Load more claimed tasks'}))
  await screen.findByRole('alert')
  expect(screen.getByRole('link',{name:'#1 \u00b7 Task 1'})).toBeTruthy()
  expect(screen.queryByRole('link',{name:'#2 \u00b7 Task 2'})).toBeNull()
  expect(screen.getByRole('button',{name:'Load more claimed tasks'})).toBeTruthy()
  console.log('Verified: malformed cursors cannot advance pagination or trigger a fetch loop.')
})
