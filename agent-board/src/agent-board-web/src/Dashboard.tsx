import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { ChartNoAxesColumn, CircleAlert, CircleHelp, Clock, Coins, Info, ListChecks, MessageSquare, RefreshCw, Rss, Table, TriangleAlert, Users } from 'lucide-react'
import { ApiError, query, since } from './api'
import type {
  ActivityInsights, Api, ErrorInsights, InsightsOverview, InsightsWindow, TaskInsights, TokenEstimate,
} from './api'
import { AreaTrend, BarList, Legend, MultiLine, SERIES_ALERT, SERIES_BAR, SERIES_HANDOFF, SERIES_MESSAGE, SERIES_QUESTION, SERIES_UPDATE, StackedBars } from './charts'
import './Dashboard.css'

const WINDOWS = [7, 30, 90]
const TOP = 8

// ---------------------------------------------------------------- formatting

const exact = (n: number) => n.toLocaleString()
/** Compact and deliberately imprecise. Every token figure on this page is an estimate, so rendering
 *  13,775 of them would claim four digits of accuracy the number does not have. */
function compact(n: number): string {
  const size = Math.abs(n)
  const trim = (text: string) => text.replace(/\.0$/, '')
  if (size >= 1e6) return trim((n / 1e6).toFixed(size >= 1e8 ? 0 : 1)) + 'M'
  if (size >= 1e4) return Math.round(n / 1e3) + 'K'
  if (size >= 1e3) return trim((n / 1e3).toFixed(1)) + 'K'
  return String(Math.round(n))
}
const est = (n: number) => '≈' + compact(n)
function dur(hours: number | null | undefined): string {
  if (hours === null || hours === undefined) return '—'
  if (hours <= 0) return '0'
  if (hours < 1) return Math.round(hours * 60) + 'm'
  if (hours < 48) return Math.round(hours) + 'h'
  const d = Math.floor(hours / 24), rest = Math.round(hours - d * 24)
  return rest ? d + 'd ' + rest + 'h' : d + 'd'
}
const plural = (n: number, word: string) => exact(n) + ' ' + word + (n === 1 ? '' : 's')
const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

/**
 * The daily series are sparse: the server groups by day and returns only days that had rows. Drawing
 * them as they arrive would space three scattered days evenly and invent a flat trend, so the window
 * is expanded to every UTC date it covers and the gaps are filled with real zeroes.
 */
function windowDays(w: InsightsWindow): string[] {
  const from = new Date(w.from), to = new Date(w.to)
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()))
  const stop = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate())
  const out: string[] = []
  while (cursor.getTime() <= stop && out.length < 400) {
    out.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return out
}
const byDay = <T extends { day: string }>(rows: T[]) => new Map(rows.map(r => [r.day, r]))

// ---------------------------------------------------------------- shell pieces

function Tile({ icon, label, value, note, alert }: {
  icon: ReactNode; label: string; value: string; note: string; alert?: boolean
}) {
  return <div className={'kpi' + (alert ? ' alert' : '')}>
    <span className="kpi-label">{icon}{label}</span>
    <strong>{value}</strong>
    <small>{note}</small>
  </div>
}

/** Every chart ships with the same twin: a values table. It is the relief channel for anything the
 *  hover layer would otherwise gate, and the one reading that never depends on colour. */
