// Regression cover for the two races fixed in useBoard: a "load older" page that lands after the reader
// has changed channel, and a /whoami that fails. Both are invisible in normal use and neither shows up
// in a type check, a lint or a bundle -- which is exactly why they survived until somebody read the
// file. They are written against observable output only (the request paths the hook issues, and the
// `caller` it returns) so that they still hold if the guards are implemented some other way.

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useBoard } from './useBoard'
import { ApiError } from './api'
import type { Api, Message, MessagePage, TaskPage, WhoAmI } from './api'

// The hub is stubbed wholesale. These tests are about the REST cursors, and a real HubConnectionBuilder
// in jsdom would dial a WebSocket at a server that is not there; `start` never settling keeps the
// connection state parked on 'Connecting' rather than scheduling its own five-second retries.
vi.mock('@microsoft/signalr', () => {
  const hub = {
    on: () => {}, onreconnecting: () => {}, onreconnected: () => {}, onclose: () => {},
    start: () => new Promise(() => {}),
    stop: () => Promise.resolve(),
  }
  class HubConnectionBuilder {
    withUrl() { return this }
    withAutomaticReconnect() { return this }
    configureLogging() { return this }
    build() { return hub }
  }
  return { HubConnectionBuilder, HttpTransportType: { WebSockets: 1 }, LogLevel: { Error: 4 } }
})

// Mirrors the constant in useBoard: the entry read is a backwards page from an id nothing can reach,
// so this is what makes a channel's first request recognisable among the rest.
const TAIL = Number.MAX_SAFE_INTEGER

type Call = { path: string; settled: boolean; resolve: (body: unknown) => void; reject: (error: unknown) => void }

/**
 * An `Api` that answers nothing until a test says so. Timing is the whole subject here, so a stub that
 * resolves on its own -- however fast -- cannot express "this page is still in flight while the reader
 * switches rooms", which is the only state in which either bug exists.
 */
function board() {
  const calls: Call[] = []
  const api = ((path: string) => new Promise((resolve, reject) => {
    calls.push({ path, settled: false, resolve, reject })
  })) as unknown as Api

  const claim = (match: string) => {
    const found = calls.find(call => !call.settled && call.path.includes(match))
    if (found) found.settled = true
    return found
  }
  /** Waits for a request the hook has not been asked about yet, and marks it taken so it matches once. */
  const next = async (match: string) => {
    let found: Call | undefined
    await waitFor(() => {
      found = claim(match)
      expect(found, `no pending request matching "${match}"; saw: ${calls.map(c => c.path).join(' | ')}`).toBeDefined()
    })
    return found as Call
  }
  /** The three reads `sync` issues after the message page; answered so the hook settles between steps.
   *  `excludedQuestions` is what the unresolved read says the project scope left out -- a parameter
   *  rather than a fixed zero, because that read is the only one of the three whose scope block the
   *  hook keeps, and a helper that could only ever say zero could not test it. */
  const finishSync = async (excludedQuestions = 0) => {
    await act(async () => {
      (await next('/messages?unresolved=true')).resolve(page('', [], true, excludedQuestions));
      (await next('/channels')).resolve([]);
      (await next('/tasks?state=open')).resolve({ items: [], nextCursor: 0, hasMore: false } satisfies TaskPage)
    })
  }
  return { api, calls, claim, next, finishSync }
}

const message = (id: number, channel: string): Message => ({
  id, channel, sender: 'agent-one', recipient: null, body: 'body ' + id, kind: 'message',
  replyTo: null, clientMessageId: 'client-' + id, createdAt: '2026-09-15T09:00:00Z',
  resolvedAt: null, resolvedBy: null,
})
// `scope` is on every page the real server sends, so it is on every page here too: a fixture that
// omitted it would let a hook which never reads the field go on passing forever.
const page = (channel: string, ids: number[], hasOlder = true, excluded = 0): MessagePage => ({
  items: ids.map(id => message(id, channel)),
  nextCursor: ids.length ? ids[ids.length - 1] : 0,
  hasMore: false,
  hasOlder,
  scope: { project: 'agentboard', visibility: 'shared', excludedMatches: excluded },
})

// A named hook rather than an inline arrow, because an arrow that calls useBoard is not a component or
// a custom hook and react/rules-of-hooks -- an error in .oxlintrc.json -- is right to reject it.
const useBoardUnderTest = ({ api, channel }: { api: Api; channel: string }) => useBoard(api, channel)

afterEach(() => { cleanup(); vi.useRealTimers() })

test('an unavailable channel still discovers navigation in the selected project', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'old-project' } })
  await act(async () => { (await server.next('channel=old-project')).reject(new ApiError('Outside selected project', 404)) })
  await act(async () => { (await server.next('/channels')).resolve([{ name: 'new-project' }]) })
  expect(view.result.current.channels.map(channel => channel.name)).toEqual(['new-project'])
  expect(view.result.current.error).toContain('Outside selected project')
  console.log('Verified: a missing or out-of-project channel cannot prevent discovery of valid navigation.')
})

