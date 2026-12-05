import './workerWorkspace.css'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useWorkerHub } from './workerHub'
import type { Api } from './api'
import { CodexWorkerUsage } from './CodexWorkerUsage'
import { AgentWorkerInteraction } from './AgentWorkerInteraction'
import { AgentWorkerConversation } from './AgentWorkerInteractionConversation'
import { WorkerActivityFeed, type WorkerControlDraft } from './WorkerActivityFeed'
import { deriveWorkerSession } from './workersessionmodel'

export type RuntimeReport = { agentId: string; state: string; detail: string; createdAt: string; basis: string }
export function recentRuntime(report: RuntimeReport | undefined, now: number) {
  const time = Date.parse(report?.createdAt || '')
  return Number.isFinite(time) && time <= now && now - time <= 300_000
}

type TaskQueue = { items: { taskId: number; state: string; turnsUsed?: number; turnAllowance?: number }[]; total: number; truncated: boolean }
type HostStatus = { agentId: string; snapshot: { status: string; observedAt: string; harness: string; mode: string; taskId: number | null; taskQueue?: TaskQueue } | null; receivedAt: string | null; stale: boolean }
const queueLabels: Record<string, string> = { ready: 'Queued for eligibility checks', running: 'Executing', waiting: 'Waiting for clarification', waiting_child: 'Waiting for child result', permission: 'Needs permission', exhausted: 'Turn allowance exhausted', review: 'Awaiting review', quarantined: 'Needs recovery review', blocked: 'Waiting for dependency or reservation', 'scope-blocked': 'Scope needs review', stopped: 'Stopped', failed: 'Failed', unknown: 'Unknown' }
const lifecycleLabels = new Map([
  ['listening', 'Listening for work'], ['working', 'Working'],
  ['awaiting-input', 'Waiting for attention'], ['stopped', 'Stopped'],
  ['failed', 'Failed'], ['unknown', 'Unknown'],
])
function reportTime(value: string | null | undefined) {
  const time = Date.parse(value || '')
  return Number.isFinite(time) ? <time dateTime={value!}>{new Date(time).toLocaleString()}</time> : 'Unavailable'
}
function HostStatusPanel({ api, agentId, onOpenChat, onReport }: { api: Api; agentId: string; onOpenChat: () => void; onReport: (report: HostStatus | null) => void }) {
  const hub = useWorkerHub(api)
  const reread = useRef<() => void>(() => {})
  const lastRevision = useRef(hub.revision)
  const [report, setReport] = useState<HostStatus | null>(null)
  const [error, setError] = useState(false)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    let active = true, pending = false, again = false
    const read = async () => {
      if (pending) { again = true; return }
      pending = true
      try { const value = await api<HostStatus>('/agents/' + encodeURIComponent(agentId) + '/worker-status'); if (active) { setReport(value.agentId === agentId ? value : null); onReport(value.agentId === agentId ? value : null); setError(false); setNow(Date.now()) } }
      catch { if (active) { setError(true); setReport(null); onReport(null) } }
      finally { pending = false; if (active && again) { again = false; void read() } }
    }
    reread.current = () => { void read() }
    void read()
    const timer = setInterval(() => { setNow(Date.now()); if (!document.hidden) void read() }, 15000)
    return () => { active = false; reread.current = () => {}; clearInterval(timer) }
  }, [api, agentId, onReport])
  useEffect(() => { if (lastRevision.current !== hub.revision) { lastRevision.current = hub.revision; reread.current() } }, [hub.revision])
  const snapshot = report?.snapshot
  const session = deriveWorkerSession({ now, host: snapshot && report?.receivedAt ? {
    status: snapshot.status, observedAt: snapshot.observedAt, receivedAt: report.receivedAt, stale: report.stale,
  } : null, activity: null, activityReadFailed: false })
  const fresh = session.worker.freshness === 'fresh'
  const label = lifecycleLabels.get(snapshot?.status || '')
  return <article className="connection-card" aria-label="Host lifecycle status"><h3>Host lifecycle</h3>
    <p role="status" aria-live="polite"><strong>{fresh && label && label !== 'Unknown' ? 'Host reported: ' + label : 'Current process status: unknown'}</strong></p>
    {fresh && snapshot?.status === 'awaiting-input' && <div className="notice"><p>This worker is waiting for attention, which may involve review, exhausted allowance or permission. Its chat may contain details. A message does not approve host tools.</p><button type="button" onClick={onOpenChat}>Open worker chat</button></div>}
    {error && <p role="alert">Host status unavailable; no process state is assumed.</p>}
    {!snapshot && !error && <p>No lifecycle report yet. Enable report_status on the configured host to connect it.</p>}
    {snapshot && <>{!fresh && <p>Last reported status (historical): {label || snapshot.status || 'Unknown'}</p>}<p>{snapshot.harness} · {snapshot.mode} · {snapshot.taskId ? <a href={'#task/' + snapshot.taskId}>Task #{snapshot.taskId}</a> : 'No current task reported'}</p>
      <p>Host observed: {reportTime(snapshot.observedAt)} · Board received: {reportTime(report?.receivedAt)}</p>
      <p>{fresh ? 'Recent report · observed and received within five minutes.' : 'Current process status unknown · stale or invalid report. Both timestamps must be within the last five minutes.'}</p>
      {fresh && (!label || label === 'Unknown') && <p>The host reported an unknown or unrecognized lifecycle state.</p>}

    </>}
    <p>Lifecycle describes the host process, not an execution result, task acceptance or account allowance.</p>
    <p>Refreshes stored status when board updates arrive and every 15 seconds while visible. This panel is not a tool-output stream. The host reports at least once per minute while listening; lost hosts become unknown after five minutes. This is self-reported, not a remote process check.</p>
  </article>
}