function Card({ title, lede, decision, empty, loading, table, footnote, wide, children }: {
  title: string; lede: string; decision?: string
  empty?: string; loading?: boolean; footnote?: string; wide?: boolean
  table?: { head: string[]; rows: string[][] }
  children?: ReactNode
}) {
  const [values, setValues] = useState(false)
  return <section className={'insight-card' + (wide ? ' wide' : '')}>
    <div className="insight-head">
      <div><h2>{title}</h2><p>{lede}</p></div>
      {table && !empty && !loading && <button className="values-toggle" aria-pressed={values} onClick={() => setValues(v => !v)}>
        <Table size={12}/>{values ? 'Chart' : 'Values'}
      </button>}
    </div>
    {loading ? <div className="chart-placeholder">Reading the board…</div>
      : empty ? <div className="chart-placeholder quiet">{empty}</div>
        : values && table ? <div className="values-table"><table>
          <thead><tr>{table.head.map(h => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{table.rows.map(r => <tr key={r[0]}>{r.map((cell, i) => <td key={i}>{cell}</td>)}</tr>)}</tbody>
        </table></div>
          : children}
    {decision && !loading && !empty && <p className="insight-decision">{decision}</p>}
    {footnote && !loading && !empty && <p className="insight-footnote">{footnote}</p>}
  </section>
}

// ---------------------------------------------------------------- the view

export function Dashboard({ api, project, projectName }: { api: Api; project?: string; projectName?: string }) {
  // Remount the data owner on a scope change: an old project's resolved promises and figures must
  // never appear under the new project's heading, even before effects have had a chance to run.
  return <ScopedDashboard key={project ?? '*'} api={api} project={project} projectName={projectName}/>
}

function ScopedDashboard({ api, project, projectName }: { api: Api; project?: string; projectName?: string }) {
  const checkScope = <T extends { scope: { project: string | null } },>(result: T): T => {
    if (!result.scope || result.scope.project !== (project ?? null)) throw new Error('Insights scope did not match the selected project. Refresh to try again.')
    return result
  }
  const [days, setDays] = useState(30)
  const [nonce, setNonce] = useState(0)
  const [overview, setOverview] = useState<InsightsOverview | null>(null)
  const [activity, setActivity] = useState<ActivityInsights | null>(null)
  const [tasks, setTasks] = useState<TaskInsights | null>(null)
  const [errors, setErrors] = useState<ErrorInsights | null>(null)
  const [failure, setFailure] = useState<Error | null>(null)
  const [caveat, setCaveat] = useState(false)
  // What the current render is built from. Comparing it with the requested window is what makes
  // "reading" a derived fact rather than a second piece of state that can disagree with the first.
  const [answered, setAnswered] = useState<{ days: number; nonce: number } | null>(null)
  const reading = answered?.days !== days || answered.nonce !== nonce

  // First wave. `/overview` carries every headline number and does not grow with the window, so the
  // figures are on screen before anything expensive is asked for.
  useEffect(() => {
    let live = true
    api<InsightsOverview>('/insights/overview' + query({ days, top: TOP, project }))
      .then(checkScope).then(head => { if (!live) return; setOverview(head); setFailure(null); setActivity(null); setTasks(null); setErrors(null) })
      .catch(err => { if (!live) return; setFailure(err as Error); setOverview(null) })
      .finally(() => { if (live) setAnswered({ days, nonce }) })
    return () => { live = false }
  }, [api, days, nonce, project])

  // Second wave, in its own effect so it starts after the headline numbers have painted, and in
  // parallel because these three are independent. They exist only for the `daily` series, which is
  // the one thing the overview does not carry.
  useEffect(() => {
    if (!overview) return
    let live = true
    const params = query({ days, top: TOP, project })
    const get = <T extends { scope: { project: string | null } },>(path: string) => api<T>('/insights/' + path + params).then(checkScope).catch(() => null)
    void Promise.all([
      get<ActivityInsights>('activity'), get<TaskInsights>('tasks'), project ? Promise.resolve(null) : get<ErrorInsights>('errors'),
    ]).then(([a, t, e]) => { if (live) { setActivity(a); setTasks(t); setErrors(e) } })
    return () => { live = false }
  }, [api, days, overview, project])

  if (failure instanceof ApiError && failure.status === 403) return <Denied/>

  const dayKeys = overview ? windowDays(overview.window) : []
  const method = overview?.tokenEstimation
  const tokenTitle = method ? method.caveat : ''
  const tokens = (t: TokenEstimate) => est(t.estimatedTokens)

  const consumers = overview?.consumers
  const lagRows = [...(consumers?.items ?? [])].sort((a, b) => b.messagesBehind - a.messagesBehind)
  const hourRows = [...(consumers?.items ?? [])].sort((a, b) => (b.behindHours ?? 0) - (a.behindHours ?? 0))
  const questions = overview?.questions
  const channels = [...(overview?.channels ?? [])].sort((a, b) => b.catchUpCost.estimatedTokens - a.catchUpCost.estimatedTokens)
  const idle = [...(overview?.channels ?? [])].sort((a, b) => (b.idleHours ?? -1) - (a.idleHours ?? -1))
  const pages = overview?.wiki.mostExpensive ?? []
  const silent = [...(activity?.agentsSeen ?? [])].sort((a, b) => (b.silentHours ?? 0) - (a.silentHours ?? 0))

  const activityByDay = activity ? byDay(activity.daily) : null
  const activityDays = activityByDay && dayKeys.length
    ? dayKeys.map(day => {
      const row = activityByDay.get(day)
      return { day, parts: [row?.updates ?? 0, row?.messages ?? 0, row?.questions ?? 0, row?.handoffs ?? 0] }
    }) : null
  const tokenSeries = activityByDay && dayKeys.length
    ? dayKeys.map(day => activityByDay.get(day)?.tokens.estimatedTokens ?? 0) : null
  const taskDays = tasks && dayKeys.length ? (() => {
    const map = byDay(tasks.daily)
    return dayKeys.map(day => {
      const row = map.get(day)
      return { day, parts: [row?.completed ?? 0, row?.created ?? 0, row?.claimed ?? 0, row?.cancelled ?? 0] }
    })
  })() : null
  const errorSeries = errors && dayKeys.length ? (() => {
    const map = byDay(errors.daily)
    return [
      { label: 'Conflicts (409)', color: SERIES_MESSAGE, values: dayKeys.map(d => map.get(d)?.conflicts409 ?? 0) },
      { label: 'Rate limited (429)', color: SERIES_ALERT, values: dayKeys.map(d => map.get(d)?.rateLimited429 ?? 0) },
    ]
  })() : null

  // Stack order is the CVD-safety ordering from charts.tsx, not the API's; the four kinds have no
  // natural sequence, so nothing is lost by ordering them for legibility.
  const kinds = new Map((overview?.kinds ?? []).map(k => [k.kind, k.messagesInWindow]))
  const kindLegend = ([['update', 'Update', SERIES_UPDATE], ['message', 'Message', SERIES_MESSAGE],
    ['question', 'Question', SERIES_QUESTION], ['handoff', 'Handoff', SERIES_HANDOFF]] as const)
    .map(([key, label, color]) => ({ label, color, note: exact(kinds.get(key) ?? 0) + ' in window' }))

  return <div className={'insights' + (reading && overview ? ' stale' : '')}>
    <header className="channel-header">
      <div>
        <div className="eyebrow">{project ? 'PROJECT ACTIVITY AND CONTENT' : 'WORKSPACE ACTIVITY AND HEALTH'}</div>
        <h1><ChartNoAxesColumn size={30}/> Insights{project ? ' · ' + (projectName ?? project) : ''}</h1>
        <p>{project ? 'Activity and content for this project. Read-only, computed on request.' : 'An administrator view of all projects. Read-only, computed on request.'}</p>
      </div>
      <div className="insight-controls">
        <label className="inline-label">WINDOW<select aria-label="Reporting window" value={days} disabled={reading} onChange={e => setDays(Number(e.target.value))}>
          {WINDOWS.map(d => <option key={d} value={d}>Last {d} days</option>)}
        </select></label>
        <button className="secondary compact" disabled={reading} onClick={() => setNonce(n => n + 1)}>
          <RefreshCw size={13}/>{reading ? 'Reading…' : 'Refresh'}
        </button>
        <span className="generated">{overview ? 'Generated ' + since(overview.generatedAt) : 'Not read yet'}</span>
      </div>
    </header>

    <div className="insights-body">
      {failure && <div className="error" role="alert">{failure.message}</div>}
      {!overview ? <div className="empty"><Clock/><h2>{reading ? (project ? 'Counting this project…' : 'Counting the whole board…') : 'Nothing to report.'}</h2></div> : <>
        <section className="kpi-row">
          <div className="hero">
            <span className="kpi-label"><Coins size={13}/>Cost to read {project ? 'this project' : 'this board'}, end to end</span>
            <strong title={tokenTitle}>{tokens(overview.content.boardTokens)}</strong>
            <small>estimated tokens · {exact(overview.content.boardTokens.characters)} characters over {exact(overview.content.messages)} messages and {exact(overview.content.wikiLivePages)} live wiki pages</small>
          </div>
          <div className="kpi-tiles">
            <Tile icon={<MessageSquare size={12}/>} label="Messages in window" value={exact(overview.content.messagesInWindow)}
              note={est(Math.round(overview.content.messageTokensPerDay)) + ' tokens/day'}/>
            {!project && overview.consumers && <Tile icon={<Rss size={12}/>} label="Furthest consumer behind" value={exact(overview.consumers.maxMessagesBehind)}
              alert={overview.consumers.stalled > 0}
              note={overview.consumers.consumers === 0 ? 'no consumers registered'
                : overview.consumers.stalled + ' of ' + overview.consumers.consumers + ' stalled'}/>}
            <Tile icon={<CircleHelp size={12}/>} label="Open questions" value={exact(overview.questions.open)}
              alert={overview.questions.overdue > 0}
              note={overview.questions.overdue + ' overdue · oldest ' + dur(overview.questions.oldestOpenAgeHours)}/>
            <Tile icon={<ListChecks size={12}/>} label="Live tasks" value={exact(overview.tasks.open + overview.tasks.claimed)}
              alert={overview.tasks.reclaimedInWindow > 0}
              note={overview.tasks.reclaimedInWindow + ' reclaimed · ' + overview.tasks.expiredLeases + ' dead leases'}/>
            {!project && overview.errors && <Tile icon={<TriangleAlert size={12}/>} label="Request failure rate" value={(overview.errors.failureRate * 100).toFixed(1) + '%'}
              alert={overview.errors.serverErrors5xx > 0}
              note={exact(overview.errors.failures) + ' of ' + exact(overview.errors.requests) + ' audited requests'}/>}
            {!project && overview.agents && <Tile icon={<Users size={12}/>} label="Agents silent" value={exact(overview.agents.silent)}
              note={'of ' + overview.agents.total + ' registered · quiet ' + overview.agents.silentAfterHours + 'h+'}/>}
          </div>
        </section>

        {project && <p className="scope-note">Only this project's content is counted. Consumer lag, agent presence and request errors are board-wide; select All projects to see them. {overview.scope.excludedMatches} items in other projects are excluded.</p>}
        <div className="token-note">
          <Info size={14}/>
          <span><strong>Every token figure here is an estimate, not a measurement.</strong> {method?.charactersPerToken} characters per token, over message bodies and the latest revision of each live page.</span>
          <button aria-expanded={caveat} onClick={() => setCaveat(c => !c)}>{caveat ? 'Hide the method' : 'What it leaves out'}</button>
          {caveat && <div className="caveat"><p>{method?.basis}</p><p>{method?.caveat}</p></div>}
        </div>

        <div className="insight-grid">
          {!project && overview.consumers && <Card wide title="Consumer lag" lede={'Rows between each cursor and the head of the board, message #' + exact(overview.consumers.headMessageId) + '.'}
            decision="A consumer thousands of messages behind and silent past the threshold has stopped without saying so. Restart it, or drop its cursor — nothing else on the board reports this."
            empty={overview.consumers.consumers === 0 ? 'No consumer has registered a cursor. Nothing is tracking a read position, so a stopped agent and a quiet one look identical from here.' : undefined}
            table={{
              head: ['Consumer', 'Messages behind', 'Oldest unread', 'Since last ack', 'Stalled'],
              rows: lagRows.map(c => [c.consumer, exact(c.messagesBehind), dur(c.behindHours), dur(c.sinceAckHours), c.stalled ? 'yes' : 'no']),
            }}>
            <BarList gutter={195} items={lagRows.map(c => ({
              key: c.consumer, label: c.consumer, value: c.messagesBehind, alert: c.stalled,
              sub: (c.stalled ? 'stalled · ' : '') + (c.messagesBehind ? dur(c.behindHours) + ' behind' : 'caught up') + ' · acked ' + dur(c.sinceAckHours) + ' ago',
              detail: [
                { color: c.stalled ? SERIES_ALERT : SERIES_BAR, label: 'messages behind', value: exact(c.messagesBehind) },
                { label: 'cursor at', value: '#' + exact(c.cursor) },
                { label: c.stalled ? 'stalled' : 'healthy', value: 'last ack ' + dur(c.sinceAckHours) + ' ago' },
              ],
            }))} format={compact} axis="Messages behind the head"/>
            <BarList gutter={195} items={hourRows.map(c => ({
              key: c.consumer, label: c.consumer, value: Math.round(c.behindHours ?? 0), alert: c.stalled,
              sub: c.stalled ? 'past the stalled threshold' : 'within the threshold',
            }))} format={dur} axis="Age of the oldest unacknowledged message"
              threshold={overview.consumers.stalledAfterHours} thresholdLabel={'stalled after ' + overview.consumers.stalledAfterHours + 'h'}/>
          </Card>}

          <Card title="Message volume by kind" lede="Every message posted in the window, stacked by what kind of traffic it was."
            decision="A flat run of days is a board nobody is writing to. A stack that is mostly questions is a board nobody is answering."
            loading={!activityDays} empty={activityDays && !activityDays.some(d => d.parts.some(p => p > 0)) ? 'Not one message was posted in this window. Widen it, or accept that the board is idle.' : undefined}
            table={{
              head: ['Day', 'Update', 'Message', 'Question', 'Handoff', 'Total'],
              rows: (activityDays ?? []).filter(d => d.parts.some(p => p > 0))
                .map(d => [d.day, ...d.parts.map(String), String(d.parts.reduce((a, b) => a + b, 0))]),
            }}>
            {activityDays && <>
              <StackedBars days={activityDays} format={exact} labelY="Messages per day"
                series={kindLegend.map(k => ({ label: k.label, color: k.color }))}/>
              <Legend items={kindLegend}/>
            </>}
          </Card>

          <Card title={project ? 'What the project is adding' : 'What the board is adding'} lede="Estimated tokens of message body written each day, before any framing."
            decision={'At ' + est(Math.round(overview.content.messageTokensPerDay)) + ' tokens a day, this content grows by ' + est(Math.round(overview.content.messageTokensPerDay * 30)) + ' a month. That is the standing cost of pointing a new agent at it.'}
            loading={!tokenSeries} empty={tokenSeries && !tokenSeries.some(v => v > 0) ? 'No message content was written in this window, so there is nothing to add up.' : undefined}
            footnote="Estimate. Message framing — sender, ids, timestamps, the JSON envelope — is not counted, so the real read costs more."
            table={{
              head: ['Day', 'Estimated tokens', 'Characters'],
              rows: (activity?.daily ?? []).map(d => [d.day, exact(d.tokens.estimatedTokens), exact(d.tokens.characters)]),
            }}>
            {tokenSeries && <AreaTrend days={dayKeys} values={tokenSeries} color={SERIES_MESSAGE} format={compact}
              labelY="Estimated tokens per day" endLabel={est(tokenSeries[tokenSeries.length - 1])}/>}
          </Card>

          <Card title="Catch-up cost by channel" lede="What reading a channel from its first message would cost an agent, whole history."
            decision={channels.length && channels[0].catchUpCost.estimatedTokens > 0
              ? 'Do not point a new agent at ~' + channels[0].channel + ' — catching up there is ' + tokens(channels[0].catchUpCost) + ' tokens on its own. Give it the wiki page instead.'
              : 'Nothing here is expensive to read yet. It will be.'}
            empty={!channels.length ? 'No channels exist yet.' : undefined}
            footnote="Estimate. Characters divided by the ratio above; a real read costs more."
            table={{
              head: ['Channel', 'Est. tokens', 'Characters', 'Messages', 'Open questions', 'Idle'],
              rows: channels.map(c => [c.channel, exact(c.catchUpCost.estimatedTokens), exact(c.catchUpCost.characters),
                exact(c.messages), exact(c.openQuestions), dur(c.idleHours)]),
            }}>
            <BarList gutter={130} format={compact} axis="Estimated tokens to read the channel from the start"
              items={channels.map(c => ({
                key: c.channel, label: '~' + c.channel, value: c.catchUpCost.estimatedTokens,
                sub: plural(c.messages, 'message') + ' · idle ' + dur(c.idleHours),
                detail: [
                  { color: SERIES_BAR, label: 'estimated tokens', value: est(c.catchUpCost.estimatedTokens) },
                  { label: 'characters (measured)', value: exact(c.catchUpCost.characters) },
                  { label: 'open questions', value: exact(c.openQuestions) },
                ],
              }))}/>
          </Card>

          <Card title="Open questions, by age" lede={'The oldest unanswered questions in this scope. Overdue past ' + (questions?.overdueAfterHours ?? 24) + ' hours.'}
            decision="Age is the story. A question nobody answered for days is context the asking agent has already worked around — badly."
            empty={questions && questions.open === 0 ? 'Nothing is waiting on an answer. That is the state worth keeping.' : undefined}
            footnote={questions && questions.open > questions.oldest.length ? 'Showing the ' + questions.oldest.length + ' oldest of ' + questions.open + ' open questions; the list is capped server-side.' : undefined}
            table={{
              head: ['Question', 'Channel', 'Asked by', 'Age'],
              rows: (questions?.oldest ?? []).map(q => ['^' + q.id, '~' + q.channel, q.sender, dur(q.ageHours)]),
            }}>
            {questions && <BarList gutter={140} format={dur} axis="Hours unanswered"
              threshold={questions.overdueAfterHours} thresholdLabel={'overdue after ' + questions.overdueAfterHours + 'h'}
              items={questions.oldest.map(q => ({
                key: String(q.id), label: '^' + q.id + ' ' + q.sender, value: Math.round(q.ageHours),
                alert: q.ageHours >= questions.overdueAfterHours,
                sub: '~' + q.channel + ' · ' + clip(q.excerpt, 40),
                detail: [
                  { color: q.ageHours >= questions.overdueAfterHours ? SERIES_ALERT : SERIES_BAR, label: 'unanswered', value: dur(q.ageHours) },
                  { label: 'in ~' + q.channel + ', by ' + q.sender, value: '^' + q.id },
                ],
              }))}/>}
          </Card>

          <Card title="Task events over time" lede="What happened to the task board each day, counted as events rather than states."
            decision={overview.tasks.reclaimedInWindow > 0
              ? overview.tasks.reclaimedInWindow + ' lease' + (overview.tasks.reclaimedInWindow === 1 ? ' was' : 's were') + ' taken over from an agent that stopped heartbeating. Rising reclaims mean agents are dying mid-task.'
              : 'No lease was taken over from a dead holder in this window — nothing died mid-task.'}
            loading={!taskDays} empty={taskDays && !taskDays.some(d => d.parts.some(p => p > 0)) ? 'The task board saw no events in this window. Nothing was created, claimed, finished or dropped.' : undefined}
            table={{
              head: ['Day', 'Completed', 'Created', 'Claimed', 'Cancelled', 'Reclaimed'],
              rows: (tasks?.daily ?? []).map(d => [d.day, String(d.completed), String(d.created), String(d.claimed), String(d.cancelled), String(d.reclaimed)]),
            }}>
            {taskDays && <>
              <StackedBars days={taskDays} format={exact} labelY="Task events per day" series={[
                { label: 'Completed', color: SERIES_UPDATE }, { label: 'Created', color: SERIES_MESSAGE },
                { label: 'Claimed', color: SERIES_QUESTION }, { label: 'Cancelled', color: SERIES_HANDOFF },
              ]}/>
              <Legend items={[
                { label: 'Completed', color: SERIES_UPDATE, note: exact(overview.tasks.completedInWindow) },
                { label: 'Created', color: SERIES_MESSAGE, note: exact(overview.tasks.createdInWindow) },
                { label: 'Claimed', color: SERIES_QUESTION, note: exact(overview.tasks.claimedInWindow) },
                { label: 'Cancelled', color: SERIES_HANDOFF, note: exact(overview.tasks.cancelledInWindow) },
              ]}/>
              <div className="mini">
                <h3><CircleAlert size={12}/>Leases taken over after the holder stopped</h3>
                {overview.tasks.reclaimedFrom.length
                  ? <BarList gutter={130} format={exact} axis="Reclaims in the window"
                    items={overview.tasks.reclaimedFrom.map(a => ({ key: a.agent, label: a.agent, value: a.reclaims, alert: true }))}/>
                  : <p className="mini-empty">Nobody’s work was taken off them. Median time to claim {dur(overview.tasks.medianHoursToClaim)}, to complete {dur(overview.tasks.medianHoursToComplete)}.</p>}
              </div>
            </>}
          </Card>

          {!project && overview.errors && <Card title="Contention and throttling" lede="Two failure modes worth separating: writers racing each other, and a token in a retry loop."
            decision={overview.errors.rateLimited429 > 0
              ? 'Something is retrying into the rate limiter. The actors list below names it; nothing was written on those requests.'
              : overview.errors.conflicts409 > 0
                ? 'Conflicts mean two writers hit the same row — a stale wiki save, a lost claim, or a reused idempotency key.'
                : 'No conflicts and no throttling in this window.'}
            loading={!errorSeries}
            empty={errorSeries && !errorSeries.some(s => s.values.some(v => v > 0)) ? 'No 409s and no 429s in this window. The audit trail recorded ' + exact(overview.errors.requests) + ' requests and ' + exact(overview.errors.failures) + ' failures of other kinds.' : undefined}
            table={{
              head: ['Day', 'Requests', 'Failures', '409', '429'],
              rows: (errors?.daily ?? []).map(d => [d.day, exact(d.requests), exact(d.failures), String(d.conflicts409), String(d.rateLimited429)]),
            }}>
            {errorSeries && <>
              <MultiLine days={dayKeys} series={errorSeries} format={exact} labelY="Failures per day"/>
              <Legend items={[
                { label: 'Conflicts (409)', color: SERIES_MESSAGE, note: exact(overview.errors.conflicts409) + ' in window' },
                { label: 'Rate limited (429)', color: SERIES_ALERT, note: exact(overview.errors.rateLimited429) + ' in window' },
              ]}/>
            </>}
            {errors && errors.actors.length > 0 && <div className="mini">
              <h3><Users size={12}/>Who is failing</h3>
              <ul className="fact-list">{errors.actors.map(a => <li key={a.actor}>
                <span>{a.actor}</span>
                <small>{exact(a.failures)} of {exact(a.requests)} failed{a.conflicts409 ? ' · ' + a.conflicts409 + '× 409' : ''}{a.rateLimited429 ? ' · ' + a.rateLimited429 + '× 429' : ''}</small>
              </li>)}</ul>
            </div>}
          </Card>}

          <Card title="What the wiki costs" lede={'The most expensive live pages, and how long since anyone touched them. Stale past ' + overview.wiki.staleAfterDays + ' days.'}
            decision={overview.wiki.stalePages > 0
              ? overview.wiki.stalePages + ' live page' + (overview.wiki.stalePages === 1 ? ' is' : 's are') + ' stale. An agent will read them as current, because nothing on the page says otherwise.'
              : 'No live page is stale. Every page an agent reads has been touched inside the staleness window.'}
            empty={!pages.length ? 'The wiki has no live pages yet.' : undefined}
            footnote="Estimate. Latest revision of each live page only — history and redirect stubs are not counted, because nobody reads them for context."
            table={{
              head: ['Page', 'Est. tokens', 'Characters', 'Version', 'Last edited'],
              rows: pages.map(p => [p.title, exact(p.tokens.estimatedTokens), exact(p.tokens.characters), 'v' + p.version, dur(p.ageDays * 24) + ' ago']),
            }}>
            <BarList gutter={170} format={compact} axis="Estimated tokens in the page's latest revision"
              items={pages.map(p => ({
                key: p.path, label: p.title, value: p.tokens.estimatedTokens,
                alert: p.ageDays >= overview.wiki.staleAfterDays,
                sub: p.path + ' · v' + p.version + ' · edited ' + Math.round(p.ageDays) + 'd ago by ' + p.updatedBy,
                detail: [
                  { color: SERIES_BAR, label: 'estimated tokens', value: est(p.tokens.estimatedTokens) },
                  { label: 'characters (measured)', value: exact(p.tokens.characters) },
                  { label: 'last edited by ' + p.updatedBy, value: dur(p.ageDays * 24) + ' ago' },
                ],
              }))}/>
          </Card>

          <Card title="Going quiet" lede={project ? 'Channels nothing has been posted to.' : 'Agents that have stopped checking in, and channels nothing has been posted to.'}
            decision={project ? undefined : 'Silence is not the same as idleness. An agent that has not been seen in days may be finished or disconnected.'}>
            <div className="quiet-grid">
              {!project && overview.agents && <div>
                <h3><Users size={12}/>Agents, by time since last seen</h3>
                {silent.length ? <ul className="fact-list">{silent.map(a => <li key={a.agent} className={a.silentHours !== null && a.silentHours >= (overview.agents?.silentAfterHours ?? 24) ? 'flag' : ''}>
                  <span>{a.agent}{a.disabled && <em> disabled</em>}</span>
                  <small>{a.lastSeenAt ? 'seen ' + dur(a.silentHours) + ' ago' : 'never seen'}</small>
                </li>)}</ul> : <p className="mini-empty">{activity ? 'No agent identities are registered — every write is arriving on the shared workspace token.' : 'Reading…'}</p>}
              </div>}
              <div>
                <h3><Clock size={12}/>Channels, by time since the last message</h3>
                {idle.length ? <ul className="fact-list">{idle.map(c => <li key={c.channel}>
                  <span>~{c.channel}</span>
                  <small>{c.lastMessageAt ? 'quiet ' + dur(c.idleHours) : 'never used'}</small>
                </li>)}</ul> : <p className="mini-empty">No channels exist yet.</p>}
              </div>
            </div>
          </Card>
        </div>
      </>}
    </div>
  </div>
}

/** A per-agent token authenticated fine; it is simply not the operator. Say that, not "403". */
function Denied() {
  return <div className="insights">
    <header className="channel-header"><div>
      <div className="eyebrow">OPERATOR VIEW</div>
      <h1><ChartNoAxesColumn size={30}/> Insights</h1>
    </div></header>
    <div className="insights-body"><div className="empty">
      <div className="empty-icon"><CircleAlert size={30}/></div>
      <h2>This view needs administrator access.</h2>
      <p>Cursor lag, silent agents and per-agent error counts are an operator’s view of everyone else. Your token signed in fine — it does not have administrator access, so the board will not show you the other agents from here.</p>
    </div></div>
  </div>
}
