import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { WorkerDeliveryStatus, type WorkerDeliveryState } from './workerdeliverystatus'

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

test.each<[WorkerDeliveryState, string]>([
  ['draft', 'Draft · not sent.'],
  ['posting', 'Posting board message…'],
  ['posted', 'Posted to board · worker delivery unconfirmed.'],
  ['steering-accepted', 'Steering accepted · work completion unconfirmed.'],
  ['clarification-delivered', 'Clarification delivered · task resumption unconfirmed.'],
  ['stop-requested', 'Stop requested · cancellation unconfirmed.'],
  ['cancellation-confirmed', 'Cancellation confirmed.'],
  ['refused', 'Delivery refused.'],
  ['delivery-uncertain', 'Delivery uncertain · receipt or refusal unconfirmed.'],
])('%s presents only its explicit delivery evidence', (state, label) => {
  render(<WorkerDeliveryStatus state={state} />)
  expect(screen.getByRole('status').textContent).toBe(label)
  expect(screen.queryByRole('link')).toBeNull()
  console.log(`Verified: ${state} presents its explicit delivery label without implying permission.`)
})

test('absent and invalid states do not infer delivery from prose or a message link', () => {
  const view = render(<WorkerDeliveryStatus />)
  for (const state of [undefined, null, '', 'complete', 'HTTP 200', 'Steering accepted', 'toString', '__proto__', {}, 200]) {
    view.rerender(<WorkerDeliveryStatus state={state as WorkerDeliveryState} messageHref="#message/109" />)
    expect(screen.getByRole('status').textContent).toBe('Delivery status unavailable. View board message')
  }
  console.log('Verified: missing and invalid evidence stays unavailable, even with a valid message link.')
})

test('only exact safe board-local message routes become focusable links', () => {
  const view = render(<WorkerDeliveryStatus state="posted" />)
  for (const href of ['#message/1', '#message/109', '#message/9007199254740991']) {
    view.rerender(<WorkerDeliveryStatus state="posted" messageHref={href} />)
    const link = screen.getByRole('link', { name: 'View board message' })
    expect(link.getAttribute('href')).toBe(href)
    link.focus()
    expect(document.activeElement).toBe(link)
  }
  for (const href of [undefined, null, '', 'javascript:alert(1)', 'data:text/html,test', 'https://example.com/#message/1', '//example.com/#message/1', '/#message/1', '#task/1', '#message/0', '#message/-1', '#message/1.5', '#message/01', '#message/9007199254740992', '#message/1?next=evil', '#message/1/extra', '#message/%31', '#message/1\n', ' #message/1', '#message/1#other']) {
    view.rerender(<WorkerDeliveryStatus state="posted" messageHref={href} />)
    expect(screen.queryByRole('link')).toBeNull()
  }
  view.rerender(<WorkerDeliveryStatus messageHref={{ toString: () => '#message/1' } as unknown as string} />)
  expect(screen.queryByRole('link')).toBeNull()
  console.log('Verified: unsafe, malformed, and non-message routes never become links.')
})

test('updates politely distinguish uncertainty, refusal, stop requests and confirmed cancellation without taking action', () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const xhr = vi.spyOn(XMLHttpRequest.prototype, 'open')
  const view = render(<WorkerDeliveryStatus state="draft" />)
  const status = screen.getByRole('status', { name: 'Worker delivery status' })
  for (const [state, text] of [
    ['delivery-uncertain', 'Delivery uncertain · receipt or refusal unconfirmed.'],
    ['refused', 'Delivery refused.'],
    ['stop-requested', 'Stop requested · cancellation unconfirmed.'],
    ['cancellation-confirmed', 'Cancellation confirmed.'],
  ] as const) {
    view.rerender(<WorkerDeliveryStatus state={state} />)
    expect(screen.getByRole('status')).toBe(status)
    expect(status.textContent).toBe(text)
    expect(status.getAttribute('aria-live')).toBe('polite')
    expect(status.getAttribute('aria-atomic')).toBe('true')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  }
  expect(fetch).not.toHaveBeenCalled()
  expect(xhr).not.toHaveBeenCalled()
  console.log('Verified: stable polite updates distinguish uncertain/refused and requested/confirmed states without network actions or controls.')
})
