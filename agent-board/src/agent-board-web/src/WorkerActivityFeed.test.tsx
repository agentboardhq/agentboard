import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { WorkerActivityFeed } from './WorkerActivityFeed'
import { workerHubChanged } from './workerHub'

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

test('loaded activity filters expose attention without confusing finished output with acceptance', async () => {
  const entries = [
    { ...row('active'), status: 'starting' },
    { ...row('question'), status: 'awaiting-input' },
    { ...row('finished'), answer: '{"outcome":"complete","summary":"Ready for review"}' },
    { ...row('cancelled'), status: 'cancelled' },
  ]
  const api = vi.fn().mockResolvedValue({ items: entries, hasMore: true, nextBefore: 'older' })
  render(<WorkerActivityFeed api={api as Api} agentId="worker" />)
  await screen.findByRole('button', { name: 'All (4)' })
  fireEvent.click(screen.getByRole('button', { name: 'Needs attention (1)' }))
  expect(screen.getByRole('heading', { name: 'Waiting for input' })).toBeTruthy()
  expect(screen.queryByRole('heading', { name: 'Starting' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Finished (1)' }))
  expect(screen.getByRole('heading', { name: 'Finished' })).toBeTruthy()
  expect(screen.queryByRole('heading', { name: 'Waiting for input' })).toBeNull()
  expect(screen.getByText(/Counts cover this loaded page only/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Older activity' })).toBeTruthy()
  expect(api).toHaveBeenCalledTimes(1)
  console.log('Verified: filtering exposes loaded run outcomes without extra reads or task acceptance claims.')
})

test('only fresh structured run controls can prepare steering and stop drafts', async () => {
 const now=new Date().toISOString(),control={messageId:77,channel:'engineering',mode:'run',canSteer:true}
 const current={runId:'current',sequence:1,taskId:42,status:'running',observedAt:now,receivedAt:now,events:[],answer:'',control}
 const api=vi.fn().mockResolvedValue({items:[current,{...current,runId:'old',observedAt:new Date(0).toISOString()}],hasMore:false,nextBefore:null})
 const draft=vi.fn()
 render(<WorkerActivityFeed api={api as Api} agentId="worker" host={{ status: 'working', observedAt: now, receivedAt: now, stale: false }} onControl={draft}/> )
 await screen.findByRole('button',{name:'Prepare stop'})
 expect(screen.getAllByRole('button',{name:'Prepare stop'})).toHaveLength(1)
 fireEvent.click(screen.getByRole('button',{name:'Prepare stop'}))
 expect(draft).toHaveBeenCalledWith({...control,taskId:42,body:'/stop'})
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: stale history exposes no controls; fresh structured targets only prepare drafts and perform no writes.')
})
const row = (runId: string) => ({ runId, sequence: 1, taskId: 42, status: 'completed', observedAt: '2026-11-05T12:00:00Z', receivedAt: '2026-11-05T12:00:01Z', events: [] as { kind: string; text: string; at: string | null }[], answer: runId + ' answer' })

test('saved clarification remains answerable after a day without exposing expired run steering', async () => {
  const old = new Date(Date.now() - 86400000).toISOString()
  const control = {messageId:77,channel:'engineering',mode:'clarification',canSteer:false}
  const question = {...row('question'),status:'awaiting-input',observedAt:old,receivedAt:old,control}
  const api = vi.fn().mockResolvedValue({items:[question,
    {...question,runId:'expired-run',control:{...control,mode:'run',canSteer:true}},
    {...question,runId:'invalid',observedAt:'invalid'},
    {...question,runId:'finished',status:'completed'}],hasMore:false,nextBefore:null})
  const draft = vi.fn()
  render(<WorkerActivityFeed api={api as Api} agentId="worker" onControl={draft}/>)
  await screen.findByRole('button',{name:'Answer worker'})
  expect(screen.getAllByRole('button',{name:'Answer worker'})).toHaveLength(1)
  expect(screen.queryByRole('button',{name:'Steer worker'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Answer worker'}))
  expect(draft).toHaveBeenLastCalledWith({...control,taskId:42,body:'/resume #42 '})
  fireEvent.click(screen.getByRole('button',{name:'Prepare stop'}))
  expect(draft).toHaveBeenLastCalledWith({...control,taskId:42,body:'/stop #42'})
  expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
  expect(screen.getByText(/This is a saved question/)).toBeTruthy()
  console.log('Verified: day-old clarification prepares exact replies without writes, expired steering or completed-run controls.')
})
const page = (runId: string, nextBefore: string | null = null) => ({ items: [row(runId)], hasMore: nextBefore !== null, nextBefore })
test('event headings use readable labels while unknown kinds and event markup remain inert', async () => {
  const entry = row('labels')
  entry.events = [
    {kind:'commandExecution',text:'<img src=x onerror=alert(1)>',at:null},
    {kind:'unrecognizedProtocolValue',text:'Saved event text',at:null},
  ]
  const api=vi.fn().mockResolvedValue({items:[entry],hasMore:false,nextBefore:null})
  const view=render(<WorkerActivityFeed api={api as Api} agentId="worker" />)
  await screen.findByText('Command')
  expect(screen.getByText('Other activity')).toBeTruthy()
  expect(screen.queryByText('unrecognizedProtocolValue')).toBeNull()
  expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy()
  expect(view.container.querySelector('img')).toBeNull()
  console.log('Verified: event headings use reviewed labels and event content remains escaped text.')
})
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('failed reads never claim empty history and retry can recover', async () => {
  const api = vi.fn().mockRejectedValueOnce(new Error('private server error')).mockResolvedValueOnce({ items: [], hasMore: false, nextBefore: null })
  render(<WorkerActivityFeed api={api as Api} agentId="a/b" />)
  expect(screen.getByText('Loading activity…')).toBeTruthy()
  await screen.findByRole('alert')
  expect(screen.queryByText(/No activity on this page/)).toBeNull()
  expect(screen.queryByText('private server error')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('No activity on this page for a/b.')
  expect(api.mock.calls.every(call => call.length === 1 && call[0] === '/agents/a%2Fb/worker-activity?limit=20')).toBe(true)
  console.log('Verified: failed/loading reads do not imply empty history; retry uses the authenticated read boundary.')
})

test.each(['agent', 'api'])('changing %s identity clears history and ignores the prior identity response', async change => {
  const pending = deferred<ReturnType<typeof page>>()
  const api = vi.fn().mockResolvedValueOnce(page('first', 'cursor')).mockReturnValueOnce(pending.promise).mockResolvedValue(page('second'))
  const other = vi.fn().mockResolvedValue(page('second'))
  const view = render(<WorkerActivityFeed api={api as Api} agentId="one" />)
  await screen.findByText('first answer')
  fireEvent.click(screen.getByRole('button', { name: 'Older activity' }))
  view.rerender(<WorkerActivityFeed api={(change === 'api' ? other : api) as Api} agentId={change === 'agent' ? 'two' : 'one'} />)
  expect(screen.queryByText('first answer')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Latest activity' })).toBeNull()
  await screen.findByText('second answer')
  await act(async () => pending.resolve(page('wrong identity')))
  expect(screen.queryByText('wrong identity answer')).toBeNull()
  console.log('Verified: agent and API identity changes reset pagination and discard late identity responses.')
})

test('out-of-order latest responses cannot replace newer results or introduce errors', async () => {
  const first = deferred<ReturnType<typeof page>>()
  const second = deferred<ReturnType<typeof page>>()
  const api = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise) as Api
  render(<WorkerActivityFeed api={api} agentId="one" />)
  act(() => workerHubChanged(api, 'Live'))
  await act(async () => second.resolve(page('newer')))
  await act(async () => first.reject(new Error('old failure')))
  expect(screen.getByText('newer answer')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText(/Board connection: Live/)).toBeTruthy()
  console.log('Verified: request ordering prevents an obsolete result or error overwriting the latest response.')
})

test('hub updates refresh latest activity without replacing a selected older page', async () => {
  const api = vi.fn().mockResolvedValueOnce(page('first', 'a/b?')).mockResolvedValueOnce(page('older')).mockResolvedValue(page('newest')) as Api
  render(<WorkerActivityFeed api={api} agentId="one" />)
  await screen.findByText('first answer')
  fireEvent.click(screen.getByRole('button', { name: 'Older activity' }))
  await screen.findByText('older answer')
  expect(vi.mocked(api).mock.calls[1][0]).toBe('/agents/one/worker-activity?limit=20&before=a%2Fb%3F')
  await act(async () => workerHubChanged(api, 'Live'))
  expect(screen.getByText('older answer')).toBeTruthy()
  expect(screen.queryByText('newest answer')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Latest activity' }))
  await screen.findByText('newest answer')
  expect(screen.queryByText('older answer')).toBeNull()
  console.log('Verified: live reload preserves selected history, and Latest activity restores the refreshed page.')
})

test('leaving pending history prevents its late result replacing latest activity', async () => {
  const older = deferred<ReturnType<typeof page>>()
  const api = vi.fn().mockResolvedValueOnce(page('first', 'cursor')).mockReturnValueOnce(older.promise).mockResolvedValue(page('latest')) as Api
  render(<WorkerActivityFeed api={api} agentId="one" />)
  await screen.findByText('first answer')
  fireEvent.click(screen.getByRole('button', { name: 'Older activity' }))
  fireEvent.click(screen.getByRole('button', { name: 'Latest activity' }))
  await screen.findByText('latest answer')
  await act(async () => older.resolve(page('late history')))
  expect(screen.queryByText('late history answer')).toBeNull()
  console.log('Verified: late history responses cannot change the selected latest page.')
})

test('run IDs deduplicate and untrusted content remains bounded plain text', async () => {
  const report = { ...row('unique'), status: 'running', answer: '<button>Start worker</button>', events: Array.from({ length: 62 }, () => ({ kind: '<b>tool</b>', text: 'x'.repeat(4200), at: null })) }
  const api = vi.fn().mockResolvedValue({ items: [report, report], hasMore: false, nextBefore: null })
  const view = render(<WorkerActivityFeed api={api as Api} agentId="one" />)
  await screen.findByText('<button>Start worker</button>')
  expect(screen.getAllByText('Working')).toHaveLength(1)
  expect(screen.getByRole('link', { name: 'Task #42' }).getAttribute('href')).toBe('#task/42')
  expect(screen.queryByRole('button', { name: 'Start worker' })).toBeNull()
  expect(view.container.querySelectorAll('li')).toHaveLength(60)
  expect(view.container.textContent).not.toContain('x'.repeat(4001))
  expect(screen.getByText(/earlier events omitted/)).toBeTruthy()
  expect(screen.getByText(/do not establish whether a worker is currently running/)).toBeTruthy()
  expect(view.container.querySelectorAll('time')).toHaveLength(3)
  console.log('Verified: duplicate runs render once; events and text are bounded, escaped, and cannot create controls.')
})

test('visible recovery polls every 15 seconds and stale data is disclosed after a failed refresh', async () => {
  vi.useFakeTimers()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const api = vi.fn().mockResolvedValue(page('saved')) as Api
  render(<WorkerActivityFeed api={api} agentId="one" />)
  await act(async () => {})
  await act(async () => { vi.advanceTimersByTime(15000) })
  expect(api).toHaveBeenCalledTimes(2)
  hidden.mockReturnValue(true)
  await act(async () => { vi.advanceTimersByTime(45000) })
  expect(api).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Latest activity may be stale.')).toBeTruthy()
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'))
  hidden.mockReturnValue(false)
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(api).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(screen.getByText('saved answer')).toBeTruthy()
  console.log('Verified: visible recovery polling pauses while hidden and stale/error states preserve cached reports honestly.')
})

 test('worker result envelopes display only their visible answer as escaped text', async () => {
  const api = vi.fn().mockResolvedValue({items:[{...row('envelope'),answer:JSON.stringify({outcome:'complete',question:'<button>Visible answer</button>',metadata:'hidden-envelope-metadata'})}],hasMore:false,nextBefore:null})
  render(<WorkerActivityFeed api={api as Api} agentId="worker" />)
  await screen.findByText('<button>Visible answer</button>')
  expect(screen.queryByText(/hidden-envelope-metadata/)).toBeNull()
  expect(screen.queryByRole('button', {name:'Visible answer'})).toBeNull()
  console.log('Verified: worker envelope answers remain escaped text and omit unrelated metadata.')
 })

test('long answers expand independently and remain bounded plain text', async () => {
 const answer = 'a'.repeat(4100) + '<button>tail</button>' + 'b'.repeat(13000)
 const api = vi.fn().mockResolvedValue({items:[{...row('long'),answer}],hasMore:false,nextBefore:null})
 const view=render(<WorkerActivityFeed api={api as Api} agentId="worker" />)
 const expand=await screen.findByRole('button',{name:'Show full answer'})
 expect(view.container.textContent).not.toContain('<button>tail</button>')
 fireEvent.click(expand)
 expect(screen.getByRole('button',{name:'Show less'}).getAttribute('aria-expanded')).toBe('true')
 expect(view.container.textContent).toContain('<button>tail</button>')
 expect(screen.queryByRole('button',{name:'tail'})).toBeNull()
 expect(view.container.textContent).not.toContain('b'.repeat(13000))
 fireEvent.click(screen.getByRole('button',{name:'Show less'}))
 expect(view.container.textContent).not.toContain('<button>tail</button>')
 console.log('Verified: answer expansion preserves escaping, preview collapse and the hard display bound.')
})


test('runtime envelopes render readable activity and distinguish unfinished work from acceptance', async () => {
  const entry = { ...row('runtime'), answer: JSON.stringify({outcome:'continue',question:'Need another pass'}) }
  entry.events = [{kind:'commandExecution',text:JSON.stringify({command:'npm test',aggregatedOutput:'3 tests passed',metadata:'hidden'}),at:null}]
  const api=vi.fn().mockResolvedValue({items:[entry],hasMore:false,nextBefore:null})
  render(<WorkerActivityFeed api={api as Api} agentId="worker" />)
  await screen.findByRole('heading',{name:'More work needed'})
  expect(screen.getByText('Need another pass')).toBeTruthy()
  expect(screen.getByText(/npm test/).textContent).toBe('npm test\n3 tests passed')
  expect(screen.queryByText(/hidden/)).toBeNull()
  expect(screen.queryByText(/Task accepted/)).toBeNull()
  console.log('Verified: structured activity reads as tool output; unfinished runs never imply task acceptance.')
})


test.each([['starting','Starting'],['cancellation-requested','Stop requested'],['interrupted','Interrupted']])('lifecycle %s remains visible without implying completion', async (status, label) => {
  const entry={...row('lifecycle'),status,answer:JSON.stringify({outcome:'complete',question:'Earlier answer'})}
  const api=vi.fn().mockResolvedValue({items:[entry],hasMore:false,nextBefore:null})
  render(<WorkerActivityFeed api={api as Api} agentId="worker" />)
  await screen.findByRole('heading',{name:label})
  expect(screen.queryByRole('heading',{name:'Finished'})).toBeNull()
  expect(screen.queryByRole('button',{name:'Prepare stop'})).toBeNull()
  console.log('Verified: lifecycle state overrides answer and does not invent a current control target.')
})
