// The board's sync engine: cursors and the reconcile timer. App.tsx renders; everything about *when*
// to re-read lives here, because items like bounded history and search only stay honest if exactly one
// place owns the cursors. The socket that prompts most of those re-reads is in useHub.

import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, query } from './api'
import { useHub } from './useHub'
import type { Api, Channel, Message, MessagePage, MessageResolved, SearchResults, TaskChange, TaskPage, WhoAmI, WikiChange } from './api'

// Re-exported from where it now lives, so a caller typing against the board's connection status still
// has one import to reach for.
export type { Connection } from './useHub'

// There is no "newest N" cursor, so the tail is a backwards page from an id nothing can ever reach.
const TAIL = Number.MAX_SAFE_INTEGER
const PAGE = 60
const OPEN_LIMIT = 200
/** Hits per kind when all three are shown, and when one is. Ten keeps three groups readable on one
 *  screen; fifty is the server's own ceiling, so asking for one kind asks for as much of it as exists. */
const NARROW = 10
const WIDE = 50

const NONE: Message[] = []
const merge = (current: Message[], items: Message[]) => {
  const map = new Map(current.map(m => [m.id, m]))
  items.forEach(m => map.set(m.id, m))
  return [...map.values()].sort((a, b) => a.id - b.id)
}
// 429 carries Retry-After and means "nothing was written". Say so instead of showing a bare title,
// because the one wrong reaction here is a human hammering the button.
const reason = (err: unknown) => err instanceof ApiError && err.status === 429
  ? 'The board is rate-limiting this token. Nothing was written; it will catch up on its own.'
  : (err as Error).message

