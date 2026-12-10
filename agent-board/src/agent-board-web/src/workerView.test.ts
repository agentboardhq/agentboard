/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'

const assets = resolve(process.cwd(), '../../integrations/codex-plugin/agentboard/assets')
const html = readFileSync(resolve(assets, 'live-view.html'), 'utf8')
const script = readFileSync(resolve(assets, 'live-view.js'), 'utf8')
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const request = (id: number) => ({ id, sender: 'coordinator', body: 'Do task #7', status: 'completed', created_at: '2026-09-18T12:00:00Z',
  references: [{ kind: 'task', target: '7', token: '#7', exists: true, label: 'Task seven' }],
  preview: { title: 'Request ^' + id, detail: 'Saved request', observed: '2026-09-18T12:00:00Z' },
  run: { status: 'completed', label: 'Task #7 · Request ^' + id, answer: 'Saved answer', started_at: 100, ended_at: 105,
    task_snapshot: { id: 7, title: 'Task seven', body: 'Task description', state: 'claimed', assignee: 'worker' },
    items: [{ kind: 'commandExecution', event: 'completed', at: 101, detail: { command: 'echo <script>literal</script>', stdout: '', exitCode: 0 } }] } })
const state = (id = 2) => ({ agent: 'worker', status: 'Stopped', mode: 'execute', attempts: 1, limit: 2, reports_pending: 0,
  observed_at: 100, board_url: 'https://board.example', running: false, requests: [request(id)], has_more: false })

async function start(search: string, data: (path: string) => unknown) {
  vi.useFakeTimers()
  document.body.innerHTML = html.replace(/<script[\s\S]*?<\/script>/g, '')
  history.replaceState(null, '', '/' + search + '#private-fixture-key')
  vi.stubGlobal('renderMarkdown', (target: HTMLElement & { markdownSource?: string }, text: string) => {
    if (target.markdownSource === text) return
    target.markdownSource = text; target.textContent = text
  })
  const fetch = vi.fn(async (path: string) => {
    if (path.startsWith('/api/events?')) await new Promise(resolve => setTimeout(resolve, 2000))
    return { ok: true, json: async () => data(path) }
  })
  vi.stubGlobal('fetch', fetch)
  new Function(script)()
  await flush()
  return fetch
}
afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren(); sessionStorage.clear()
})

test('two workers navigate independently to dedicated handled requests and back to overview', async () => {
  const fetch = await start('', path => path === '/api/workers' ? { workers: [
    { id: 'current', agent: 'worker', status: 'Listening', mode: 'execute' },
    { id: 'history', agent: 'previous-worker', status: 'Historical', mode: 'review' },
  ] } : state())
  expect(screen.getByText('@previous-worker · Historical · review')).toBeTruthy()
  fireEvent.click(screen.getAllByRole('button', { name: 'Handled / finished requests' })[2])
  await flush()
  expect(location.search).toBe('?worker=history&view=handled')
  expect(fetch.mock.calls.some(([path]) => path.includes('worker=history&view=handled'))).toBe(true)
  expect(screen.getByText('Saved answer')).toBeTruthy()
  expect(document.getElementById('overview')!.hidden).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Workers' })); await flush()
  expect(document.getElementById('overview')!.hidden).toBe(false)
  expect(location.hash).toBe('')
  console.log('Verified: multiple workers retain distinct routes, handled requests are a dedicated view, and back navigation exposes the overview without a token in the URL.')
})

test('tool detail uses terminal blocks with safe text, empty versus unavailable output and accessible saved previews', async () => {
  await start('?worker=current&view=handled', () => state())
  const command = document.querySelector('#events details:last-of-type') as HTMLDetailsElement
  fireEvent.click(command.querySelector('summary')!)
  expect(command.textContent).toContain('exit 0')
  expect(command.querySelector('.terminal')?.textContent).toBe('echo <script>literal</script>')
  expect(command.textContent).toContain('(empty output)')
  expect(command.textContent).toContain('Unavailable: runtime did not provide this field.')
  expect(command.querySelector('script')).toBeNull()
  const link = screen.getByRole('link', { name: '#7' })
  expect(link.getAttribute('href')).toBe('https://board.example/#task/7')
  expect(link.getAttribute('href')).not.toContain('private-fixture-key')
  fireEvent.focusIn(link)
  expect(screen.getByRole('dialog').textContent).toContain('claimed · Assignee: worker')
  expect(screen.getByRole('dialog').textContent).toContain('not current board state')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  console.log('Verified: commands/output render as literal terminal text; empty and unavailable remain distinct; focus previews are saved-state labeled and board links contain no private viewer key.')
})

