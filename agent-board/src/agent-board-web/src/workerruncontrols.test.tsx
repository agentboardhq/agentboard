import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { WorkerRunControls, type WorkerRunControlsProps } from './workerruncontrols'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
const run = { state: 'active', freshness: 'current', runId: 'run-abc', replyTo: 109 } as const
const clarification = { state: 'current', taskId: 42, replyTo: 110 } as const
function props(overrides: Partial<WorkerRunControlsProps> = {}): WorkerRunControlsProps {
  return { agentId: 'worker-one', capabilities: { steer: true, answer: true, stop: true }, run, onPrepare: vi.fn(), ...overrides }
}
const labels = () => screen.queryAllByRole('button').map(button => button.textContent)

test('a current active run prepares exact steering and stop descriptors without submitting a form', () => {
  const input = props()
  const submit = vi.fn()
  render(<form onSubmit={submit}><WorkerRunControls {...input} /></form>)
  expect(labels()).toEqual(['Steer worker', 'Prepare stop'])
  for (const name of labels()) fireEvent.click(screen.getByRole('button', { name: name! }))
  expect(input.onPrepare).toHaveBeenNthCalledWith(1, { agentId: 'worker-one', action: 'steer', target: { kind: 'run', runId: 'run-abc', replyTo: 109 } })
  expect(input.onPrepare).toHaveBeenNthCalledWith(2, { agentId: 'worker-one', action: 'stop', target: { kind: 'run', runId: 'run-abc', replyTo: 109 } })
  expect(submit).not.toHaveBeenCalled()
  console.log('Verified: current run controls prepare exact explicit targets and never submit enclosing forms.')
})

test('unsupported steering is absent and every capability is independently required', () => {
  const input = props({ clarification, capabilities: { steer: false, answer: true, stop: false } })
  const view = render(<WorkerRunControls {...input} />)
  expect(labels()).toEqual(['Answer worker'])
  view.rerender(<WorkerRunControls {...input} capabilities={{ steer: false, answer: false, stop: true }} />)
  expect(labels()).toEqual(['Prepare stop'])
  view.rerender(<WorkerRunControls {...input} capabilities={{ steer: false, answer: false, stop: false }} />)
  expect(screen.queryByRole('group')).toBeNull()
  console.log('Verified: controls require each explicit capability, including steering support.')
})

test.each([
  null,
  { ...run, state: 'terminal' as const },
  { ...run, state: 'unknown' as const },
  { ...run, freshness: 'stale' as const },
  { ...run, freshness: 'unknown' as const },
])('unusable run evidence %j exposes no live actions but allows current durable clarification', evidence => {
  const input = props({ run: evidence })
  const view = render(<WorkerRunControls {...input} />)
  expect(labels()).toEqual([])
  view.rerender(<WorkerRunControls {...input} clarification={clarification} />)
  expect(labels()).toEqual(['Answer worker', 'Prepare stop'])
  fireEvent.click(screen.getByRole('button', { name: 'Answer worker' }))
  fireEvent.click(screen.getByRole('button', { name: 'Prepare stop' }))
  expect(input.onPrepare).toHaveBeenNthCalledWith(1, { agentId: 'worker-one', action: 'answer', target: { kind: 'clarification', taskId: 42, replyTo: 110 } })
  expect(input.onPrepare).toHaveBeenNthCalledWith(2, { agentId: 'worker-one', action: 'stop', target: { kind: 'clarification', taskId: 42, replyTo: 110 } })
  console.log('Verified: unusable live evidence grants no live action; durable clarification independently prepares exact Answer/Stop targets.')
})

test.each(['resolved', 'unknown'] as const)('a %s clarification cannot expose Answer or Stop', state => {
  render(<WorkerRunControls {...props({ run: null, clarification: { ...clarification, state } })} />)
  expect(labels()).toEqual([])
  console.log('Verified: only a current clarification exposes durable controls.')
})

test('invalid explicit identifiers cannot expose controls or infer targets from prose', () => {
  const input = props({ run: { ...run, runId: ' ' }, clarification: { ...clarification, taskId: NaN } })
  const view = render(<WorkerRunControls {...input} />)
  expect(labels()).toEqual([])
  for (const replyTo of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    view.rerender(<WorkerRunControls {...input} run={{ ...run, replyTo }} clarification={{ ...clarification, replyTo }} />)
    expect(labels()).toEqual([])
  }
  view.rerender(<WorkerRunControls {...input} agentId=" " run={run} clarification={clarification} />)
  expect(labels()).toEqual([])
  expect(input.onPrepare).not.toHaveBeenCalled()
  console.log('Verified: blank identities and invalid explicit IDs cannot manufacture actionable targets.')
})

test('rerenders use current descriptors and prefer the current clarification for Stop', () => {
  const input = props({ clarification })
  const view = render(<WorkerRunControls {...input} />)
  const stop = screen.getByRole('button', { name: 'Prepare stop' })
  stop.focus()
  view.rerender(<WorkerRunControls {...input} clarification={{ ...clarification, taskId: 43, replyTo: 111 }} />)
  expect(document.activeElement).toBe(stop)
  fireEvent.click(stop)
  expect(input.onPrepare).toHaveBeenLastCalledWith({ agentId: 'worker-one', action: 'stop', target: { kind: 'clarification', taskId: 43, replyTo: 111 } })
  view.rerender(<WorkerRunControls {...input} clarification={null} run={{ ...run, freshness: 'stale' }} />)
  expect(labels()).toEqual([])
  console.log('Verified: updates retain button identity/focus, use current descriptors, and withdraw expired controls.')
})

test('native focusable buttons prepare before optionally bringing the composer into view with no network effects', () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const xhr = vi.spyOn(XMLHttpRequest.prototype, 'open')
  const socket = vi.fn()
  vi.stubGlobal('WebSocket', socket)
  const calls: string[] = []
  const input = props({ clarification, onPrepare: () => calls.push('prepare'), onShowComposer: () => calls.push('composer') })
  const view = render(<WorkerRunControls {...input} />)
  expect(screen.getByRole('group', { name: 'Worker run controls' })).toBeTruthy()
  expect(calls).toEqual([])
  for (const button of screen.getAllByRole('button')) {
    expect(button.tagName).toBe('BUTTON')
    expect(button.getAttribute('type')).toBe('button')
    expect(button.tabIndex).toBe(0)
    expect(button.className).toBe('secondary')
    button.focus()
    expect(document.activeElement).toBe(button)
    fireEvent.click(button)
    expect(document.activeElement).toBe(button)
  }
  expect(calls).toEqual(['prepare', 'composer', 'prepare', 'composer', 'prepare', 'composer'])
  view.unmount()
  expect(fetch).not.toHaveBeenCalled()
  expect(xhr).not.toHaveBeenCalled()
  expect(socket).not.toHaveBeenCalled()
  console.log('Verified: native keyboard-focusable buttons preserve focus, prepare before composer notification, and perform no network operations.')
})