function TaskQueuePanel({ report }: { report: HostStatus | null }) {
  const [, tick] = useState(0)
  useEffect(() => { const timer = setInterval(() => tick(value => value + 1), 15000); return () => clearInterval(timer) }, [])
  const snapshot = report?.snapshot
  const fresh = deriveWorkerSession({ now: Date.now(), host: snapshot && report?.receivedAt ? {
    status: snapshot.status, observedAt: snapshot.observedAt, receivedAt: report.receivedAt, stale: report.stale,
  } : null, activity: null, activityReadFailed: false }).worker.freshness === 'fresh'
  const queue = snapshot?.taskQueue
  return <section className="connection-card worker-task-queue" aria-label="Task queue">
    <h3>{fresh ? 'Task states' : 'Last reported task states'}</h3>
    {!queue ? <p>Task queue unavailable from this host report.</p> : <>
      {!fresh && <p>Historical snapshot — current task states are unknown.</p>}
      <p>{queue.total} tasks tracked. Task-level waiting does not by itself stop the listener.</p>
      <ul>{queue.items.map(task => <li key={task.taskId}><a href={'#task/' + task.taskId}>Task #{task.taskId}</a> · {queueLabels[task.state] || 'Unknown'}{task.turnsUsed !== undefined && <> · {task.turnsUsed} turns used{task.turnAllowance !== undefined && <> of {task.turnAllowance}</>}</>}</li>)}</ul>
      {queue.truncated && <p>Showing {queue.items.length} of {queue.total} tasks; this snapshot is incomplete.</p>}
    </>}
  </section>
}

export function WorkerMonitor({ api, agents, agentId, onBack, onAssistant }: { api: Api; agents: string[]; agentId?: string; onBack: () => void; onAssistant?: () => void }) {
  const [choice, setSelected] = useState('')
  const [legacyAgent, setLegacyAgent] = useState('')
  const [chatRequest, setChatRequest] = useState({ agentId: '', sequence: 0 })
  const [controlRequest, setControlRequest] = useState<(WorkerControlDraft & {agentId: string; sequence: number}) | null>(null)
  const selected = agentId ?? choice
  const [host, setHost] = useState<{ api: Api; agentId: string; report: HostStatus | null } | null>(null)
  const receiveHost = useCallback((report: HostStatus | null) => setHost({ api, agentId: selected, report }), [api, selected])
  const hostReport = host?.api === api && host.agentId === selected ? host.report : null
  const [reports, setReports] = useState<RuntimeReport[]>([])
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(true)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let active = true
    setReports([]); setBusy(true); setError(false)
    api<RuntimeReport[]>('/provisioning/runtime-reports').then(rows => {
      if (active) { setReports(rows) }
    }).catch(() => { if (active) setError(true) }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [api, reload])
  useEffect(() => { const timer = setInterval(() => { if (!document.hidden) setReload(n => n + 1) }, 15000); return () => clearInterval(timer) }, [])
  const visible = reports.filter(r => r.agentId === selected).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  const validSelection = agents.includes(selected)
  return <section className="agents worker-workspace" aria-label="Worker monitoring">
    <header className="channel-header"><div><h1>{agentId ? agentId + " · Worker monitor" : "Worker monitor"}</h1><p>Board-visible worker conversations, diagnostics and saved runtime history. Updates load automatically.</p></div><div>{onAssistant&&<button className="secondary" onClick={onAssistant}>Back to assistant chats</button>}<button className="secondary" onClick={onBack}>Back to agents</button></div></header>
    <div className="agents-body">
      {!agentId && <label>Worker identity<select value={selected} onChange={e => setSelected(e.target.value)}><option value="">Choose an agent</option>{agents.map(id => <option key={id} value={id}>{id}</option>)}</select></label>}
      {validSelection && <>
        <h2>{selected}</h2>
        <details className="worker-diagnostics"><summary>Worker status and account</summary><HostStatusPanel key={'status:' + selected} onReport={receiveHost} api={api} agentId={selected} onOpenChat={() => setChatRequest(n => ({ agentId: selected, sequence: n.sequence + 1 }))}/>
        <CodexWorkerUsage key={selected} api={api} agentId={selected}/>
        </details><div className="worker-workspace-grid"><div className="worker-chat-pane"><AgentWorkerConversation api={api} agentId={selected} openChatRequest={chatRequest.agentId === selected ? chatRequest.sequence : 0} controlRequest={controlRequest?.agentId === selected ? controlRequest : null}/>
        <details open={controlRequest?.agentId === selected && controlRequest.transport !== 'conversation' ? true : undefined} onToggle={event => { if (event.currentTarget.open) setLegacyAgent(selected) }}><summary>Earlier channel chat and legacy worker controls</summary>{(legacyAgent === selected || (controlRequest?.agentId === selected && controlRequest.transport !== 'conversation')) && <AgentWorkerInteraction key={'interaction:' + selected} api={api} agentId={selected} controlRequest={controlRequest?.agentId === selected && controlRequest.transport !== 'conversation' ? controlRequest : null}/>}</details>
        </div><div className="worker-run-pane"><TaskQueuePanel key={selected} report={hostReport}/><WorkerActivityFeed api={api} agentId={selected} host={hostReport?.snapshot && hostReport.receivedAt ? { ...hostReport.snapshot, receivedAt: hostReport.receivedAt, stale: hostReport.stale } : null} onControl={draft => setControlRequest(previous => ({...draft, agentId: selected, sequence:(previous?.sequence ?? 0) + 1}))}/>
        </div></div><details className="worker-diagnostics"><summary>Saved runtime history</summary><button className="secondary" disabled={busy} onClick={() => setReload(n => n + 1)}>{busy ? 'Refreshing saved history…' : 'Refresh saved history'}</button><p>Selected identity within the latest 200 board reports; this is not a complete run history.</p>
        {busy && <p role="status">Loading saved runtime history…</p>}
        {error && <div role="alert"><p>Saved runtime history unavailable. Live status, allowance and chat are reported separately.</p><button className="secondary" onClick={() => setReload(n => n + 1)}>Retry history</button></div>}
        {!busy && !error && visible.length === 0 && <p>No saved runtime history for {selected} within the latest 200 board reports.</p>}
        {visible.map((r, i) => <article className="connection-card" key={i}><strong>{r.state}</strong><p>{r.detail}</p><small>{new Date(r.createdAt).toLocaleString()} · agent self-report</small></article>)}
      </details></>}
      <details className="worker-diagnostics"><summary>Monitoring limitations</summary><p>Host reports are observations, not independent process checks. Token activity, task leases and account login do not prove a worker is running.</p><p>Local Gemma’s existing fleet dashboard still provides local history and guarded controls. This board view does not connect to its private control URL or start or stop workers.</p></details>
    </div>
  </section>
}