export function useBoard(api: Api, channel: string) {
  const [channels, setChannels] = useState<Channel[]>([])
  const [caller, setCaller] = useState<WhoAmI | null>(null)
  // The tail is stored with the channel it belongs to and read back through it, so switching channels
  // shows an empty room on the very first render rather than a frame of the previous one's messages.
  const [feed, setFeed] = useState({ channel, items: NONE, older: false, ready: false })
  const mine = feed.channel === channel
  const messages = mine ? feed.items : NONE
  const hasOlder = mine && feed.older
  const loading = !mine || !feed.ready
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [unresolved, setUnresolved] = useState<Message[]>([])
  const [moreUnresolved, setMoreUnresolved] = useState(false)
  const [openTasks, setOpenTasks] = useState(0)
  /**
   * WHAT THE PROJECT SCOPE IS LEAVING OUT OF THE TWO LISTS THIS HOOK OWNS, kept apart because they are
   * two different questions and one number could only ever answer whichever was asked last.
   *
   * The room's count is stored WITH THE CHANNEL IT WAS READ FOR and read back through it, exactly as
   * the tail above is and for the same reason: a count belonging to a room the reader has left is a
   * wrong number rather than a stale one, and the frame between the switch and the new room's entry
   * page is precisely where it would be on screen. Deriving it from the stored channel means there is
   * nothing to remember to clear.
   *
   * `excludedQuestions` needs no such guard -- the open-questions list spans every channel, so it is
   * the same list whichever room is open, and it is also the one that can genuinely be showing a
   * fraction of the board. The room's own count is usually zero, because a channel the sidebar offered
   * is a channel inside the scope; it is read and rendered anyway rather than assumed away, since the
   * moment it stops being zero is the moment a channel is reassigned to another project under a reader
   * who is still standing in it, and an assumption is exactly what would hide that from them.
   */
  const [excludedFeed, setExcludedFeed] = useState({ channel, count: 0 })
  const excludedHere = excludedFeed.channel === channel ? excludedFeed.count : 0
  const [excludedQuestions, setExcludedQuestions] = useState(0)
  const [error, setError] = useState('')
  const [wikiChange, setWikiChange] = useState<WikiChange | null>(null)
  const [wikiTick, setWikiTick] = useState(0)
  const [taskChange, setTaskChange] = useState<TaskChange | null>(null)
  const [taskTick, setTaskTick] = useState(0)
  const tail = useRef(0)    // forward cursor; advanced by forward pages only, never by a backwards one
  const oldest = useRef(0)  // lowest id held, i.e. the beforeId that "load older" pages from
  const resync = useRef(() => {})
  // Bumped every time the channel changes, so a request still in flight can tell that the reader has
  // moved on. `sync` already had `disposed` for this; `loadOlder` had nothing.
  const generation = useRef(0)

  useEffect(() => {
    let live = true
    let retry: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    // A failed /whoami used to resolve to `{ agentId: null, isAdmin: true }`, which is the one
    // answer it must never give: identity was not established, so claiming the most privileged
    // identity there is fails OPEN. The server still refuses the writes, so nothing could be done
    // that should not be -- but the UI offered affordances the caller may not have, and rendered a
    // signed-out state as an administrator.
    //
    // Leaving `caller` null keeps "unknown" distinguishable from both "agent" and "admin", and every
    // consumer already reads it optionally (`caller?.isAdmin`), so unknown falls closed on its own
    // with no change at the call sites. Retry with backoff, because the usual cause is a transient
    // blip and the old behaviour turned a one-second outage into a fake admin for the whole session.
    const load = () => {
      api<WhoAmI>('/whoami')
        .then(who => { if (live) { attempt = 0; setCaller(who) } })
        .catch(() => {
          if (!live) return
          attempt += 1
          retry = setTimeout(load, Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5)))
        })
    }
    load()
    return () => { live = false; if (retry) clearTimeout(retry) }
  }, [api])

  useEffect(() => {
    const controller = new AbortController()
    let disposed = false, busy = false, again = false
    generation.current += 1
    tail.current = 0; oldest.current = 0
    // Every write goes through the channel guard: a page that lands after the reader has moved on
    // must never be merged into the room they are now looking at.
    const absorb = (items: Message[], older?: boolean) => setFeed(current => current.channel === channel
      ? { channel, items: items.length ? merge(current.items, items) : current.items, older: older ?? current.older, ready: true }
      : { channel, items, older: !!older, ready: true })
    async function sync() {
      if (disposed) return
      if (busy) { again = true; return }
      busy = true
      try {
        // Entry reads one backwards page -- the recent tail -- and everything after that is a forward
        // page from the tail cursor, so a reconcile never re-walks the channel's history.
        let more = true
        while (more && !disposed) {
          const forward = tail.current > 0
          const page = await api<MessagePage>('/messages' + query({
            channel, afterId: forward ? tail.current : undefined, beforeId: forward ? undefined : TAIL, limit: PAGE,
          }), { signal: controller.signal })
          more = forward && page.hasMore
          // ONLY THE ENTRY PAGE CAN ANSWER THIS, and a forward page must never be allowed to. The
          // server counts what the project filter excluded *within the window it was asked for*, so
          // the backwards read from TAIL covers the channel's whole history while a reconcile's
          // forward page covers only what arrived after the cursor -- almost always nothing. Letting
          // each page overwrite the last would therefore wipe an honest count to zero ten seconds
          // after the reader first saw it, which is worse than never having shown it: a number that
          // disappears on its own teaches a reader that the ones still on screen are noise too.
          if (!forward) setExcludedFeed({ channel, count: page.scope?.excludedMatches ?? 0 })
          if (page.items.length) {
            if (forward) tail.current = page.nextCursor
            else { tail.current = page.items[page.items.length - 1].id; oldest.current = page.items[0].id }
          }
          absorb(page.items, forward ? undefined : page.hasOlder)
        }
        // Open questions, the channel list and the open task count answer three unrelated questions and
        // none of them reads the others' result, so awaiting them in a row bought nothing and cost two
        // extra round trips on every reconcile -- which is every ten seconds, per tab, forever.
        //
        // The failure shape is deliberately unchanged: Promise.all rejects into the same catch, carries
        // the same AbortError when the controller fires, and the `disposed` check still guards every
        // write because it sits after the one await that now covers all three. What does change is that
        // a rejection no longer cancels the other two -- they were already sent -- so a board returning
        // 429 sees three refusals per reconcile rather than one. That is the price of the round trip
        // saved, and a 429 is the case where the reconcile timer is backing off anyway.
        const [open, list, tasks] = await Promise.all([
          api<MessagePage>('/messages' + query({ unresolved: true, limit: OPEN_LIMIT }), { signal: controller.signal }),
          api<Channel[]>('/channels?includeArchived=true', { signal: controller.signal }),
          api<TaskPage>('/tasks' + query({ state: 'open', limit: OPEN_LIMIT }), { signal: controller.signal }),
        ])
        if (disposed) return
        setUnresolved(open.items); setMoreUnresolved(open.hasMore || open.hasOlder)
        // This read carries no cursor, so unlike the channel page above its count is the whole filter's
        // every time -- which is why it is safe to refresh on every reconcile and why the question list
        // is the one that can say a live number rather than the one it was opened with.
        setExcludedQuestions(open.scope?.excludedMatches ?? 0)
        setChannels(list); setOpenTasks(tasks.items.length)
        setError('')
      } catch (err) {
        if (!disposed && !controller.signal.aborted) {
          setError(reason(err)); absorb([])
          // A project switch can leave the previous channel in the route. Without a fresh list,
          // the shell cannot choose a channel in the new project and retries the same 404 forever.
          if (err instanceof ApiError && err.status === 404) {
            try {
              const list = await api<Channel[]>('/channels?includeArchived=true', { signal: controller.signal })
              if (!disposed && !controller.signal.aborted) setChannels(list)
            } catch { /* Keep the original failure visible; the next reconcile retries discovery. */ }
          }
        }
      }
      finally { busy = false; if (again && !disposed) { again = false; void sync() } }
    }
    resync.current = () => void sync()
    void sync()
    return () => { disposed = true; controller.abort() }
  }, [api, channel])

  const loadOlder = useCallback(async () => {
    if (!oldest.current) return
    const mine = generation.current
    setLoadingOlder(true)
    try {
      const page = await api<MessagePage>('/messages' + query({ channel, beforeId: oldest.current, limit: PAGE }))
      // The reader switched rooms while this was in flight. `oldest` now belongs to the new channel,
      // and this page's ids belong to the old one -- so writing it here would make the next "load
      // older" page from a position in a different room's history, skipping or repeating whatever
      // lies between. The setFeed below was already guarded; the cursor, the error and the spinner
      // were not, which is why a stale failure could also clear the new room's loading state.
      if (generation.current !== mine) return
      // This page's nextCursor is its own newest id, which is older than the tail we already hold:
      // storing it as the forward cursor would replay every message between here and the tail.
      if (page.items.length) oldest.current = page.items[0].id
      setFeed(current => current.channel === channel
        ? { ...current, items: merge(current.items, page.items), older: page.hasOlder } : current)
    } catch (err) { if (generation.current === mine) setError(reason(err)) }
    finally { setLoadingOlder(false) }
  }, [api, channel])

  const add = useCallback((message: Message) => setFeed(current => message.channel === current.channel
    ? { ...current, items: merge(current.items, [message]) } : current), [])
  const patch = useCallback((change: MessageResolved) => {
    setFeed(current => ({ ...current, items: current.items.map(m => m.id === change.id ? { ...m, resolvedAt: change.resolvedAt, resolvedBy: change.resolvedBy } : m) }))
    setUnresolved(current => change.resolvedAt ? current.filter(m => m.id !== change.id) : current)
  }, [])

  // Every hub event is a hint that something changed, never the change itself -- the board re-reads
  // rather than trusting the payload, so a dropped or duplicated event costs at most one round trip.
  // `messageResolved` is the one exception: patching it locally removes the question from the open list
  // in the same frame as the click, and the resync behind it makes that optimism self-correcting.
  const connection = useHub(api, {
    messageCreated: () => resync.current(),
    messageResolved: change => { patch(change); resync.current() },
    wikiChanged: change => setWikiChange({ ...change }),
    taskChanged: change => setTaskChange({ ...change }),
    connected: () => resync.current(),
    reconnected: () => { resync.current(); setWikiTick(n => n + 1); setTaskTick(n => n + 1) },
  }, !!caller && (!caller.humanId || !!caller.localAdminToken))

  // The reconcile timer is the real fallback when the hub is unavailable, and the belt-and-braces
  // re-read when it is not: hub events are hints, so a missed one only costs ten seconds.
  //
  // Keyed to `api` because a change there re-syncs the whole board immediately; restarting the clock at
  // that moment keeps the next reconcile a full interval after the last read rather than a stray second
  // later. That was free while this lived in the hub effect, and is worth one dependency to preserve.
  useEffect(() => {
    const poll = setInterval(() => { resync.current(); setWikiTick(n => n + 1); setTaskTick(n => n + 1) }, 10000)
    return () => clearInterval(poll)
  }, [api])

  return {
    channels, caller, messages, hasOlder, loadingOlder, loadOlder, unresolved, moreUnresolved, openTasks,
    excludedHere, excludedQuestions,
    connection, error, setError, loading, wikiChange, wikiTick, taskChange, taskTick, add, patch,
    sync: () => resync.current(),
  }
}

