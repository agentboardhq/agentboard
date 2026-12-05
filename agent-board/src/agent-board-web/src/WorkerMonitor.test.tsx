import { workerHubChanged } from './workerHub'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { WorkerMonitor, recentRuntime } from './WorkerMonitor'
import type { Api } from './api'

function expectReadOnly(calls: readonly (readonly [string, RequestInit?])[]) {
 expect(calls.length).toBeGreaterThan(0)
 for (const [path, options] of calls) {
  // Cancellation is a read option too; argument count cannot distinguish it from a write.
  expect((options?.method ?? 'GET').toUpperCase(), `Unexpected mutation request to ${path}`).toBe('GET')
  expect(options?.body == null, `Unexpected request body sent to ${path}`).toBe(true)
 }
}

test('opening a worker from its agent card loads that identity without a selector', async () => {
 const api = vi.fn(async (path: string) => path === '/provisioning/runtime-reports' ? [] : {agentId:'one',snapshot:null,stale:true}) as Api
 render(<WorkerMonitor api={api} agents={['one']} agentId="one" onBack={() => {}}/>)
 expect(screen.getByRole('heading', {name:'one · Worker monitor'})).toBeTruthy()
 expect(screen.queryByLabelText('Worker identity')).toBeNull()
 await waitFor(() => expect(vi.mocked(api).mock.calls.some(([path]) => path === '/agents/one/worker-status')).toBe(true))
 expect(screen.queryByRole('button', {name:'Read latest runtime reports'})).toBeNull()
 console.log('Verified: worker detail opens the chosen agent and loads status without report-selection steps.')
})
afterEach(cleanup)

test('task-local waiting and review remain visible alongside a listening host', async () => {
 const timestamp = new Date().toISOString()
 const panel = selectWorker(lifecycleApi('listening', {snapshot: {status:'listening', observedAt:timestamp, harness:'codex', mode:'execute', taskId:null,
  taskQueue: {items:[{taskId:1,state:'waiting',turnsUsed:2,turnAllowance:10},{taskId:2,state:'review'},{taskId:3,state:'ready',turnsUsed:0}], total:4,truncated:true}}}) as Api)
 await panel.findByText('Host reported: Listening for work')
 const queue = screen.getByRole('region', {name:'Task queue'})
 expect(queue.closest('details')).toBeNull()
 expect(queue.textContent).toContain('Waiting for clarification')
 expect(queue.textContent).toContain('Awaiting review')
 expect(queue.textContent).toContain('Queued for eligibility checks')
 expect(queue.textContent).toContain('0 turns used')
 expect(queue.textContent).toContain('Showing 3 of 4 tasks')
 expect(within(queue).getByRole('link', {name:'Task #1'}).getAttribute('href')).toBe('#task/1')
 console.log('Verified: mixed task states do not imply that the listening host is globally blocked.')
})

function lifecycleApi(status: string, overrides: Record<string, unknown> = {}) {
 const timestamp = new Date().toISOString()
 return vi.fn(async (path: string) => path === '/provisioning/runtime-reports' ? [] : path.endsWith('/worker-status') ? {
  agentId: 'one', snapshot: { status, observedAt: timestamp, harness: 'codex', mode: 'execute', taskId: 42 },
  receivedAt: timestamp, stale: false, ...overrides,
 } : { agentId: 'one', snapshot: null, stale: true })
}

function selectWorker(api: Api) {
 render(<WorkerMonitor api={api} agents={['one']} onBack={() => {}} />)
 fireEvent.change(screen.getByLabelText('Worker identity'), { target: { value: 'one' } })
 return within(screen.getByRole('article', { name: 'Host lifecycle status' }))
}

test.each([
 ['listening', 'Host reported: Listening for work'], ['working', 'Host reported: Working'],
 ['awaiting-input', 'Host reported: Waiting for attention'], ['stopped', 'Host reported: Stopped'],
 ['failed', 'Host reported: Failed'], ['unknown', 'Current process status: unknown'],
 ['new-host-state', 'Current process status: unknown'],
])('fresh lifecycle %s has a readable label and separate timestamp provenance', async (status, label) => {
 const panel = selectWorker(lifecycleApi(status) as Api)
 await panel.findByText(/Recent report/)
 expect(panel.getByText(label)).toBeTruthy()
 expect(panel.getByText(/Host observed:/).querySelectorAll('time')).toHaveLength(2)
 expect(panel.getByText(/Board received:/)).toBeTruthy()
 expect(panel.getByText(/not an execution result, task acceptance or account allowance/)).toBeTruthy()
 console.log('Verified: fresh lifecycle labels preserve process meaning and identify observation and receipt times.')
})

