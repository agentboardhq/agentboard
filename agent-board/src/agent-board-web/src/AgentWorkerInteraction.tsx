import { useWorkerHub } from './workerHub'
import { useEffect, useRef, useState } from 'react'
import { newId, type Api, type Channel, type Message, type WhoAmI } from './api'
import type { WorkerControlDraft } from './WorkerActivityFeed'
import { WorkerDeliveryStatus, type WorkerDeliveryState } from './workerdeliverystatus'

// The board authenticates the author, not the host's claim. Match both sides of
// the reply chain; unrelated worker prose or a copied sender label proves nothing.
export function workerDeliveryReceipt(sent: Message, history: Message[], agentId: string): { state: WorkerDeliveryState; receiptId: number } | null {
  if (sent.recipient !== agentId) return null
  const states: Record<string, WorkerDeliveryState> = { 'steering-accepted': 'steering-accepted', 'answer-sent': 'clarification-delivered', 'stop-requested': 'stop-requested', refused: 'refused', unsupported: 'refused', uncertain: 'delivery-uncertain' }
  for (const message of [...history].sort((a, b) => b.id - a.id)) {
    if (!Number.isSafeInteger(message.id) || message.id <= sent.id || message.principal !== 'agent:' + agentId || message.channel !== sent.channel || message.replyTo !== sent.id || message.kind !== 'update') continue
    const value = message.meta?.workerControlReceipt
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const receipt = value as Record<string, unknown>
    if (receipt.version !== 1 || receipt.messageId !== sent.id || receipt.targetMessageId !== sent.replyTo || !Number.isSafeInteger(sent.replyTo) || (sent.replyTo ?? 0) <= 0 ||
      typeof receipt.runId !== 'string' || !receipt.runId.trim() || !Number.isSafeInteger(receipt.taskId) || Number(receipt.taskId) <= 0 ||
      typeof receipt.state !== 'string' || !Object.hasOwn(states, receipt.state)) continue
    return { state: states[receipt.state], receiptId: message.id }
  }
  return null
}

// Capability links stay in this component's memory: storing them on the board would expose local access.
export function localViewerHref(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search ||
      !/^#[A-Za-z0-9_-]{32,128}$/.test(url.hash)) return null
    return url.href
  } catch { return null }
}