/**
 * ONE CHANNEL'S messages, debounced. Returns null while the term is empty, which is what tells the
 * caller to render the live tail instead of a results list.
 *
 * <p>Kept after `/search` landed, and not folded into {@link useBoardSearch}, because the two answer
 * different questions. This one is bounded to the room the reader is in, returns whole {@link Message}
 * rows the conversation renders exactly as it renders the live tail -- avatar, kind, question state,
 * reply -- and reaches the WHOLE history of that channel, fifty newest matches first. The board-wide
 * search returns ranked snippets across three kinds and caps each kind at its own limit, so an old
 * message in a busy room can be found here and pushed off the page there. Replacing this with the new
 * endpoint would have taken away the only search that stays inside a room; leaving both without saying
 * so is the real failure, so the UI labels this one as the channel's and offers the wider one by name.</p>
 */
export function useSearch(api: Api, channel: string, term: string) {
  const [found, setFound] = useState<{ key: string; items: Message[]; earlier: boolean } | null>(null)
  const [error, setError] = useState('')
  const q = term.trim()
  const key = channel + '\u0000' + q
  useEffect(() => {
    if (!q) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      // Paging backwards from the tail returns the *newest* matches; afterId=0 would return the oldest
      // fifty and call them the results. `q` ignores waitSeconds, so this can never long-poll.
      api<MessagePage>('/messages' + query({ channel, q, beforeId: TAIL, limit: 50 }), { signal: controller.signal })
        .then(page => { setFound({ key, items: [...page.items].reverse(), earlier: page.hasOlder }); setError('') })
        .catch(err => { if (!controller.signal.aborted) { setFound({ key, items: [], earlier: false }); setError(reason(err)) } })
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, channel, q, key])
  // Derived, not stored: the previous term's hits stay on screen while the next request is in flight,
  // and clearing the box returns to the live tail without a round trip.
  return { results: q ? found?.items ?? null : null, earlier: !!q && !!found?.earlier, searching: !!q && found?.key !== key, error: q ? error : '' }
}