test.each(['old', 'future', 'missing', 'invalid', 'server-stale', 'wrong-identity'])('lifecycle freshness rejects %s evidence', async reason => {
 const now = Date.now()
 const badTime = reason === 'old' ? new Date(now - 360000).toISOString() : reason === 'future' ? new Date(now + 60000).toISOString() : reason === 'missing' ? null : 'invalid'
 // Either clock can make an otherwise recent report unsafe to present as current.
 for (const field of ['observedAt', 'receivedAt']) {
  const overrides = reason === 'server-stale' ? { stale: true } : reason === 'wrong-identity' ? { agentId: 'other' } : field === 'receivedAt' ? { receivedAt: badTime } : {
   snapshot: { status: 'working', observedAt: badTime, harness: 'codex', mode: 'execute', taskId: 42 },
  }
  const api = lifecycleApi('working', overrides)
  const panel = selectWorker(api as Api)
  await waitFor(() => expect(api.mock.calls.some(([path]) => path.endsWith('/worker-status'))).toBe(true))
  if (reason === 'wrong-identity') await panel.findByText(/No lifecycle report yet/)
  else await panel.findByText(/stale or invalid report/)
  expect(panel.getByText('Current process status: unknown')).toBeTruthy()
  expect(panel.queryByText('Host reported: Working')).toBeNull()
  if (reason === 'wrong-identity') expect(panel.queryByText(/Last reported status/)).toBeNull()
  else expect(panel.getByText('Last reported status (historical): Working')).toBeTruthy()
  expect(panel.queryByText(/Invalid Date/)).toBeNull()
  cleanup()
 }
 console.log('Verified: stale, future, absent, invalid and mismatched lifecycle evidence cannot claim a current process state.')
})

test('failed lifecycle read shows unknown rather than inferring process failure', async () => {
 const api = vi.fn(async (path: string) => {
  if (path.endsWith('/worker-status')) throw new Error('offline')
  return path === '/provisioning/runtime-reports' ? [] : { agentId: 'one', snapshot: null, stale: true }
 })
 const panel = selectWorker(api as Api)
 await panel.findByRole('alert')
 expect(panel.getByText('Current process status: unknown')).toBeTruthy()
 expect(panel.queryByText('Host reported: Failed')).toBeNull()
 expectReadOnly(api.mock.calls)
 console.log('Verified: a failed status read stays unknown and never becomes a host execution result or write.')
})
test('runtime freshness rejects old and future observations', () => {
 const row = { agentId:'one',state:'running',detail:'test',createdAt:new Date(1000).toISOString(),basis:'agent-self-report' }
 expect(recentRuntime(row,2000)).toBe(true)
 expect(recentRuntime(row,500)).toBe(false)
 expect(recentRuntime(row,400000)).toBe(false)
 expect(recentRuntime(undefined,2000)).toBe(false)
 console.log('Verified: stale, missing and future runtime reports cannot claim current process state.')
})
test('monitor isolates identities, marks missing status unknown and only performs reads', async () => {
 const api=vi.fn(async (path:string) => path==='/provisioning/runtime-reports' ? [{agentId:'one',state:'running',detail:'one-only-detail',createdAt:new Date().toISOString(),basis:'agent-self-report'}] : path.endsWith('/worker-status') ? {agentId:path.split('/')[2],snapshot:path.includes('/one/')?{status:'listening',observedAt:new Date().toISOString(),harness:'codex',mode:'review',taskId:null}:null,receivedAt:new Date().toISOString(),stale:false} : {schemaVersion:1,agentId:path.split('/')[2],snapshot:null,receivedAt:null,stale:true,staleAfterSeconds:300,source:'host'})
 render(<WorkerMonitor api={api as Api} agents={['one','two']} onBack={()=>{}}/>)
 fireEvent.change(screen.getByLabelText('Worker identity'),{target:{value:'one'}})
 await screen.findByText('Host reported: Listening for work')
 expect(screen.getByText('one-only-detail')).toBeTruthy()
 expect(screen.queryByText(/No saved runtime history/)).toBeNull()
 fireEvent.change(screen.getByLabelText('Worker identity'),{target:{value:'two'}})
 await waitFor(()=>expect(screen.queryByText('one-only-detail')).toBeNull())
 expect(screen.getByText('Current process status: unknown')).toBeTruthy()
 expect(screen.getByText('No saved runtime history for two within the latest 200 board reports.')).toBeTruthy()
 expect(screen.queryByRole('button',{name:/start worker|stop worker/i})).toBeNull()
 expectReadOnly(api.mock.calls)
 console.log('Verified: worker selection isolates history and quota; no process commands or writes exist.')
})

