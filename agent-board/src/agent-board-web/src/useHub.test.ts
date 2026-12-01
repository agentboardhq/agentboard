// Cover for the connection state machine, which is what pulling the hub out of useBoard made reachable.
// Four transitions and two retry paths used to be drivable only by a real socket failing in a real
// browser: mounted inside the board, the only way to reach 'Reconnecting' was to unplug something. A
// hub on its own can be handed its own failures, so every edge below is asserted rather than assumed.
//
// These are about the socket's lifecycle, never the board's data -- what a resync then reads is
// useBoard's business and is covered there.

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useHub } from './useHub'
import type { HubEvents } from './useHub'
import type { Api } from './api'

/**
 * A hub whose every moment is the test's to choose. `vi.hoisted` because vi.mock is lifted above the
 * imports and the factory below closes over this. The real client owns its own timing -- it starts, it
 * drops, it reconnects when it feels like it -- and none of the states this file asserts can be reached
 * on demand through a client that decides for itself.
 */
const socket = vi.hoisted(() => ({
  events: new Map<string, (arg: never) => void>(),
  lifecycle: new Map<string, () => void>(),
  starts: [] as { resolve: () => void; reject: (error: unknown) => void }[],
  mintTicket: null as null | (() => Promise<string>),
  stops: 0,
  builds: 0,
}))

vi.mock('@microsoft/signalr', () => {
  class HubConnectionBuilder {
    withUrl(_url: string, options: { accessTokenFactory: () => Promise<string> }) {
      socket.mintTicket = options.accessTokenFactory
      return this
    }
    withAutomaticReconnect() { return this }
    configureLogging() { return this }
    build() {
      socket.builds += 1
      return {
        on: (name: string, handler: (arg: never) => void) => socket.events.set(name, handler),
        onreconnecting: (handler: () => void) => socket.lifecycle.set('reconnecting', handler),
        onreconnected: (handler: () => void) => socket.lifecycle.set('reconnected', handler),
        onclose: (handler: () => void) => socket.lifecycle.set('close', handler),
        start: () => new Promise<void>((resolve, reject) => { socket.starts.push({ resolve, reject }) }),
        stop: () => { socket.stops += 1; return Promise.resolve() },
      }
    }
  }
  return { HubConnectionBuilder, HttpTransportType: { WebSockets: 1 }, LogLevel: { Error: 4 } }
})

/** Mirrors useHub's retry delay. A test that hard-codes its own number would drift silently. */
const RETRY_MS = 5000

/** Issues a distinct ticket per call, so "one attempt, one ticket" is checkable rather than asserted. */
function server() {
  const issued: string[] = []
  const api = ((path: string) => {
    if (path !== '/hub-ticket') return Promise.reject(new Error('unexpected request ' + path))
    const ticket = 'ticket-' + (issued.length + 1)
    issued.push(ticket)
    return Promise.resolve({ ticket, expiresInSeconds: 30 })
  }) as unknown as Api
  return { api, issued }
}

/** Records what the hub told the board, in order, so a missing or doubled notification is visible. */
function recorder() {
  const seen: string[] = []
  const events: HubEvents = {
    messageCreated: () => { seen.push('messageCreated') },
    messageResolved: change => { seen.push('messageResolved:' + change.id) },
    wikiChanged: change => { seen.push('wikiChanged:' + change.path) },
    taskChanged: change => { seen.push('taskChanged:' + change.id) },
    connected: () => { seen.push('connected') },
    reconnected: () => { seen.push('reconnected') },
  }
  return { seen, events }
}

// A named hook rather than an inline arrow, for the reason useBoard.test.ts gives: an arrow that calls a
// hook is neither a component nor a custom hook, and react/rules-of-hooks is right to reject it.
const useHubUnderTest = ({ api, events }: { api: Api; events: HubEvents }) => useHub(api, events)

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  socket.events.clear(); socket.lifecycle.clear()
  socket.starts = []; socket.mintTicket = null; socket.stops = 0; socket.builds = 0
})

test('the status is Connecting until the socket opens, and the board is told once when it does', async () => {
  const { api } = server()
  const { seen, events } = recorder()
  const view = renderHook(useHubUnderTest, { initialProps: { api, events } })

  expect(view.result.current, 'a socket that has not opened yet is not Live').toBe('Connecting')
  expect(seen, 'and nothing is reconciled on the strength of a connection that has not happened').toEqual([])

  await act(async () => { socket.starts[0].resolve() })

  expect(view.result.current).toBe('Live')
  expect(seen, 'a first connection reconciles once; the wiki and task views are already current')
    .toEqual(['connected'])

  console.log('Verified: Connecting until start resolves, then Live with exactly one reconcile.')
})

