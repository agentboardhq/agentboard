import { useEffect, useRef, useState } from 'react'
import { newId, type Api, type WhoAmI } from './api'
import { conversationDraftKey, restoreConversationDraft, saveConversationDraft, type ConversationDraft, type ConversationEntry } from './AgentWorkerInteractionDraft'
import { useWorkerHub } from './workerHub'
import type { WorkerControlDraft } from './WorkerActivityFeed'

type Entry = ConversationEntry
type Row = { id: number; principal: string; createdAt: string; entry: Entry }
type Page = { items: Row[]; hasMore: boolean; nextCursor: string | null }
type Props = { api: Api; agentId: string; openChatRequest?: number; controlRequest?: (WorkerControlDraft & { sequence: number }) | null }

export function AgentWorkerConversation(props: Props) {
  const [identity, setIdentity] = useState({ api: props.api, agentId: props.agentId, generation: 0 })
  if (identity.api !== props.api || identity.agentId !== props.agentId)
    setIdentity({ api: props.api, agentId: props.agentId, generation: identity.generation + 1 })
  return <Conversation key={identity.generation} {...props} />
}

function Conversation({ api, agentId, controlRequest, openChatRequest = 0 }: Props) {
  const hub = useWorkerHub(api)
  const endpoint = '/agents/' + encodeURIComponent(agentId) + '/worker-conversation'
  const [rows, setRows] = useState<Row[]>([])
  const [before, setBefore] = useState<string | null>(null)
  const [hasOlder, setHasOlder] = useState(false)
  const [body, setBody] = useState('')
  const [target, setTarget] = useState<WorkerControlDraft | null>(null)
  const [pending, setPending] = useState<Entry | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [sendError, setSendError] = useState('')
  const [draftKey, setDraftKey] = useState<string | null>(null)
  const [unreadableDraftKey, setUnreadableDraftKey] = useState<string | null>(null)
  const [recovered, setRecovered] = useState(false)
  const [latestRequest, setLatestRequest] = useState(0)
  const [browsing, setBrowsing] = useState(false)
  const [newEntries, setNewEntries] = useState(false)
  const historyMode = useRef(false)
  const historyGeneration = useRef(0)
  const refresh = useRef<() => void>(() => {})
  const mounted = useRef(true)
  const sending = useRef(false)
  const handled = useRef(0)
  const log = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const follow = useRef(true)
  const merge = (incoming: Row[], olderPage = false) => setRows(current => {
    const ordered = [...new Map([...current, ...incoming].map(row => [row.id, row])).values()].sort((a, b) => a.id - b.id)
    return olderPage ? ordered.slice(0, 500) : ordered.slice(-500)
  })
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    let active = true
    api<WhoAmI>('/whoami').then(caller => {
      if (!active) return
      const key = conversationDraftKey(caller, agentId)
      if (!key) throw Error('Identity unavailable')
      const raw = sessionStorage.getItem(key)
      let saved: ConversationDraft | null
      try { saved = restoreConversationDraft(raw) }
      catch {
        setUnreadableDraftKey(key)
        setSendError('This tab’s saved draft cannot be read. It may contain an unconfirmed send. Check conversation history before discarding it; discarding cannot undo a message already sent.')
        return
      }
      if (saved) { setBody(saved.body); setTarget(saved.target); setPending(saved.pending); setRecovered(true) }
      setDraftKey(key)
    }).catch(() => { if (active) setSendError('Could not verify draft identity or restore this tab’s saved draft. Reopen the worker after checking your session. Nothing was sent.') })
    return () => { active = false }
  }, [api, agentId])
  const persist = (draft: ConversationDraft) => {
    if (!draftKey) return false
    try { saveConversationDraft(sessionStorage, draftKey, draft); return true }
    catch { setSendError('This tab could not save recovery information. Nothing new was sent; keep the tab open and retry after browser storage is available.'); return false }
  }
  useEffect(() => { if (openChatRequest) { composer.current?.scrollIntoView?.({ block: 'nearest' }); composer.current?.focus() } }, [openChatRequest])
  useEffect(() => {
    let active = true, running = false, again = false, initialized = false, after = 0
    const read = async () => {
      if (running) { again = true; return }
      running = true
      try {
        // Forward paging drains missed events after reconnect; older history has its own cursor.
        for (let pages = 0; pages < 5 && active; pages++) {
          const page = await api<Page>(endpoint + '?limit=100' + (initialized ? '&after=' + after : ''))
          if (!active) return
          if (!Array.isArray(page.items)) throw Error('Invalid conversation page')
          if (!historyMode.current) merge(page.items)
          else if (page.items.length) setNewEntries(true)
          if (!initialized) { setBefore(page.nextCursor); setHasOlder(page.hasMore) }
          const next = Math.max(after, ...page.items.map(row => row.id))
          const drain = initialized && page.hasMore && next > after
          after = next; initialized = true
          if (!drain) break
        }
        setError('')
      } catch { if (active) setError('Worker conversation unavailable. Retry to reconnect; nothing is sent to a project channel.') }
      finally {
        running = false
        if (active) { setLoading(false); if (again) { again = false; void read() } }
      }
    }
    refresh.current = () => { void read() }
    void read()
    const timer = setInterval(() => { if (!document.hidden) void read() }, 15000)
    const visible = () => { if (!document.hidden) void read() }
    document.addEventListener('visibilitychange', visible)
    return () => { active = false; refresh.current = () => {}; clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [api, endpoint, latestRequest])
  const revision = useRef(hub.revision)
  useEffect(() => { if (revision.current !== hub.revision) { revision.current = hub.revision; refresh.current() } }, [hub.revision])
  useEffect(() => { if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight }, [rows])
  useEffect(() => {
    if (!draftKey || !controlRequest || controlRequest.transport !== 'conversation' || handled.current === controlRequest.sequence) return
    handled.current = controlRequest.sequence
    if (body.trim() || target || pending || busy) { setSendError('Finish the current draft before selecting another control. Nothing was sent.'); return }
    if (persist({ body, target: controlRequest, pending })) { setTarget(controlRequest); setSendError('') }
  }, [controlRequest, body, target, pending, busy, draftKey])

  const older = async () => {
    const cursor = historyMode.current ? before : rows[0]?.id.toString() ?? before
    if (!cursor || loading) return
    const generation = historyGeneration.current
    setLoading(true); follow.current = false; historyMode.current = true; setBrowsing(true)
    try {
      const page = await api<Page>(endpoint + '?limit=100&before=' + encodeURIComponent(cursor))
      if (!Array.isArray(page.items)) throw Error('Invalid conversation page')
      if (mounted.current && generation === historyGeneration.current) { merge(page.items, true); setBefore(page.nextCursor); setHasOlder(page.hasMore); setError('') }
    } catch { if (mounted.current && generation === historyGeneration.current) setError('Older conversation could not be loaded. Retry older messages.') }
    finally { if (mounted.current && generation === historyGeneration.current) setLoading(false) }
  }
  const send = async () => {
    if (!draftKey || sending.current || (!pending && !body.trim() && target?.action !== 'stop')) return
    if (!pending && target?.action === 'answer' && body.trim().length > 8000) { setSendError('Answers must be 8,000 characters or fewer. Your draft is retained.'); return }
    const entry: Entry = pending ?? { requestId: newId(), kind: target ? 'command' : 'message', body: body.trim(),
      ...(target ? { taskId: target.taskId, runId: target.runId, replyTo: target.messageId, action: target.action } : {}) }
    // Freeze the entire request until acknowledged: a timeout cannot turn Retry into another command.
    if (!persist({ body, target, pending: entry })) return
    sending.current = true; setPending(entry); setBusy(true); setSendError('')
    try {
      const row = await api<Row>(endpoint, { method: 'POST', body: JSON.stringify(entry) })
      if (mounted.current) { if (historyMode.current) setNewEntries(true); else merge([row]); persist({ body: '', target: null, pending: null }); setPending(null); setBody(''); setTarget(null); setRecovered(false); refresh.current() }
    } catch { if (mounted.current) setSendError('Send not confirmed. Retry sends the identical request; do not assume the worker received it.') }
    finally { sending.current = false; if (mounted.current) setBusy(false) }
  }
  return <section className="connection-card worker-chat" aria-label="Worker conversation">
    <h3>Chat with {agentId}</h3>
    <p role="status">{hub.connection} · separate worker conversation</p>
    <p className="worker-chat-help">Visible to board participants. This conversation does not add messages to a project channel.</p>
    {error && <p role="alert">{error} <button type="button" onClick={() => refresh.current()}>Reconnect</button></p>}
    {(hasOlder || (!browsing && rows.length >= 500)) && <button type="button" disabled={loading} onClick={() => void older()}>Older messages</button>}
    {browsing && <button type="button" onClick={() => {
      historyGeneration.current++
      historyMode.current = false; follow.current = true; setBrowsing(false); setNewEntries(false); setRows([]); setBefore(null); setHasOlder(false); setLatestRequest(n => n + 1)
    }}>{newEntries ? 'New messages · return to latest' : 'Return to latest'}</button>}
    {rows.length >= 500 && <p>Showing at most 500 messages. Older history remains on the board; use Older messages to continue browsing.</p>}
    {loading && <p role="status">Loading conversation…</p>}
    <div className="worker-conversation-scroll" role="log" aria-label="Conversation history" aria-live="polite" ref={log} onScroll={() => { const node = log.current; if (node) follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60 }}>
      {rows.map(row => <article key={row.id} className="connection-card worker-chat-message">
        <small>{row.principal} · {row.entry.kind} · {new Date(row.createdAt).toLocaleString()}</small>
        {row.entry.taskId && <a href={'#task/' + row.entry.taskId}> Task #{row.entry.taskId}</a>}
        <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.entry.body || (row.entry.action === 'stop' ? 'Stop requested' : '')}</p>
        {row.entry.kind === 'command' && <small>{receiptLabel(row, rows, agentId)}</small>}
        {row.entry.kind === 'message' && <small>Saved on board · no execution implied</small>}
        {row.principal === 'agent:' + agentId && row.entry.kind === 'question' && row.entry.taskId && row.entry.runId &&
          (questionAnswered(row, rows, agentId) ? <small>Answer delivered by worker</small> : questionSuperseded(row, rows, agentId) ? <small>Historical question · a newer question or run is shown below</small> : <button type="button" disabled={!draftKey || busy || !!pending || !!target || !!body.trim()} onClick={() => {
            const answer: WorkerControlDraft = { transport: 'conversation', mode: 'clarification', action: 'answer', channel: '', body: '', messageId: row.id, taskId: row.entry.taskId!, runId: row.entry.runId! }
            if (persist({ body: '', target: answer, pending: null })) { setTarget(answer); composer.current?.focus() }
          }}>Answer this question</button>)}
        {row.principal === 'agent:' + agentId && row.entry.kind === 'result' && row.entry.resultState === 'review' && row.entry.taskId && row.entry.runId &&
          (reviewAccepted(row, rows, agentId) ? <small>Review accepted by worker</small> : <button type="button" disabled={!draftKey || busy || !!pending || !!target || !!body.trim()} onClick={() => {
            const review: WorkerControlDraft = { transport: 'conversation', mode: 'review', action: 'accept-review', channel: '', body: '', messageId: row.id, taskId: row.entry.taskId!, runId: row.entry.runId! }
            if (persist({ body: '', target: review, pending: null })) { setTarget(review); composer.current?.focus() }
          }}>Record review acceptance</button>)}
      </article>)}
      {!loading && !error && rows.length === 0 && <p>No conversation yet.</p>}
    </div>
    <div className="worker-composer">
    {recovered && <p role="status">Restored this tab’s draft. Nothing was sent automatically; review it before sending or retrying.</p>}
    {target && <p role="status">{target.action === 'accept-review' ? 'Accept review' : target.action === 'answer' ? 'Answer' : target.action === 'stop' ? 'Stop' : 'Steer'} task #{target.taskId} · target {target.messageId}</p>}
    {target?.action === 'answer' && <p>Your answer targets this question only. The worker checks whether it is still waiting and whether you may answer; sending does not grant tool permissions or additional turns.</p>}
    {target?.action === 'accept-review' && <p>First review the artifacts and complete the task on the board. Enter what you verified or integrated. The configured reviewer must send this; the worker checks the exact result before clearing its local review barrier. This does not complete tasks or increase allowance.</p>}
    <label>Message to worker<textarea ref={composer} value={body} maxLength={target?.action === 'accept-review' ? 2000 : target?.action === 'answer' ? 8000 : 16000} disabled={!draftKey || busy || !!pending} onChange={event => { setBody(event.target.value); persist({ body: event.target.value, target, pending }) }} /></label>
    {sendError && <p role="alert">{sendError}</p>}
    {unreadableDraftKey && <button type="button" onClick={() => {
      try {
        sessionStorage.removeItem(unreadableDraftKey)
        setDraftKey(unreadableDraftKey); setUnreadableDraftKey(null); setSendError('')
      } catch { setSendError('Browser storage is unavailable. The unreadable draft was not discarded; nothing was sent.') }
    }}>Discard unreadable local draft</button>}
    <button type="button" disabled={!draftKey || busy || (!pending && !body.trim() && target?.action !== 'stop')} onClick={() => void send()}>{busy ? 'Sending…' : pending ? 'Retry same message' : target?.action === 'stop' ? 'Send stop request' : target?.action === 'accept-review' ? 'Send review acceptance' : target?.action === 'answer' ? 'Send answer' : 'Send message'}</button>
    {!pending && target && <button type="button" disabled={busy} onClick={() => { if (persist({ body, target: null, pending })) setTarget(null) }}>Cancel control</button>}
    <p className="worker-chat-help">Use activity controls to answer, steer or stop an exact run. Ordinary messages are saved context; they do not start work or approve tools.</p>
    </div>
  </section>
}

export function reviewAccepted(result: Row, rows: Row[], agentId: string) {
  // Historical prose and other runs cannot dismiss a result's review action.
  return result.principal === 'agent:' + agentId && result.entry.kind === 'result' && result.entry.resultState === 'review'
    && rows.some(command => command.id > result.id && command.entry.kind === 'command'
      && command.entry.action === 'accept-review' && command.entry.replyTo === result.id
      && command.entry.taskId === result.entry.taskId && command.entry.runId === result.entry.runId
      && rows.some(receipt => receipt.id > command.id && receipt.principal === 'agent:' + agentId
        && receipt.entry.kind === 'receipt' && receipt.entry.receiptState === 'review-accepted'
        && receipt.entry.replyTo === command.id && receipt.entry.taskId === result.entry.taskId
        && receipt.entry.runId === result.entry.runId))
}

export function receiptLabel(command: Row, rows: Row[], agentId: string) {
  const receipt = [...rows].reverse().find(row => row.principal === 'agent:' + agentId && row.entry.kind === 'receipt' && row.entry.replyTo === command.id && row.entry.taskId === command.entry.taskId && row.entry.runId === command.entry.runId)
  // A receipt confirms dispatch, not termination; only the same worker/run's later result can close it.
  const cancelled = receipt?.entry.receiptState === 'stop-requested' && command.entry.action === 'stop'
    && rows.some(row => row.id > receipt.id && row.principal === 'agent:' + agentId && row.entry.kind === 'result'
      && row.entry.taskId === command.entry.taskId && row.entry.runId === command.entry.runId && row.entry.resultState === 'cancelled')
  if (cancelled) return 'Worker confirmed cancellation · task not completed'
  if (receipt?.entry.receiptState === 'review-accepted' && command.entry.action === 'accept-review') return 'Worker recorded review acceptance'
  const labels: Record<string, string> = { 'steering-accepted': 'Worker accepted steering', 'answer-sent': 'Worker delivered answer', 'stop-requested': 'Worker requested stop · awaiting termination', refused: 'Worker refused command', unsupported: 'Worker cannot perform this control', uncertain: 'Delivery uncertain · inspect worker before retrying' }
  return labels[receipt?.entry.receiptState ?? ''] ?? 'Saved on board · awaiting worker acknowledgment'
}


export function questionAnswered(question: Row, rows: Row[], agentId: string) {
  // A posted answer is not delivery, and an answer to another question cannot dismiss this one.
  return question.principal === 'agent:' + agentId && question.entry.kind === 'question'
    && rows.some(command => command.id > question.id && command.entry.kind === 'command'
      && command.entry.action === 'answer' && command.entry.replyTo === question.id
      && command.entry.taskId === question.entry.taskId && command.entry.runId === question.entry.runId
      && rows.some(receipt => receipt.id > command.id && receipt.principal === 'agent:' + agentId
        && receipt.entry.kind === 'receipt' && receipt.entry.receiptState === 'answer-sent'
        && receipt.entry.replyTo === command.id && receipt.entry.taskId === question.entry.taskId
        && receipt.entry.runId === question.entry.runId))
}


export function questionSuperseded(question: Row, rows: Row[], agentId: string) {
  // Only observed worker events establish replacement. Unrelated work and human prose do not.
  return rows.some(row => row.id > question.id && row.principal === 'agent:' + agentId
    && row.entry.taskId === question.entry.taskId
    && (row.entry.kind === 'question' || (row.entry.kind === 'run' && row.entry.runId !== question.entry.runId)))
}
