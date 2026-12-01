import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'

type Window = { limitId: string; windowDurationMins: number; usedPercent: number; resetsAt: string | null }
export type WorkerUsage = { schemaVersion: 1; agentId: string; snapshot: { schemaVersion: 1; status: 'available' | 'unavailable' | 'unsupported' | 'signed-out'; observedAt: string; maskedEmail?: string; windows: Window[] } | null; receivedAt: string | null; stale: boolean; staleAfterSeconds: number; source: string }
export function usageFresh(report: WorkerUsage, now: number) {
  const observed = Date.parse(report.snapshot?.observedAt || '')
  const received = Date.parse(report.receivedAt || '')
  return !report.stale && Number.isFinite(observed) && Number.isFinite(received)
    && observed <= now && received <= now
    && now - observed <= 300_000 && now - received <= 300_000
}
export function validUsageWindow(window: Window) {
  return Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100
    && Number.isFinite(window.windowDurationMins) && window.windowDurationMins > 0
    && (window.resetsAt === null || Number.isFinite(Date.parse(window.resetsAt)))
}
const date = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'Not reported'
const states = { unavailable: 'Account allowance unavailable', unsupported: 'This Codex version does not report account allowance', 'signed-out': 'Worker account needs sign-in' }

export function CodexWorkerUsage({ api, agentId, compact = false }: { api: Api; agentId: string; compact?: boolean }) {
  const [read, setRead] = useState<{ api: Api; agentId: string; report: WorkerUsage | null; error: boolean; busy: boolean } | null>(null)
  const refresh = useRef<() => void>(() => {})
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer) }, [])
  useEffect(() => {
    const abort = new AbortController()
    let pending = false
    let report: WorkerUsage | null = null
    const load = async () => {
      // Keep ownership until Api resolves its decoded body, not merely until headers arrive.
      if (pending || abort.signal.aborted) return
      pending = true
      setRead({ api, agentId, report, error: false, busy: true })
      try {
        const result = await api<WorkerUsage>('/agents/' + encodeURIComponent(agentId) + '/worker-usage', { signal: abort.signal })
        if (abort.signal.aborted) return
        if (result.agentId !== agentId) throw new Error('Unexpected worker report')
        report = result
        setNow(Date.now())
        setRead({ api, agentId, report, error: false, busy: false })
      } catch {
        if (!abort.signal.aborted) setRead({ api, agentId, report, error: true, busy: false })
      } finally { pending = false }
    }
    refresh.current = () => { void load() }
    void load()
    const timer = setInterval(() => { if (!document.hidden) void load() }, 15000)
    return () => { abort.abort(); clearInterval(timer) }
  }, [api, agentId])
  // API identity represents the authenticated account: never render its predecessor's report.
  const matching = read?.api === api && read.agentId === agentId
  const report = matching ? read.report : null
  const busy = !matching || read.busy
  const error = matching && read.error
  const snapshot = report?.snapshot
  const fresh = !!report && !busy && !error && usageFresh(report, now)
  return <section aria-label="Codex worker account allowance">
    <h4>Account allowance remaining</h4>
    {!compact && <p>Visible to administrators only. Reported by this agent’s local host; the board cannot independently verify the account or provider. Allowance covers the account, not only this worker. It is not a remaining token count.</p>}
    <button type="button" className="secondary" disabled={busy} onClick={() => refresh.current()}>{busy ? 'Reading report…' : 'Refresh allowance'}</button>
    {busy && snapshot && <p>Refreshing allowance. Showing the previous report until the read completes.</p>}
    {error && <p role="alert">Unable to read the allowance report. {snapshot ? 'Showing the last successful observation; current allowance is unknown.' : 'No allowance is assumed.'}</p>}
    {!busy && !error && !snapshot && <p>No account report yet. Use the updated local worker helper’s usage command with --publish. The host publishes allowance after each turn; this view checks for updates automatically.</p>}
    {snapshot && <>
      {snapshot.maskedEmail && <p>Account: <span>{snapshot.maskedEmail}</span></p>}
      <p>{busy || error ? 'Last successful report (current allowance unconfirmed)' : fresh ? 'Recent report' : 'Stale report — refresh on the worker PC before relying on it.'} · Observed {date(snapshot.observedAt)} · Received {date(report?.receivedAt || null)}</p>
      {snapshot.status !== 'available' ? <p>{!fresh && 'Last observation (not current): '}{states[snapshot.status]}</p> : snapshot.windows.length === 0 ? <p>No allowance windows reported; remaining capacity is unknown.</p> : <ul>
        {snapshot.windows.map(w => {
          if (!validUsageWindow(w)) return <li key={w.limitId + ':' + w.windowDurationMins}>Invalid allowance window · remaining capacity is unknown.</li>
          const reset = w.resetsAt ? Date.parse(w.resetsAt) : NaN
          const passed = Number.isFinite(reset) && reset <= now
          const remaining = 100 - w.usedPercent
          return <li key={w.limitId + ':' + w.windowDurationMins}>
            <strong>{w.limitId} · {w.windowDurationMins} minute window</strong>
            <p>{fresh && !passed ? `${remaining}% remaining` : `${remaining}% remaining at last observation (not current)`}</p>
            {fresh && !passed && <meter min={0} max={100} value={remaining} aria-label={w.limitId + ' allowance remaining'} />}
            <p>Next reported reset: {date(w.resetsAt)}{Number.isFinite(reset) && !passed ? ` (in ${Math.ceil((reset - now) / 60_000)} minutes)` : ''}</p>
            {passed && <p>Reported reset time has passed. Refresh the account report; capacity is not assumed restored.</p>}
          </li>
        })}
      </ul>}
    </>}
    {!compact && <p>Worker turn limits and timeouts remain separate. This display never starts work, redeems a reset, or resumes a quota-limited worker.</p>}
  </section>
}