test('a socket that will not open falls back to Polling and retries with a ticket of its own', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { api, issued } = server()
  const { seen, events } = recorder()
  const view = renderHook(useHubUnderTest, { initialProps: { api, events } })

  await act(async () => { socket.starts[0].reject(new Error('no route to the hub')) })
  expect(view.result.current, 'a refused socket is not an error state; the reconcile timer still runs').toBe('Polling')
  expect(seen, 'and a connection that never happened reconciles nothing').toEqual([])
  expect(socket.starts, 'the retry is on a timer, not a busy loop').toHaveLength(1)

  await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_MS) })
  expect(socket.starts, 'and it does come back around').toHaveLength(2)
  expect(view.result.current, 'still Polling while the second attempt is out').toBe('Polling')

  // The ticket is single-use and lives about thirty seconds, so an attempt that reused the previous
  // one would present a spent ticket and fail for a reason that looks exactly like the server being
  // down. This is the property that makes the retry loop able to recover at all.
  const first = await socket.mintTicket?.()
  const second = await socket.mintTicket?.()
  expect(issued, 'each attempt mints, and nothing caches').toEqual(['ticket-1', 'ticket-2'])
  expect(first).not.toBe(second)

  await act(async () => { socket.starts[1].resolve() })
  expect(view.result.current).toBe('Live')
  expect(seen).toEqual(['connected'])

  console.log('Verified: a failed start parks on Polling, retries after the delay with a fresh ticket, and recovers.')
})

test('a connection lost and regained reports Reconnecting, then Live with a full re-read', async () => {
  const { api } = server()
  const { seen, events } = recorder()
  const view = renderHook(useHubUnderTest, { initialProps: { api, events } })
  await act(async () => { socket.starts[0].resolve() })

  act(() => { socket.lifecycle.get('reconnecting')?.() })
  expect(view.result.current, 'the client is retrying on its own; the reader should see that, not Live').toBe('Reconnecting')

  act(() => { socket.lifecycle.get('reconnected')?.() })
  expect(view.result.current).toBe('Live')
  // The distinction the two callbacks exist for: every event during the gap arrived nowhere, so the
  // wiki and task views are stale in a way a first connection's are not.
  expect(seen, 'a regained connection re-reads more than a first one does').toEqual(['connected', 'reconnected'])

  console.log('Verified: Reconnecting while the client retries, and a regained connection reconciles as a gap, not a start.')
})

test('a connection the client gives up on returns to Polling and starts again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { api } = server()
  const { events } = recorder()
  const view = renderHook(useHubUnderTest, { initialProps: { api, events } })
  await act(async () => { socket.starts[0].resolve() })

  act(() => { socket.lifecycle.get('close')?.() })
  expect(view.result.current, 'automatic reconnect has exhausted itself; this is now our retry to own').toBe('Polling')

  await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_MS) })
  expect(socket.starts, 'and the same five-second loop picks it up').toHaveLength(2)

  console.log('Verified: onclose hands the retry back to useHub rather than leaving the tab silently dead.')
})

test('a socket that settles after unmount neither reports a status nor calls back', async () => {
  const { api } = server()
  const { seen, events } = recorder()
  const view = renderHook(useHubUnderTest, { initialProps: { api, events } })

  view.unmount()
  expect(socket.stops, 'the socket is closed rather than left dangling on a dead component').toBe(1)

  // A start settling after unmount is the ordinary case, not an exotic one: a reader clicking away
  // during the handshake does exactly this, and the `disposed` guard is the only thing between that and
  // a setState on an unmounted hook.
  await act(async () => { socket.starts[0].resolve() })
  expect(seen, 'nothing may be reconciled on behalf of a board that is gone').toEqual([])

  console.log('Verified: unmount stops the socket, and a late handshake result is discarded.')
})

test('new event handlers are picked up without redialling the socket', async () => {
  const { api } = server()
  const first = recorder()
  const view = renderHook(useHubUnderTest, { initialProps: { api, events: first.events } })
  await act(async () => { socket.starts[0].resolve() })

  // The board rebuilds its handler object on every render, and it renders on every keystroke in the
  // composer. Re-running the effect for that would tear down a working socket and spend a ticket each
  // time, so the handlers are read through a ref -- which is only safe if the ref is actually current.
  const second = recorder()
  await act(async () => { view.rerender({ api, events: second.events }) })

  act(() => {
    socket.events.get('messageCreated')?.(undefined as never)
    socket.events.get('taskChanged')?.({ id: 7, state: 'open', assignee: null, version: 1 } as never)
  })

  expect(second.seen, 'the live handlers are the ones from the latest render').toEqual(['messageCreated', 'taskChanged:7'])
  expect(first.seen, 'and the stale ones are not also called').toEqual(['connected'])
  expect(socket.builds, 'one socket for the life of the hook').toBe(1)
  expect(socket.stops, 'and it was never torn down to adopt them').toBe(0)

  console.log('Verified: a re-render swaps the handlers in place, leaving the socket and its ticket alone.')
})