test('a retained old request has a reloadable detail link and an empty filter clears previous output', async () => {
  let empty = false
  const fetch = await start('?worker=history&view=all&request=3', () => empty ? { ...state(), requests: [] } : state(3))
  expect(fetch.mock.calls[0][0]).toContain('before=4')
  expect(screen.getByRole('link', { name: 'Link to this local request / run' }).getAttribute('href')).toBe('?worker=history&view=all&request=3')
  empty = true
  fireEvent.change(document.getElementById('filter')!, { target: { value: 'pending' } }); await flush()
  expect(screen.getByText('No requests match this view.')).toBeTruthy()
  expect(screen.queryByText('Saved answer')).toBeNull()
  console.log('Verified: old request links reload the appropriate bounded page, and empty filters clear previous answers instead of implying a match.')
})


test('expanded command details stay open while fresh activity and answers arrive', async () => {
  let updated = false
  await start('?worker=current&view=handled', () => {
    const data = state()
    if (updated) {
      data.requests[0].run.answer = 'New progress'
      data.requests[0].run.items.push({ kind: 'commandExecution', event: 'completed', at: 102, detail: { command: 'echo second', stdout: 'second output', exitCode: 0 } })
    }
    return data
  })
  const detail = document.querySelector('#events details:last-of-type') as HTMLDetailsElement
  detail.open = true
  updated = true
  await vi.advanceTimersByTimeAsync(2000); await flush()
  expect(screen.getByText('New progress')).toBeTruthy()
  expect(screen.getByText('second output')).toBeTruthy()
  expect(document.querySelector('#events details[data-key="/completed/101"]')?.hasAttribute('open')).toBe(true)
  console.log('Verified: live updates preserve expanded command details without freezing fresh answers or activity.')
})


test('repeated references produce one preview link per board target', async () => {
  await start('?worker=current&view=handled', () => {
    const data = state()
    data.requests[0].references.push(data.requests[0].references[0])
    return data
  })
  await vi.advanceTimersByTimeAsync(6000); await flush()
  expect(screen.getAllByRole('link', { name: '#7' })).toHaveLength(1)
  console.log('Verified: repeated task references produce one canonical preview link.')
})


test('sessions sharing an agent identity appear in one worker card with accessible history', async () => {
  await start('', () => ({ workers: [
    { id: 'old', agent: 'maintainer', label: 'Earlier pilot', status: 'Historical', mode: 'execute' },
    { id: 'current', agent: 'maintainer', status: 'Listening', mode: 'execute' },
    { id: 'quality', agent: 'quality', status: 'Listening', mode: 'execute' },
  ] }))
  expect(document.querySelectorAll('.worker-card')).toHaveLength(2)
  // `exact` is a ByText option and not a ByRole one; a string `name` is already matched in full, so
  // this asserts what it always meant to. It typechecked nowhere -- it broke `tsc -b`, and with it the
  // image build, which runs `npm run build`.
  expect(screen.getAllByRole('heading', { name: 'maintainer' })).toHaveLength(1)
  expect(screen.getByText('@maintainer · Listening · execute')).toBeTruthy()
  const history = document.querySelector('#workers details') as HTMLDetailsElement
  history.open = true; fireEvent(history, new Event('toggle'))
  await vi.advanceTimersByTimeAsync(4000); await flush()
  expect((document.querySelector('#workers details') as HTMLDetailsElement).open).toBe(true)
  expect(screen.getByText('Earlier pilot · Historical')).toBeTruthy()
  console.log('Verified: one worker card per agent identity preserves access to previous sessions across refreshes.')
})

// #102: the page formats the durations the local service measured and computes none of its own, so what
// matters here is that each measured state reads as itself -- counting, finished, idle, a lower bound for a
// run nobody saw end -- and that a stopped worker shows nothing counting at all.
const timed = (over: Record<string, unknown>) => ({ ...state(3), ...over })
const timedRequest = (timing: Record<string, unknown>, run: Record<string, unknown>) =>
  ({ ...request(3), status: 'dispatched', timing, run: { ...request(3).run, ...run } })