/**
 * THE WHOLE BOARD -- tasks, wiki pages and messages -- debounced the same way, one request per settled
 * query.
 *
 * <p>`kind` narrows to one of them and raises the limit in the same step, because the two were never
 * independent decisions: picking a kind IS asking for more of it, and the endpoint takes a per-kind
 * limit precisely so a client already showing one kind can ask without inventing a filter over a mixed
 * response. Narrowing RE-QUERIES rather than filtering what is held, which costs a round trip and buys
 * the thing the endpoint's single statement exists for -- one snapshot of a board that is being written
 * to. Merging a narrowed read into a wider one would report counts assembled from two different moments,
 * which is the failure the server went to some trouble to avoid.</p>
 *
 * <p>The blank case never leaves the browser: `?q=` with nothing in it is a 400 by design, so a UI that
 * sent it on every cleared box would turn its own empty state into an error.</p>
 */
export function useBoardSearch(api: Api, term: string, kind: string) {
  const [found, setFound] = useState<{ key: string; results: SearchResults | null } | null>(null)
  const [error, setError] = useState('')
  const q = term.trim()
  const key = kind + '\u0000' + q
  useEffect(() => {
    if (!q) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      api<SearchResults>('/search' + query({ q, kind, limit: kind ? WIDE : NARROW }), { signal: controller.signal })
        .then(results => { setFound({ key, results }); setError('') })
        // The key is stored even on a failure, so the spinner stops and the error is what the reader
        // sees. Leaving it unset would leave the view saying "Searching…" over a request that is over.
        .catch(err => { if (!controller.signal.aborted) { setFound({ key, results: null }); setError(reason(err)) } })
    }, 250)
    return () => { clearTimeout(timer); controller.abort() }
  }, [api, q, kind, key])
  return { results: q ? found?.results ?? null : null, searching: !!q && found?.key !== key, error: q ? error : '' }
}