test('stale lifecycle cannot claim running even when its last state is working', async () => {
 const api=vi.fn(async(path:string)=>path==='/provisioning/runtime-reports'?[]:path.endsWith('/worker-status')?{agentId:'one',snapshot:{status:'working',observedAt:new Date(Date.now()-360000).toISOString(),harness:'codex',mode:'review',taskId:42},receivedAt:new Date().toISOString(),stale:true}:{agentId:'one',snapshot:null,stale:true})
 render(<WorkerMonitor api={api as Api} agents={['one']} onBack={()=>{}}/>)
 fireEvent.change(screen.getByLabelText('Worker identity'),{target:{value:'one'}})
 await screen.findByText(/stale or invalid report/)
 expect(screen.queryByText('Host reported: Working')).toBeNull()
 expect(screen.getByText('Current process status: unknown')).toBeTruthy()
 console.log('Verified: lifecycle staleness overrides working state independently of allowance and history.')
})


test('fresh awaiting-input status explains attention without requiring an answer', async()=>{
 const api=vi.fn(async(path:string)=>path==='/provisioning/runtime-reports'?[]:path.endsWith('/worker-status')?{agentId:'one',snapshot:{status:'awaiting-input',observedAt:new Date().toISOString(),harness:'codex',mode:'execute',taskId:42},receivedAt:new Date().toISOString(),stale:false}:{agentId:'one',snapshot:null,stale:true})
 render(<WorkerMonitor api={api as Api} agents={['one']} onBack={()=>{}}/>)
 fireEvent.change(screen.getByLabelText('Worker identity'),{target:{value:'one'}})
 await screen.findByText('Host reported: Waiting for attention')
 expect(screen.getByText(/may involve review, exhausted allowance or permission/)).toBeTruthy()
 expect(screen.getByText(/Its chat may contain details/)).toBeTruthy()
 expect(screen.queryByText(/reply to the relevant question|Waiting for your answer/)).toBeNull()
 expect(screen.queryByText('Host reported: Working')).toBeNull()
 console.log('Verified: fresh clarification state is waiting, not active work or unverified completion.')
})

test('hub updates refresh lifecycle and stale waiting reports cannot request an answer', async () => {
 const api = lifecycleApi('awaiting-input') as Api
 const panel = selectWorker(api)
 await panel.findByRole('button', {name:'Open worker chat'})
 expect(panel.getByRole('link', {name:'Task #42'}).getAttribute('href')).toBe('#task/42')
 vi.mocked(api).mockImplementation(async (path: string) => path.endsWith('/worker-status') ? {agentId:'one', snapshot:{status:'awaiting-input', observedAt:new Date(0).toISOString(), harness:'codex', mode:'execute', taskId:42}, receivedAt:new Date().toISOString(), stale:true} : [])
 act(() => workerHubChanged(api, 'Live'))
 await panel.findByText(/stale or invalid report/)
 expect(panel.getByText('Last reported status (historical): Waiting for attention')).toBeTruthy()
 expect(panel.getByText('Current process status: unknown')).toBeTruthy()
 expect(panel.queryByRole('button', {name:'Open worker chat'})).toBeNull()
 console.log('Verified: hub updates refresh status without treating stale waiting evidence as a current request.')
})