test('late recovery navigation cannot overwrite the next channel selection', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'old-project' } })
  await act(async () => { (await server.next('channel=old-project')).reject(new ApiError('Not found', 404)) })
  const recovery = await server.next('/channels')
  view.rerender({ api: server.api, channel: 'new-project' })
  await act(async () => { (await server.next('channel=new-project')).resolve(page('new-project', [1])) })
  await server.finishSync()
  await act(async () => { recovery.resolve([{ name: 'obsolete-project' }]) })
  expect(view.result.current.channels).toEqual([])
  expect(view.result.current.messages.map(message => message.channel)).toEqual(['new-project'])
  console.log('Verified: late channel recovery leaves the next selection and its navigation untouched.')
})

test('a load-older page that arrives after a channel switch leaves the new channel\'s cursor alone', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'alpha' } })

  // alpha's entry read establishes its own oldest-held id, 40, as the beforeId that "load older" pages from.
  await act(async () => { (await server.next('channel=alpha&beforeId=' + TAIL)).resolve(page('alpha', [40, 41, 42])) })
  await server.finishSync()

  await act(async () => { void view.result.current.loadOlder() })
  const inFlight = await server.next('channel=alpha&beforeId=40')
  expect(inFlight.path).toBe('/messages?channel=alpha&beforeId=40&limit=60')

  // The reader moves to beta while alpha's page is still out. beta then establishes a cursor of its own.
  await act(async () => { view.rerender({ api: server.api, channel: 'beta' }) })
  await act(async () => { (await server.next('channel=beta&beforeId=' + TAIL)).resolve(page('beta', [900, 901, 902])) })
  await server.finishSync()

  // alpha's page lands now, carrying ids from a history the reader is no longer in.
  await act(async () => { inFlight.resolve(page('alpha', [7, 8, 9])) })

  await act(async () => { void view.result.current.loadOlder() })
  const afterwards = await server.next('channel=beta&beforeId=')
  expect(afterwards.path, 'the next page must continue beta\'s history from 900, not alpha\'s from 7')
    .toBe('/messages?channel=beta&beforeId=900&limit=60')
  expect(view.result.current.messages.map(m => m.id), 'and no alpha message may appear in beta')
    .toEqual([900, 901, 902])

  console.log('Verified: a late page for the previous channel moves neither the new channel\'s cursor nor its feed.')
})

test('a load-older failure for the previous channel does not surface as the new channel\'s error', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'alpha' } })

  await act(async () => { (await server.next('channel=alpha&beforeId=' + TAIL)).resolve(page('alpha', [40, 41, 42])) })
  await server.finishSync()
  await act(async () => { void view.result.current.loadOlder() })
  const inFlight = await server.next('channel=alpha&beforeId=40')

  await act(async () => { view.rerender({ api: server.api, channel: 'beta' }) })
  await act(async () => { (await server.next('channel=beta&beforeId=' + TAIL)).resolve(page('beta', [900])) })
  await server.finishSync()

  await act(async () => { inFlight.reject(new Error('alpha is gone')) })
  expect(view.result.current.error, 'a failure belonging to a room the reader has left must stay there').toBe('')

  console.log('Verified: a stale load-older rejection leaves the new channel\'s error banner clear.')
})

test('a failed whoami leaves the caller unidentified rather than an administrator, and retries', async () => {
  // Only the timer the backoff uses is faked. Faking Date and setInterval as well would have this test
  // quietly depend on how React and the ten-second reconcile poll schedule themselves.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'alpha' } })

  const first = server.claim('/whoami')
  expect(first, 'the hook asks who it is on mount').toBeDefined()
  await act(async () => { first?.reject(new Error('identity service unreachable')) })

  // The distinction that matters: unknown is its own state, and every consumer reads it as `caller?.isAdmin`.
  expect(view.result.current.caller, 'a failed whoami must not invent an identity').toBeNull()
  expect(view.result.current.caller?.isAdmin, 'so an unidentified session is not an admin').toBeUndefined()
  expect(server.calls.filter(call => call.path === '/whoami')).toHaveLength(1)

  await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
  const second = server.claim('/whoami')
  expect(second, 'a transient failure must be retried, not adopted for the session').toBeDefined()
  expect(view.result.current.caller, 'and the caller stays unknown until an answer actually arrives').toBeNull()

  const who: WhoAmI = { agentId: 'agent-three', isAdmin: false }
  await act(async () => { second?.resolve(who) })
  expect(view.result.current.caller).toEqual(who)

  console.log('Verified: a rejected whoami leaves caller null, retries after the backoff, and adopts the answer it gets.')
})

