import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { CodexWorkerUsage, type WorkerUsage } from './CodexWorkerUsage'
import { allowanceLabel } from './WorkerAllowanceBar'

afterEach(() => { cleanup(); vi.useRealTimers() })
const fixture = (): WorkerUsage => ({ schemaVersion: 1, agentId: 'worker', snapshot: { schemaVersion: 1, status: 'available', observedAt: new Date().toISOString(), windows: [{ limitId: 'codex', windowDurationMins: 300, usedPercent: 25, resetsAt: new Date(Date.now() + 600_000).toISOString() }] }, receivedAt: new Date().toISOString(), stale: false, staleAfterSeconds: 300, source: 'host-reported; not provider-verified' })

test.each([-1, 101, NaN, Infinity])('invalid percentage %s stays unknown in header and detail', async usedPercent => {
 const report=fixture(); report.snapshot!.windows[0].usedPercent=usedPercent
 render(<CodexWorkerUsage api={vi.fn().mockResolvedValue(report) as Api} agentId="worker" />)
 await screen.findByText(/Invalid allowance window/)
 expect(screen.queryByRole('meter')).toBeNull()
 expect(allowanceLabel(report,Date.now())).toBe('Unknown')
 console.log('Verified: invalid allowance is not clamped into usable capacity.')
})

test.each(['signed-out','unavailable','unsupported'] as const)('stale %s is historical in both views', async status => {
 const report=fixture(); report.snapshot!.status=status; report.snapshot!.observedAt=new Date(Date.now()-360000).toISOString()
 render(<CodexWorkerUsage api={vi.fn().mockResolvedValue(report) as Api} agentId="worker" />)
 await screen.findByText(/Last observation \(not current\)/)
 expect(allowanceLabel(report,Date.now())).toBe('Stale')
 console.log('Verified: old account status cannot precede freshness validation.')
})

test.each(['future','invalid-reset','zero-duration'])('%s cannot create a current allowance meter', async invalid => {
 const report=fixture()
 if(invalid==='future') report.snapshot!.observedAt=new Date(Date.now()+60000).toISOString()
 if(invalid==='invalid-reset') report.snapshot!.windows[0].resetsAt='not-a-date'
 if(invalid==='zero-duration') report.snapshot!.windows[0].windowDurationMins=0
 render(<CodexWorkerUsage api={vi.fn().mockResolvedValue(report) as Api} agentId="worker" />)
 await screen.findByText(/Observed/)
 expect(screen.queryByRole('meter')).toBeNull()
 expect(allowanceLabel(report,Date.now())).toBe(invalid==='future'?'Stale':'Unknown')
 console.log('Verified: future observations and malformed windows cannot imply current capacity.')
})

test('remaining percentage and reset reflect the reported window without implying tokens or executing work', async () => {
  const api = vi.fn().mockResolvedValue(fixture())
  render(<CodexWorkerUsage api={api as Api} agentId="worker" />)
  await screen.findByText('75% remaining')
  expect(screen.getByRole('meter').getAttribute('value')).toBe('75')
  expect(screen.getByText(/Next reported reset:/).textContent).toContain('minutes')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh allowance' }))
  await waitFor(() => expect(api).toHaveBeenCalledTimes(2))
  expect(api.mock.calls.every(args => args[0] === '/agents/worker/worker-usage' && args[1].signal instanceof AbortSignal)).toBe(true)
  console.log('Verified: allowance is a reported percentage; refresh only reads telemetry and cannot start or reset work.')
})

test('stale and elapsed-reset reports never appear as current capacity', async () => {
  const report = fixture(); report.snapshot!.observedAt = new Date(Date.now() - 360_000).toISOString()
  report.snapshot!.windows[0].resetsAt = new Date(Date.now() - 1_000).toISOString()
  render(<CodexWorkerUsage api={vi.fn().mockResolvedValue(report) as Api} agentId="worker" />)
  await screen.findByText(/Stale report/)
  expect(screen.queryByRole('meter')).toBeNull()
  expect(screen.getByText(/capacity is not assumed restored/)).toBeTruthy()
  console.log('Verified: old observations and elapsed reset times do not restore or imply usable quota.')
})