test.each(['empty', 'failed'])('saved history does not claim emptiness while loading or after a %s read fails', async outcome => {
 let finish!: (rows: []) => void
 let fail!: (error: Error) => void
 const history = new Promise<[]>((resolve, reject) => { finish = resolve; fail = reject })
 const statusApi = lifecycleApi('listening')
 const api = vi.fn((path: string) => path === '/provisioning/runtime-reports' ? history : statusApi(path)) as Api
 selectWorker(api)
 await screen.findByText('Host reported: Listening for work')
 expect(screen.queryByText(/No saved runtime history/)).toBeNull()
 await act(async () => { if (outcome === 'empty') finish([]); else fail(new Error('offline')) })
 if (outcome === 'empty') expect(screen.getByText('No saved runtime history for one within the latest 200 board reports.')).toBeTruthy()
 else {
  expect(screen.getByText('Saved runtime history unavailable. Live status, allowance and chat are reported separately.')).toBeTruthy()
  expect(screen.queryByText(/No saved runtime history/)).toBeNull()
 }
 console.log('Verified: selected-worker empty history requires a successful read and never masks loading or failure.')
})

test('failed history preserves fresh lifecycle and retries without restarting the worker', async () => {
 const statusApi = lifecycleApi('working')
 let historyReads = 0
 const api = vi.fn(async (path: string) => {
  if (path !== '/provisioning/runtime-reports') return statusApi(path)
  if (++historyReads === 1) throw new Error('history offline')
  return [{agentId:'one',state:'finished',detail:'Recovered history',createdAt:new Date().toISOString(),basis:'agent-self-report'}]
 }) as Api
 const panel = selectWorker(api)
 await screen.findByRole('button', {name:'Retry history'})
 expect(panel.getByText('Host reported: Working')).toBeTruthy()
 expect(screen.queryByText('Current process status: unknown')).toBeNull()
 expect(screen.queryByText(/No saved runtime history/)).toBeNull()
 fireEvent.click(screen.getByRole('button', {name:'Retry history'}))
 await screen.findByText('Recovered history')
 expect(screen.queryByRole('button', {name:'Retry history'})).toBeNull()
 expect(panel.getByText('Host reported: Working')).toBeTruthy()
 expectReadOnly(vi.mocked(api).mock.calls)
 console.log('Verified: a failed history read preserves fresh lifecycle and read-only retry restores saved history.')
})


test('chat workspace keeps diagnostics and old runtime history collapsed', async () => {
 const api = vi.fn(async (path: string) => path === '/channels' || path === '/provisioning/runtime-reports' ? [] : path.includes('worker-activity') ? {items:[],hasMore:false} : {agentId:'one',snapshot:null,stale:true}) as Api
 const {container} = render(<WorkerMonitor api={api} agents={['one']} agentId="one" onBack={() => {}} />)
 await waitFor(() => expect(container.querySelector('.worker-chat-pane textarea')).toBeTruthy())
 const diagnostics = Array.from(container.querySelectorAll('details.worker-diagnostics'))
 expect(diagnostics).toHaveLength(3)
 expect(diagnostics.every(node => !node.hasAttribute('open'))).toBe(true)
 expect(container.querySelector('.worker-workspace-grid .worker-chat-pane')).toBeTruthy()
 expect(container.querySelector('.worker-workspace-grid .worker-run-pane')).toBeTruthy()
 console.log('Verified: chat and current activity share a workspace while diagnostics and old runtime reports start collapsed.')
})


test('live controls follow shared host freshness and reappear after verified reconnect', async () => {
  const stamp = new Date().toISOString()
  let stale = false
  const api = vi.fn(async (path: string) => {
    if (path === '/provisioning/runtime-reports') return []
    if (path === '/whoami') return { agentId: null, localAdminToken: true, isAdmin: true }
    if (path.endsWith('/worker-status')) return { agentId: 'one', snapshot: { status: 'working', observedAt: stamp, harness: 'codex', mode: 'execute', taskId: 42 }, receivedAt: stamp, stale }
    if (path.includes('/worker-activity')) return { items: [{ runId: 'e91a2322-a5e1-43ed-ad50-c8be1cf455ec', sequence: 1, taskId: 42, status: 'running', observedAt: stamp, receivedAt: stamp, events: [], answer: '', control: { messageId: 77, channel: '', mode: 'run', canSteer: true, transport: 'conversation' } }], hasMore: false, nextBefore: null }
    return { items: [], hasMore: false, nextCursor: null }
  })
  render(<WorkerMonitor api={api as Api} agents={['one']} agentId="one" onBack={() => {}}/>)
  await screen.findByRole('button', { name: 'Prepare stop' })
  stale = true
  act(() => workerHubChanged(api as Api, 'Live'))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Prepare stop' })).toBeNull())
  stale = false
  act(() => workerHubChanged(api as Api, 'Live'))
  await screen.findByRole('button', { name: 'Prepare stop' })
  fireEvent.click(screen.getByRole('button', { name: 'Prepare stop' }))
  await screen.findByRole('button', { name: 'Send stop request' })
  expectReadOnly(api.mock.calls)
  console.log('Verified: host freshness and live controls agree across reconnect; preparing a conversation stop performs no write.')
})