test('the three reads that follow the message page go out together, not one after another', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'alpha' } })

  await act(async () => { (await server.next('channel=alpha&beforeId=' + TAIL)).resolve(page('alpha', [40, 41, 42])) })

  // Nothing here is answered, which is what makes the assertion mean anything: awaited in a row,
  // /channels could not have been sent until /messages?unresolved had already come back, so all three
  // being outstanding at the same instant is only possible if they were issued together.
  await waitFor(() => {
    expect(server.calls.filter(call => !call.settled).map(call => call.path))
      .toEqual(expect.arrayContaining(['/messages?unresolved=true&limit=200', '/channels?includeArchived=true', '/tasks?state=open&limit=200']))
  })

  // Concurrency must not cost the results: each still lands in its own piece of state.
  await server.finishSync()
  await waitFor(() => expect(view.result.current.loading).toBe(false))
  expect(view.result.current.messages.map(m => m.id)).toEqual([40, 41, 42])
  expect(view.result.current.error, 'and a clean reconcile still clears the banner').toBe('')

  console.log('Verified: the unresolved, channel and task reads are in flight simultaneously, and all three still land.')
})

test('one of the three failing still reports, and still leaves the reader on the messages they have', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'alpha' } })

  await act(async () => { (await server.next('channel=alpha&beforeId=' + TAIL)).resolve(page('alpha', [40, 41, 42])) })

  // Sent together, so the other two are still outstanding when this one rejects. The board must report
  // the failure exactly as it did when a rejection stopped the rest from ever being sent -- and must
  // not drop the page it already has on the strength of an unrelated read failing.
  await act(async () => { (await server.next('/channels')).reject(new Error('channels are unavailable')) })

  await waitFor(() => expect(view.result.current.error).toBe('channels are unavailable'))
  expect(view.result.current.messages.map(m => m.id), 'a failed sidebar read is not a reason to empty the room')
    .toEqual([40, 41, 42])

  console.log('Verified: a rejection among the three concurrent reads surfaces once and leaves the feed intact.')
})

/// WHAT A PROJECT SCOPE LEFT OUT IS A NUMBER THE SERVER SENDS ON EVERY LISTING, and for three releases
/// this client typed it on search results alone and threw it away everywhere else. Reading it is half
/// the job; the half that is easy to get wrong is which read may set it. The server counts exclusions
/// inside the window it was asked for, so a reconcile's forward page -- which asks only for what
/// arrived after the cursor -- reports a number about almost nothing, and a hook that absorbed it would
/// quietly zero an honest count on the first ten-second tick. That is worse than never showing one: a
/// figure that vanishes on its own teaches a reader to disbelieve the ones still on screen.
test('the excluded counts come from the reads that can measure them, and a reconcile does not erase them', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'alpha' } })

  // The entry read is backwards from TAIL, so its count covers the channel's whole history.
  await act(async () => { (await server.next('channel=alpha&beforeId=' + TAIL)).resolve(page('alpha', [40, 41, 42], true, 4)) })
  await server.finishSync(7)

  expect(view.result.current.excludedHere, 'the room reports what its own read excluded').toBe(4)
  expect(view.result.current.excludedQuestions, 'and the question list reports its own, which is a different list')
    .toBe(7)

  // A reconcile: the tail cursor is established, so this is a forward page, and it excluded nothing
  // after that cursor because nothing has been written since. The room's count must survive it.
  await act(async () => { view.result.current.sync() })
  await act(async () => { (await server.next('channel=alpha&afterId=42')).resolve(page('alpha', [], false, 0)) })
  await server.finishSync(9)

  expect(view.result.current.excludedHere, 'a cursored page measures a different thing and may not overwrite this')
    .toBe(4)
  expect(view.result.current.excludedQuestions, 'while the uncursored question read is whole every time, so it moves')
    .toBe(9)

  console.log('Verified: the entry page sets the room\'s excluded count, the unresolved read refreshes the questions\' own, and a forward page erases neither.')
})

/// The count belongs to the room it was read for. Carrying it across a channel switch would put a
/// number about somewhere the reader has left onto the room they are now in -- the same class of bug
/// the feed's own `channel` guard exists for, and one nothing on screen could contradict.
test('the room\'s excluded count is dropped when the reader changes channel', async () => {
  const server = board()
  const view = renderHook(useBoardUnderTest, { initialProps: { api: server.api, channel: 'alpha' } })

  await act(async () => { (await server.next('channel=alpha&beforeId=' + TAIL)).resolve(page('alpha', [40, 41, 42], true, 5)) })
  await server.finishSync()
  expect(view.result.current.excludedHere).toBe(5)

  // beta's entry page is still in flight here, so this is the frame in which a stale number would show.
  await act(async () => { view.rerender({ api: server.api, channel: 'beta' }) })
  expect(view.result.current.excludedHere, 'no number is the honest answer until beta\'s read lands').toBe(0)

  await act(async () => { (await server.next('channel=beta&beforeId=' + TAIL)).resolve(page('beta', [900], true, 2)) })
  await server.finishSync()
  expect(view.result.current.excludedHere, 'and then it is beta\'s own').toBe(2)

  console.log('Verified: switching channel clears the previous room\'s excluded count rather than lending it to the new one.')
})
