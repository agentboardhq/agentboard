import { workerEventSummary } from './workereventsummary'
import { workerRunOutcome } from './workerrunoutcome'
import { workerAnswer } from './workerAnswer'
import { workerActivityLabel } from './workerActivityLabels'
import { filterWorkerActivity, workerActivityFilters, type WorkerActivityFilter } from './workeractivityfilter'
import { WorkerRunControls } from './workerruncontrols'
import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'
import { useWorkerHub } from './workerHub'
import { deriveWorkerSession, type WorkerSessionInput } from './workersessionmodel'

type Activity = {
  runId: string; sequence: number; taskId: number | null; status: string
  observedAt: string; receivedAt: string
  events: { kind: string; text: string; at: string | null }[]; answer: string
  control?: { messageId: number; channel: string; mode: 'run' | 'clarification'; canSteer: boolean; transport?: 'channel' | 'conversation' } | null
}
export type WorkerControlDraft = { messageId: number; channel: string; body: string; taskId: number; mode: string; transport?: 'channel' | 'conversation'; runId?: string; action?: 'answer' | 'steer' | 'stop' | 'accept-review' }
type Page = { items: Activity[]; hasMore: boolean; nextBefore: string | null }
type ReadState = { page: Page | null; loading: boolean; error: boolean; checkedAt: number | null }
const initial: ReadState = { page: null, loading: true, error: false, checkedAt: null }
const bounded = (text: string, limit = 2000) => text.length > limit ? text.slice(0, limit) + '… [truncated]' : text
function timestamp(value: string | null) {
  return value && Number.isFinite(Date.parse(value))
    ? <time dateTime={value}>{new Date(value).toLocaleString()}</time> : 'Unavailable'
}

type FeedProps = { api: Api; agentId: string; host?: WorkerSessionInput['host']; onControl?: (draft: WorkerControlDraft) => void }

export function WorkerActivityFeed({ api, agentId, host = null, onControl }: FeedProps) {
  const [identity, setIdentity] = useState({ api, agentId, generation: 0 })
  // Remount before rendering another identity: even cached history must not cross an auth boundary.
  if (identity.api !== api || identity.agentId !== agentId) {
    setIdentity({ api, agentId, generation: identity.generation + 1 })
  }
  return <ActivityFeed key={identity.generation} api={api} agentId={agentId} host={host} onControl={onControl} />
}