export function AgentWorkerInteraction({ api, agentId, openChatRequest = 0, controlRequest = null }: { api: Api; agentId: string; openChatRequest?: number; controlRequest?: (WorkerControlDraft & {sequence: number}) | null }) {
  const hub = useWorkerHub(api)
  const [tab, setTab] = useState<'activity'|'chat'>('chat')
  const panel = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!openChatRequest) return
    setTab('chat')
    panel.current?.scrollIntoView?.({ block: 'nearest' })
    panel.current?.focus()
  }, [openChatRequest])
  const [viewer, setViewer] = useState('')
  const [channels, setChannels] = useState<Channel[]>([])
  const [identity, setIdentity] = useState('')
  const [channel, setChannel] = useState('')
  const [body, setBody] = useState('')
  // Retain the selected preview across paging so the visible target matches the frozen retry parent.
  const [replyTarget, setReplyTarget] = useState<{ id: number; author: string; preview: string } | null>(null)
  const replyTo = replyTarget?.id ?? null
  const [action, setAction] = useState<{kind: 'answer' | 'steer' | 'stop'; prefix: string} | null>(null)
  const stopDraft = action?.kind === 'stop' || /^\/stop(?: #[1-9][0-9]*)?$/.test(body.trim())
  const outgoingBody = action ? (action.prefix + body.trim()).trim() : body.trim()
  const hasContent = action?.kind === 'stop' || !!body.trim()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState<Message[]>([])
  const [history, setHistory] = useState<Message[]>([])
  const [deliveryReceipts, setDeliveryReceipts] = useState<Record<number, {state: WorkerDeliveryState; receiptId: number}>>({})
  useEffect(() => {
    setDeliveryReceipts(previous => {
      const next = { ...previous }
      for (const message of sent) {
        const receipt = workerDeliveryReceipt(message, history, agentId)
        if (receipt && receipt.receiptId > (next[message.id]?.receiptId ?? 0)) next[message.id] = receipt
      }
      return next
    })
  }, [history, sent, agentId])
  const conversation = useRef<HTMLElement>(null)
  const followConversation = useRef(true)
  useEffect(() => {
    if (followConversation.current && conversation.current) conversation.current.scrollTop = conversation.current.scrollHeight
  }, [history])
  const [historyError, setHistoryError] = useState('')
  const [historyBusy, setHistoryBusy] = useState(false)
  const [historyStatus, setHistoryStatus] = useState('')
  const [older, setOlder] = useState(false)
  const [before, setBefore] = useState('9223372036854775807')
  const [refresh, setRefresh] = useState(0)
  const [newMessages, setNewMessages] = useState(false)
  const latestSeen = useRef<number | null>(null)
  const reread = useRef<() => void>(() => {})
  const pending = useRef<{ id: string; body: string; channel: string; replyTo: number | null; agentId: string } | null>(null)
  useEffect(() => {
    if (tab !== 'chat') return
    let active = true
    Promise.all([api<Channel[]>('/channels'), api<WhoAmI>('/whoami')]).then(([rows, caller]) => {
      if (!active) return
      setChannels(rows.filter(row => !row.archived))
      setIdentity(caller.agentId || caller.humanName || 'operator')
    }).catch(() => { if (active) setError('Could not load message setup. Reopen Chat to retry.') })
    return () => { active = false }
  }, [api, tab])
  useEffect(() => {
    setReplyTarget(null); setAction(null); setHistory([]); setBefore('9223372036854775807'); setOlder(false)
    setHistoryStatus('')
    latestSeen.current = null; setNewMessages(false); followConversation.current = true
  }, [api, agentId, channel])
  const handledControl = useRef(0)
  useEffect(() => {
    if (!controlRequest || controlRequest.transport === 'conversation' || handledControl.current === controlRequest.sequence) return
    if (busy || pending.current || body.trim() || action) {
      handledControl.current = controlRequest.sequence
      setError('Finish or clear the current draft before selecting a worker control. Nothing was sent.')
      return
    }
    setTab('chat')
    if (channel !== controlRequest.channel) { setChannel(controlRequest.channel); return }
    handledControl.current = controlRequest.sequence
    setReplyTarget({id:controlRequest.messageId, author:agentId, preview:'Task #' + controlRequest.taskId + ' · ' + controlRequest.mode + ' receipt'})
    const prefix = controlRequest.body.trim()
    const kind = prefix.startsWith('/stop') ? 'stop' : prefix.startsWith('/resume ') ? 'answer' : 'steer'
    setAction({kind, prefix: kind === 'answer' ? prefix + ' ' : prefix})
    setBody('')
    panel.current?.scrollIntoView?.({block:'nearest'})
    panel.current?.querySelector('textarea')?.focus()
  }, [controlRequest, channel, busy, body, agentId, action])
  useEffect(() => {
    if (tab !== 'chat' || !channel) return
    let active = true, reading = false, again = false
    async function read(initial = false) {
      if (reading) { again = true; return }
      const checking = !initial && before !== '9223372036854775807'
      reading = true
      if (!checking) setHistoryBusy(true)
      // Announce explicit navigation, without repeating loading feedback on every live update.
      if (initial) setHistoryStatus('Reading messages…')
      try {
        if (checking) {
          // Follow the authenticated channel feed from the last latest page, so reconnects
          // cannot lose a worker reply behind a busy channel's unrelated broadcasts.
          if (latestSeen.current === null) return
          let more = true
          // Bound recovery work even when broadcasts arrive faster than we can page;
          // the retained cursor lets the next notification or timer resume safely.
          for (let pages = 0; active && more && pages < 5; pages++) {
            const cursor: number = latestSeen.current
            const page = await api<{items: Message[]; hasMore: boolean}>('/messages?' + new URLSearchParams({channel, afterId: String(cursor), limit:'100'}))
            if (!active) return
            if (page.items.some(m => m.id > cursor && m.channel === channel && (m.recipient === agentId || m.principal === 'agent:' + agentId))) setNewMessages(true)
            const next = Math.max(cursor, ...page.items.map(m => m.id))
            latestSeen.current = next
            more = page.hasMore && next > cursor
          }
          return
        }
        // Read a bounded channel page, not a recipient-only feed that would hide worker replies.
        const page = await api<{items: Message[]; hasOlder: boolean}>('/messages?' + new URLSearchParams({channel, beforeId: before, limit:'100'}))
        if (!active) return
        setHistory([...new Map(page.items.map(message => [message.id, message])).values()].sort((a, b) => a.id - b.id)); setOlder(page.hasOlder); setHistoryError('')
        setHistoryStatus(page.hasOlder ? 'Messages loaded. Older channel messages are available.' : 'Messages loaded. No older channel messages are available.')
        if (before === '9223372036854775807') {
          latestSeen.current = Math.max(0, ...page.items.map(m => m.id))
          setNewMessages(false)
        }
      } catch { if (active) { setHistoryStatus(''); setHistoryError('Message history unavailable. Previously loaded messages may be stale.') } }
      finally {
        reading = false
        if (active) { setHistoryBusy(false); if (again) { again = false; void read() } }
      }
    }
    reread.current = () => { void read() }
    void read(true)
    const timer = setInterval(() => { if (!document.hidden) void read() }, 5000)
    return () => { active = false; reread.current = () => {}; clearInterval(timer) }
  }, [api, tab, channel, agentId, before, refresh])
  useEffect(() => { reread.current() }, [hub.revision])
  async function send() {
    if (busy || !identity || !channel || !hasContent || (stopDraft && replyTo === null)) return
    const request = pending.current || { id: newId(), body: outgoingBody, channel, replyTo, agentId }
    pending.current = request
    setBusy(true); setError('')
    try {
      const receipt = await api<Message>('/messages', { method: 'POST', body: JSON.stringify({
        clientMessageId: request.id, channel: request.channel, sender: identity,
        recipient: request.agentId, body: request.body, kind: 'message', replyTo: request.replyTo,
      }) })
      setSent(rows => [...rows, receipt]); setBody(''); setReplyTarget(null); setAction(null); pending.current = null; setRefresh(n => n + 1)
    } catch { setError('Send not confirmed. Retry uses the same message ID; keep this panel open to avoid a duplicate.') }
    finally { setBusy(false) }
  }
  const href = localViewerHref(viewer)
  return <article ref={panel} tabIndex={-1} className="connection-card worker-chat" aria-label="Worker interaction">
    <h3>Chat</h3>
    <div role="group" aria-label="Worker interaction view">
      <button className="secondary" aria-pressed={tab === 'chat'} onClick={() => setTab('chat')}>Chat</button>{' '}
      <button className="secondary" aria-pressed={tab === 'activity'} onClick={() => setTab('activity')}>Local viewer</button>
    </div>
    {tab === 'activity' ? <section aria-label="Local worker activity">
      <p>Open this worker’s private local viewer for tool activity, bounded command output and saved responses. Use the browser on the worker’s PC.</p>
      <label>Private viewer link<input type="password" autoComplete="off" value={viewer} onChange={e => setViewer(e.target.value)} placeholder="Paste the link from live-view-url.txt"/></label>
      {viewer && !href && <p role="alert">Use the generated http://127.0.0.1:port/#access-key link.</p>}
      {href && <a className="secondary" href={href} target="_blank" rel="noopener noreferrer">Open local activity viewer</a>}
      <p>The link stays in this panel’s memory. It is not uploaded or saved. Connection and worker identity must be checked in the viewer; opening it does not start work.</p>
    </section> : <section aria-label="Worker correspondence" className="worker-correspondence">
      <details className="worker-chat-help"><summary>How chat delivery works</summary><p>Board correspondence to <strong>{agentId}</strong> is visible to board participants. Use Steer worker or Answer worker to select the current reply target. Posting is separate from worker delivery. Ordinary messages do not start a turn or approve tools.</p></details>
      {channel && <section aria-label="Worker message history" className="worker-conversation-scroll" tabIndex={0} ref={conversation} onScroll={event => { const node = event.currentTarget; followConversation.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80 }}>
        <h4>Board conversation</h4>
        <p role="status">{hub.connection === 'Live' ? 'Live board connection' : hub.connection + ' · saved messages remain visible; checking for missed updates.'}</p>
        <details><summary>Conversation scope</summary><p>Messages addressed to this worker and messages authored by its verified credential, within this page of 100 channel messages. Latest messages update through the board connection, with a five-second recovery check. A reply is not proof that an instruction was applied.</p></details>
        <button className="secondary" disabled={historyBusy} onClick={() => {setBefore('9223372036854775807'); setRefresh(n => n + 1)}}>Latest messages</button>
        {newMessages && <p role="status">New worker correspondence is available. Choose Latest messages to load it.</p>}
        <p role="status" aria-label="Message history status">{historyStatus}</p>
        {historyError && <p role="alert">{historyError}</p>}
        {history.filter(m => m.recipient === agentId || m.principal === 'agent:' + agentId).map(m => <article className="connection-card" key={m.id}>
          <strong>{m.sender}</strong> <small>{m.principal === 'agent:' + agentId ? 'Verified worker author' : 'Addressed to worker · delivery unconfirmed'}</small>
          <p style={{whiteSpace:'pre-wrap'}}>{m.rendered || m.body}</p>
          <a href={'#message/' + m.id}>Open message {m.id}</a>
          {m.principal === 'agent:' + agentId && <button type="button" className="secondary" disabled={busy || !!pending.current} onClick={() => {
            setAction(null)
            const readable = (m.rendered || m.body).replace(/\s+/g, ' ').trim()
            setReplyTarget({id:m.id, author:m.sender, preview:readable.length > 240 ? readable.slice(0, 240) + '…' : readable})
          }}>Reply to message {m.id}</button>}
        </article>)}
        {!historyBusy && !historyError && !history.some(m => m.recipient === agentId || m.principal === 'agent:' + agentId) && <p>No worker correspondence in this channel page.</p>}
        {older && <button className="secondary" disabled={historyBusy || !history.length} onClick={() => setBefore(String(Math.min(...history.map(m => m.id))))}>Older channel page</button>}
      </section>}
      <p role="status">{busy ? 'Posting board message…' : pending.current ? 'Posting unconfirmed · retry preserves this message and reply target.' : stopDraft ? 'Stop request draft · not sent' : replyTarget ? 'Reply draft · not sent' : 'Ordinary message draft · not sent'}</p>
      {replyTarget && <section aria-label="Selected reply target">
        <p>Replying to <a href={'#message/' + replyTo}>message {replyTo}</a> · {replyTarget.author} · Verified worker author ({agentId})</p>
        <p style={{whiteSpace:'pre-wrap', overflowWrap:'anywhere'}}>{replyTarget.preview || 'No message text.'}</p>
        <button type="button" className="secondary" disabled={busy || !!pending.current} onClick={() => {setReplyTarget(null); setAction(null)}}>Cancel reply</button>
      </section>}
      {/* Runtime messages expose no structured run/decision context or freshness; prose cannot safely select a stop command. */}
      {!action && stopDraft && <p>{replyTo !== null ? 'Post board message sends exactly /stop to the selected reply target. Bare /stop is supported for an active-run reply; a task decision requires /stop #TASK with the correct task ID. This panel cannot verify which context applies. Delivery and stopping are confirmed separately.' : 'Select the exact worker message before posting /stop; this panel cannot verify that it targets an active run.'}</p>}
      {!action && !stopDraft && replyTarget && <p>This reply targets the selected message. Follow its current instructions; a plain reply may not resume a task, and cannot grant permissions.</p>}
      {!stopDraft && !replyTarget && <p>This ordinary board message does not start a worker turn.</p>}
      {action && <p role="status">{action.kind === 'answer' ? 'Answer the worker question below. The task and question are already selected.' : action.kind === 'steer' ? 'Send guidance to the selected running task.' : 'Stop the selected task. Confirmation arrives separately; other queued work may continue.'}</p>}
      <form className="worker-composer" onSubmit={e => { e.preventDefault(); void send() }}>
        <label>Message channel<select value={channel} disabled={busy || !!pending.current} onChange={e => setChannel(e.target.value)}><option value="">Choose a channel</option>{channels.map(row => <option key={row.name} value={row.name}>{row.name}</option>)}</select></label>
        <label>Message to worker<textarea value={body} maxLength={8000 - (action?.prefix.length ?? 0)} disabled={busy || !!pending.current || action?.kind === 'stop'} onChange={e => setBody(e.target.value)}/></label>
        <button className="primary" disabled={busy || !identity || !channel || !hasContent || (stopDraft && replyTo === null)}>{busy ? 'Posting…' : pending.current ? 'Retry same message' : action?.kind === 'answer' ? 'Send answer' : action?.kind === 'steer' ? 'Send guidance' : action?.kind === 'stop' ? 'Stop task' : 'Post board message'}</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <ul role="log" aria-label="Board message receipts" aria-live="polite" aria-relevant="additions" aria-atomic="false">{sent.map(message => {
        const receipt = deliveryReceipts[message.id]
        return <li key={message.id}><a href={'#message/' + message.id}>Message {message.id}</a>{receipt && <small> · Worker-reported receipt</small>}<WorkerDeliveryStatus state={receipt?.state ?? 'posted'} messageHref={receipt ? '#message/' + receipt.receiptId : undefined}/></li>
      })}</ul>

    </section>}
  </article>
}