test('missing and unsupported reports do not become zero percent allowance', async () => {
  const report = fixture(); report.snapshot = null; report.receivedAt = null; report.stale = true
  const api = vi.fn().mockResolvedValueOnce(report).mockResolvedValueOnce({ ...fixture(), snapshot: { ...fixture().snapshot, status: 'unsupported', windows: [] } })
  render(<CodexWorkerUsage api={api as Api} agentId="worker" />)
  await screen.findByText(/No account report yet/)
  expect(screen.queryByRole('meter')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh allowance' }))
  await screen.findByText('This Codex version does not report account allowance')
  expect(screen.queryByRole('meter')).toBeNull()
  console.log('Verified: missing provider support and absent observations stay unknown rather than zero.')
})

test('late responses from a previously selected agent cannot disclose its quota', async () => {
  let finish!: (r: WorkerUsage) => void
  const api = vi.fn().mockImplementationOnce(() => new Promise(r => { finish = r })).mockResolvedValueOnce({ ...fixture(), agentId: 'other', snapshot: null })
  const { rerender } = render(<CodexWorkerUsage api={api as Api} agentId="worker" />)
  rerender(<CodexWorkerUsage api={api as Api} agentId="other" />)
  await screen.findByText(/No account report yet/)
  finish(fixture())
  await waitFor(() => expect(screen.queryByRole('meter')).toBeNull())
  console.log('Verified: navigation cancels presentation of a previous agent’s late telemetry.')
})

const deferred = <T,>() => {
 let resolve!: (value:T)=>void
 let reject!: (reason:Error)=>void
 const promise = new Promise<T>((yes,no)=>{resolve=yes;reject=no})
 return {promise,resolve,reject}
}

test.each(['success','failure'])('slow body %s remains single-flight across polling and manual refresh', async outcome => {
 vi.useFakeTimers()
 const body=deferred<WorkerUsage>()
 const api=vi.fn().mockResolvedValueOnce(fixture()).mockImplementationOnce(async()=>{
  await Promise.resolve() // Headers have arrived; the decoded body is still pending.
  return body.promise
 }).mockResolvedValue(fixture())
 render(<CodexWorkerUsage api={api as Api} agentId="worker"/>)
 await act(async()=>{})
 fireEvent.click(screen.getByRole('button',{name:'Refresh allowance'}))
 fireEvent.click(screen.getByRole('button',{name:'Reading report\u2026'}))
 await act(async()=>vi.advanceTimersByTime(45000))
 expect(api).toHaveBeenCalledTimes(2)
 expect(screen.getByText(/Showing the previous report/)).toBeTruthy()
 expect(screen.getByText('75% remaining at last observation (not current)')).toBeTruthy()
 expect(screen.queryByRole('meter')).toBeNull()
 await act(async()=>{
  if(outcome==='success') body.resolve(fixture())
  else body.reject(new Error('body failed'))
 })
 if(outcome==='failure') {
  expect(screen.getByRole('alert').textContent).toContain('current allowance is unknown')
  expect(screen.getByText('75% remaining at last observation (not current)')).toBeTruthy()
  expect(screen.queryByRole('meter')).toBeNull()
 } else expect(screen.getByRole('meter')).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Refresh allowance'}))
 await act(async()=>{})
 expect(api).toHaveBeenCalledTimes(3)
 expect(screen.queryByRole('alert')).toBeNull()
 expect(screen.getByRole('meter')).toBeTruthy()
 console.log(`Verified: slow body ${outcome} keeps one read in flight, retains historical evidence, and permits a complete retry.`)
})

for(const change of ['worker','API'] as const) {
 test.each(['success','failure'])(`${change} changes clear the previous report and reject late refresh %s`, async outcome=>{
  const late=deferred<WorkerUsage>()
  const replacement=deferred<WorkerUsage>()
  const original=fixture(); original.snapshot!.maskedEmail='old***@example.com'
  const api=vi.fn().mockResolvedValueOnce(original).mockReturnValueOnce(late.promise).mockReturnValue(replacement.promise)
  const nextApi=change==='API'?vi.fn().mockReturnValue(replacement.promise):api
  const view=render(<CodexWorkerUsage api={api as Api} agentId="worker"/>)
  await screen.findByText('old***@example.com')
  fireEvent.click(screen.getByRole('button',{name:'Refresh allowance'}))
  view.rerender(<CodexWorkerUsage api={nextApi as Api} agentId={change==='worker'?'other':'worker'}/>)
  expect(screen.queryByText('old***@example.com')).toBeNull()
  expect(screen.queryByRole('meter')).toBeNull()
  expect(api.mock.calls[1][1].signal.aborted).toBe(true)
  const next=fixture();next.agentId=change==='worker'?'other':'worker';next.snapshot!.windows[0].usedPercent=60
  await act(async()=>replacement.resolve(next))
  await act(async()=>{if(outcome==='success') late.resolve(original);else late.reject(new Error('old account failed'))})
  expect(screen.getByText('40% remaining')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText('old***@example.com')).toBeNull()
  console.log(`Verified: ${change} switches clear private prior evidence immediately and ignore old read results.`)
 })
}

test('hidden views do not poll but an in-flight read completes and visible polling recovers', async()=>{
 vi.useFakeTimers()
 const body=deferred<WorkerUsage>()
 const api=vi.fn().mockReturnValueOnce(body.promise).mockResolvedValue(fixture())
 const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true)
 try {
  render(<CodexWorkerUsage api={api as Api} agentId="worker"/>)
  await act(async()=>vi.advanceTimersByTime(45000))
  expect(api).toHaveBeenCalledTimes(1)
  await act(async()=>body.resolve(fixture()))
  expect(screen.getByRole('meter')).toBeTruthy()
  await act(async()=>vi.advanceTimersByTime(30000))
  expect(api).toHaveBeenCalledTimes(1)
  hidden.mockReturnValue(false)
  await act(async()=>vi.advanceTimersByTime(15000))
  expect(api).toHaveBeenCalledTimes(2)
  console.log('Verified: hidden views avoid polling without abandoning pending reads; visible polling resumes.')
 }finally {hidden.mockRestore()}
})

test('a different worker response is rejected without disclosing its account', async()=>{
 const wrong=fixture();wrong.agentId='other';wrong.snapshot!.maskedEmail='private***@example.com'
 render(<CodexWorkerUsage api={vi.fn().mockResolvedValue(wrong) as Api} agentId="worker"/>)
 await screen.findByRole('alert')
 expect(screen.queryByText('private***@example.com')).toBeNull()
 expect(screen.queryByRole('meter')).toBeNull()
 console.log('Verified: mismatched worker telemetry is an error, never account information.')
})