function ActivityFeed({ api, agentId, host = null, onControl }: FeedProps) {
  const hub = useWorkerHub(api)
  const [latest, setLatest] = useState<ReadState>(initial)
  const [history, setHistory] = useState<ReadState>(initial)
  const [before, setBefore] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const [filter, setFilter] = useState<WorkerActivityFilter>('all')
  const [now, setNow] = useState(Date.now())
  const refresh = useRef<() => void>(() => {})
  const endpoint = '/agents/' + encodeURIComponent(agentId) + '/worker-activity?limit=20'

  useEffect(() => {
    let active = true, request = 0
    const read = async () => {
      const current = ++request
      setLatest(state => ({ ...state, loading: true }))
      try {
        const page = await api<Page>(endpoint)
        if (active && current === request) { setNow(Date.now()); setLatest({ page, loading: false, error: false, checkedAt: Date.now() }) }
      } catch {
        if (active && current === request) setLatest(state => ({ ...state, loading: false, error: true }))
      }
    }
    refresh.current = () => { void read() }
    void read()
    const timer = setInterval(() => {
      setNow(Date.now())
      if (!document.hidden) void read()
    }, 15000)
    const visible = () => { if (!document.hidden) { setNow(Date.now()); void read() } }
    document.addEventListener('visibilitychange', visible)
    return () => { active = false; refresh.current = () => {}; clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [api, endpoint])

  const revision = useRef(hub.revision)
  useEffect(() => {
    if (revision.current !== hub.revision) { revision.current = hub.revision; refresh.current() }
  }, [hub.revision])

  useEffect(() => {
    if (before === null) return
    let active = true
    setHistory(initial)
    api<Page>(endpoint + '&before=' + encodeURIComponent(before)).then(page => {
      if (active) setHistory({ page, loading: false, error: false, checkedAt: Date.now() })
    }).catch(() => { if (active) setHistory({ ...initial, loading: false, error: true }) })
    return () => { active = false }
  }, [api, endpoint, before, retry])

  const selected = before === null ? latest : history
  const page = selected.page
  // Keep server order; duplicate runs can occur at a page boundary or during ingestion.
  const seen = new Set<string>()
  const items = (page?.items ?? []).filter(item => {
    if (seen.has(item.runId)) return false
    seen.add(item.runId); return true
  }).slice(0, 20)
  const filtered = filterWorkerActivity(items, filter)
  const visibleItems = filtered.items
  const stale = latest.error || (latest.checkedAt !== null && now - latest.checkedAt > 30000)
  const renderRun = (item: Activity) => {
    const session = deriveWorkerSession({ now, host, activity: { ...item, control: item.control ?? null }, activityReadFailed: stale || before !== null })
    return <article className="connection-card" key={item.runId}>
      <h4>{workerRunOutcome(item.status, item.answer)}</h4>
      <p>{item.taskId !== null && Number.isSafeInteger(item.taskId) && item.taskId > 0 ? <a href={'#task/' + item.taskId}>Task #{item.taskId}</a> : 'No task reported'}</p>
      <details><summary>Run details</summary><p>Run {bounded(item.runId, 160)} · Sequence {item.sequence}</p><p>Host observed: {timestamp(item.observedAt)} · Board received: {timestamp(item.receivedAt)}</p></details>
      {/* Durable questions use the same session projection as live controls; the host still rechecks authority. */}
      {onControl && item.control && item.taskId && session.actions.stop &&
        <div role="group" aria-label={'Controls for task ' + item.taskId}>
          <WorkerRunControls agentId={agentId}
            capabilities={{ steer: !!session.actions.steer, answer: !!session.actions.answer, stop: !!session.actions.stop }}
            run={item.control.mode === 'run' ? { state: 'active', freshness: 'current', runId: item.runId, replyTo: item.control.messageId } : null}
            clarification={item.control.mode === 'clarification' ? { state: 'current', taskId: item.taskId, replyTo: item.control.messageId } : null}
            onPrepare={draft => onControl({ ...item.control!, messageId: draft.target.replyTo, taskId: item.taskId!,
              ...(item.control!.transport === 'conversation' ? { runId: item.runId, action: draft.action, body: '' } :
                { body: draft.action === 'answer' ? '/resume #' + item.taskId + ' ' : draft.action === 'stop' ? (draft.target.kind === 'clarification' ? '/stop #' + item.taskId : '/stop') : '' }) })}/>
          <p>Opens an exact reply draft. Nothing is sent until you post it; the worker rechecks permission and current state.</p>
          {item.control.mode === 'clarification' && <p>This is a saved question. The worker accepts your answer only if it is still waiting for this question; answering does not approve host tools or increase its budget.</p>}
        </div>}
      {item.answer && <div className="worker-response"><small>{['starting', 'running', 'awaiting-input'].includes(item.status) ? 'Response so far' : 'Saved response'}</small><SavedAnswer answer={item.answer} /></div>}
      {['starting', 'running', 'awaiting-input'].includes(item.status) && item.events.length > 0 && <section aria-label="Recent tool activity">{item.events.filter(event => event.kind !== 'agentMessage').slice(-4).map((event, index) => <details className="worker-tool-card" key={index}><summary>{workerActivityLabel(event.kind)}</summary><p style={{whiteSpace:'pre-wrap', overflowWrap:'anywhere'}}>{workerEventSummary(event.kind, event.text)}</p></details>)}</section>}
      {item.events.length > 0 && <details><summary>Event details ({item.events.length})</summary>
        <ol>{item.events.slice(-60).map((event, index) => <li key={index}><strong>{workerActivityLabel(event.kind)}</strong> · {timestamp(event.at)}<p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{workerEventSummary(event.kind, event.text)}</p></li>)}</ol>
        {item.events.length > 60 && <p>Showing the latest 60 events; earlier events omitted.</p>}
      </details>}
    </article>
  }
  return <section aria-label="Worker activity" className="connection-card">
    <h3>Worker activity</h3>
    <div className="worker-activity-filters" role="group" aria-label="Filter loaded activity">{workerActivityFilters.map(option => <button type="button" className="secondary" key={option.id} aria-pressed={filter === option.id} onClick={() => setFilter(option.id)}>{option.label} ({filtered.counts[option.id]})</button>)}</div>
    <p className="worker-chat-help">Counts cover this loaded page only. Finished output still needs task review.</p>
    <p role="status">Board connection: {hub.connection} · activity updates automatically</p>
    <details><summary>About activity updates</summary><p>Saved activity reports do not establish whether a worker is currently running. Board notifications trigger updates; a 15-second recovery check catches missed notifications.</p></details>
    {latest.checkedAt !== null && <p>Latest activity checked: {timestamp(new Date(latest.checkedAt).toISOString())}</p>}
    {stale && <p role="status">Latest activity may be stale.</p>}
    {before !== null && <><p>Viewing older activity. Live updates refresh the latest page separately.</p><button type="button" className="secondary" onClick={() => { setBefore(null); refresh.current() }}>Latest activity</button></>}
    {latest.error && before !== null && <p role="alert">Latest activity refresh failed. <button type="button" onClick={() => refresh.current()}>Retry latest activity</button></p>}
    {selected.loading && <p role="status">{page ? 'Refreshing activity…' : 'Loading activity…'}</p>}
    {selected.error && <p role="alert">Activity could not be loaded. <button type="button" onClick={() => before === null ? refresh.current() : setRetry(value => value + 1)}>Retry</button></p>}
    {page && !selected.error && !selected.loading && items.length === 0 && <p>No activity on this page for {agentId}.</p>}
    {page && !selected.error && !selected.loading && items.length > 0 && visibleItems.length === 0 && <p>No matching runs on this loaded page.</p>}
    {visibleItems.filter(item => filter !== 'all' || before !== null || ['running', 'starting', 'awaiting-input', 'cancellation-requested'].includes(item.status)).map(renderRun)}
    {filter === 'all' && before === null && items.some(item => !['running', 'starting', 'awaiting-input', 'cancellation-requested'].includes(item.status)) && <details className="worker-run-history"><summary>Previous runs ({items.filter(item => !['running', 'starting', 'awaiting-input', 'cancellation-requested'].includes(item.status)).length})</summary><div className="worker-run-history-content">{items.filter(item => !['running', 'starting', 'awaiting-input', 'cancellation-requested'].includes(item.status)).map(renderRun)}</div></details>}

    {page?.hasMore && page.nextBefore && <button type="button" className="secondary" disabled={selected.loading || page.nextBefore === before} onClick={() => setBefore(page.nextBefore)}>Older activity</button>}
  </section>
}

function SavedAnswer({ answer }: { answer: string }) {
  const [expanded, setExpanded] = useState(false)
  const readable = workerAnswer(answer)
  return <div>
    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{bounded(readable, expanded ? 16000 : 4000)}</p>
    {readable.length > 4000 && <button type="button" className="secondary" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? 'Show less' : 'Show full answer'}</button>}
  </div>
}