test('visible task queue becomes historical and recovers without replaying work', async () => {
 const timestamp = new Date().toISOString()
 let stale = false
 let state = 'waiting'
 const api = vi.fn(async (path: string) => path === '/provisioning/runtime-reports' ? [] : path.endsWith('/worker-status') ? {
  agentId:'one', receivedAt:timestamp, stale, snapshot:{status:'listening', observedAt:timestamp, harness:'codex', mode:'execute', taskId:null,
   taskQueue:{items:[{taskId:7,state,turnsUsed:2,turnAllowance:10}],total:1,truncated:false}},
 } : {items:[],hasMore:false}) as Api
 render(<WorkerMonitor api={api} agents={['one']} agentId="one" onBack={() => {}}/>)
 const queue = within(screen.getByRole('region', {name:'Task queue'}))
 await queue.findByText(/Waiting for clarification/)
 expect(screen.getByRole('region', {name:'Task queue'}).closest('details')).toBeNull()
 stale = true
 act(() => workerHubChanged(api, 'Live'))
 await queue.findByText('Historical snapshot — current task states are unknown.')
 expect(queue.getByText(/2 turns used of 10/)).toBeTruthy()
 stale = false; state = 'review'
 act(() => workerHubChanged(api, 'Live'))
 await queue.findByText(/Awaiting review/)
 expect(queue.queryByText(/Historical snapshot/)).toBeNull()
 expect(queue.queryByRole('button')).toBeNull()
 const refresh = await screen.findByRole('button', {name:'Refresh saved history'})
 expect(refresh.closest('details')?.querySelector('summary')?.textContent).toBe('Saved runtime history')
 expectReadOnly(vi.mocked(api).mock.calls)
 console.log('Verified: task queue is visible beside activity, stale reports stay historical and reconnect only reads state.')
})


test('a snapshot observed after mount is fresh immediately without waiting for the timer', async () => {
 let clock = Date.parse('2026-11-08T00:00:00Z')
 const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
 let deliver!: (value: unknown) => void
 const response = new Promise(resolve => { deliver = resolve })
 const api = vi.fn(async (path: string) => path.endsWith('/worker-status') ? response : path === '/provisioning/runtime-reports' ? [] : {items:[],hasMore:false}) as Api
 try {
  render(<WorkerMonitor api={api} agents={['one']} agentId="one" onBack={() => {}}/>)
  clock += 1000
  const stamp = new Date(clock).toISOString()
  await act(async () => { deliver({agentId:'one',receivedAt:stamp,stale:false,snapshot:{status:'listening',observedAt:stamp,harness:'codex',mode:'execute',taskId:null,taskQueue:{items:[],total:0,truncated:false}}}); await response })
  const queue = within(screen.getByRole('region', {name:'Task queue'}))
  expect(queue.getByRole('heading', {name:'Task states'})).toBeTruthy()
  expect(queue.queryByText(/Historical snapshot/)).toBeNull()
  expect(screen.queryByRole('button', {name:/^Refresh$/})).toBeNull()
  console.log('Verified: new queue reports use the render-time clock and no misleading global refresh remains.')
 } finally { cleanup(); now.mockRestore() }
})


test('legacy monitor offers a separate return to the selected assistant without resetting its identity',async()=>{
 const api=vi.fn(async(path:string)=>path==='/provisioning/runtime-reports'?[]:{agentId:'codex-worker-one',snapshot:null,stale:true}) as Api
 const assistant=vi.fn(),agents=vi.fn()
 render(<WorkerMonitor api={api} agents={['codex-worker-one']} agentId="codex-worker-one" onBack={agents} onAssistant={assistant}/>)
 fireEvent.click(screen.getByRole('button',{name:'Back to assistant chats'}))
 expect(assistant).toHaveBeenCalledOnce();expect(agents).not.toHaveBeenCalled()
 expect(screen.getByRole('heading',{name:'codex-worker-one · Worker monitor'})).toBeDefined()
 console.log('Verified: legacy monitor exposes a distinct assistant return, keeping its selected identity and the agent-directory return separate.')
})