test('a working worker shows how long the run has been going, how long it waited, and that it is wall clock', async () => {
  await start('?worker=current&view=all', () => timed({ status: 'Working', running: true,
    timers: { clock: 'wall', observed_at: 1000, working_since: 748, working_seconds: 252, idle_since: null, idle_seconds: null },
    requests: [timedRequest({ received_at: 700, started_at: 748, finished_at: null, queued_seconds: 48, wall_seconds: 252, counting: true,
      attempts: 1, attempts_wall_seconds: 252, attempts_incomplete: false }, { status: 'running', ended_at: undefined, timing: { wall_seconds: 252, counting: true } })] }))
  expect(document.getElementById('freshness')!.textContent).toContain('Working for 4m 12s · wall clock')
  expect(document.getElementById('requests')!.textContent).toContain('dispatched · running 4m 12s')
  const events = document.getElementById('events')!.textContent!
  expect(events).toContain('Running for 4m 12s so far')
  expect(events).toContain('after waiting 48s')
  expect(events).toContain('still running')
  expect(events).toContain('All times are wall clock. Active compute and time spent waiting for approval are not measured separately.')
  console.log('Verified: a working run reads as counting wall-clock time, with its queue wait, and claims nothing about active compute.')
})

test('stopped, idle and retried work each read as what was measured: nothing counts, a lost run is a lower bound', async () => {
  // Stopped: the service sent no timers, and the run was last seen 30 s in without recording its end.
  await start('?worker=current&view=all', () => timed({ status: 'Stopped', running: false,
    timers: { clock: 'wall', observed_at: 1000, working_since: null, working_seconds: null, idle_since: null, idle_seconds: null },
    requests: [timedRequest({ received_at: 700, started_at: 748, finished_at: null, queued_seconds: 48, wall_seconds: null, counting: false,
      attempts: 3, attempts_wall_seconds: 130, attempts_incomplete: true }, { status: 'interrupted', ended_at: undefined, timing: { wall_seconds: null, at_least_seconds: 30, counting: false } })] }))
  expect(document.getElementById('freshness')!.textContent).not.toMatch(/Working for|Idle for/)
  expect(document.getElementById('freshness')!.textContent).toContain('no timer is counting')
  let events = document.getElementById('events')!.textContent!
  expect(events).toContain('At least 30s; stopped reporting, end not recorded')
  expect(events).toContain('no finish recorded')
  expect(events).toContain('3 attempts, 2m 10s in total with overlapping time counted once (an attempt with no recorded end is not included)')
  window.dispatchEvent(new Event('pagehide'))
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren()
  // Listening: idle since the last request finished, and that request's fixed duration.
  await start('?worker=current&view=all', () => timed({ status: 'Listening', running: true,
    timers: { clock: 'wall', observed_at: 4000, working_since: null, working_seconds: null, idle_since: 3700, idle_seconds: 300 },
    requests: [{ ...timedRequest({ received_at: 700, started_at: 748, finished_at: 3700, queued_seconds: 48, wall_seconds: 2952, counting: false,
      attempts: 1, attempts_wall_seconds: 2952, attempts_incomplete: false }, { status: 'completed', timing: { wall_seconds: 2952, counting: false } }), status: 'completed' }] }))
  expect(document.getElementById('freshness')!.textContent).toContain('Idle for 5m 00s (since')
  expect(document.getElementById('requests')!.textContent).toContain('completed · took 49m 12s')
  events = document.getElementById('events')!.textContent!
  expect(events).toContain('Took 49m 12s')
  expect(events).toContain('Finished execution is not acceptance of any board task')
  console.log('Verified: stopped work counts nothing, a lost run shows a lower bound, retries total overlaps once, and idle and finished durations are fixed values.')
})


test.each([
  [0, '<1 s'], [999.5, '<1 s'], [1000, '1 s'], [59999, '59 s'],
  [60000, '1 min 0 s'], [3600000, '1 h 0 min 0 s'], [90061000, '25 h 1 min 1 s'],
  [-1, 'Unavailable'], ['1000', 'Unavailable'], [Number.MAX_SAFE_INTEGER + 1, 'Unavailable'],
  [null, null], [undefined, null],
])('recorded tool duration %s has a readable summary and preserves valid raw measurements', async (ms, label) => {
  const data = state()
  Object.assign(data.requests[0].run.items[0].detail, { durationMs: ms })
  await start('?worker=current&view=handled', () => data)
  const item = document.querySelector('#events details:last-of-type')!
  const summary = item.querySelector('summary')!.textContent
  expect(summary).toContain('exit 0')
  expect(summary?.endsWith(label === null ? 'exit 0' : ' \u00b7 ' + label)).toBe(true)
  if (label !== null && label !== 'Unavailable') {
    expect(item.textContent).toContain('Recorded duration (ms)')
    expect(Array.from(item.querySelectorAll('.terminal'), el => el.textContent)).toContain(String(ms))
  } else {
    expect(item.textContent).not.toContain('Recorded duration (ms)')
  }
  console.log('Verified: recorded durations preserve their units, boundaries and measurement availability.')
})
