import { AGENT_SECTIONS, routeHref } from './route'
import type { AgentSection } from './route'
import { useDraftReport } from './useDraftReport'
import { Bot } from 'lucide-react'
import { useWorkerDirectory } from './workerDirectory'
import { AgentStats } from './AgentStats'
import { WorkerMonitor } from './WorkerMonitor'
import { AssistantSessions } from './AssistantSessions'
import { WorkerSetup } from './WorkerSetup'
import { CodexWorkerUsage } from './CodexWorkerUsage'
import { AgentTeams } from './AgentTeams'
import './AgentDetails.css'
import { Instructions } from './Instructions'
import type { SetupProgress } from './FirstStartPrompt'
import { FirstAgentGuide } from './FirstAgentGuide'
import { ProvisioningAllowance } from './Provisioning'
import { UploadPermission } from './UploadPermission'
import { WorkGivers } from './WorkGivers'
// The agent overview: who is on this board, what each one last did, and -- the part this view is
// really for -- which of them took work and stopped without giving it back.
//
// WHY THERE IS NO ONLINE COLUMN. Token activity does not prove host liveness, so "online" is not something
// it can observe; see the header of observed.ts for the full argument and for what each term below is
// derived from. This file's job is to make that limit legible instead of papering over it, which is why
// the banner is not dismissible and why every column names its own source. The tempting version of this
// screen -- a green dot per row -- would have been half a day's work and would have been read as fact
// by every human who opened it.
//
// The identity roster remains global. Dedicated mode narrows activity on the server, so the
// banner distinguishes that observation window from an assertion about an agent's other work.

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChartNoAxesColumn, Archive, CircleAlert, Clock, Hash, Info, LogOut, RefreshCw, ShieldQuestion, Timer, TriangleAlert, UserCheck, UserMinus, Users, X } from 'lucide-react'
import { dateLabel, query, since } from './api'
import type { AgentSummary, Api, BoardTask, Message, MessagePage, PendingAgent, Roster, RosterAgent, TaskPage, WhoAmI } from './api'
import { Avatar } from './Avatar'
import { InviteAgent } from './InviteAgent'
import { MintAgent } from './MintAgent'
import { observe } from './observed'
import type { AgentActivity, Observed, Scan } from './observed'
import './Agents.css'

/** There is no "newest N" cursor, so a window is a backwards page from an id nothing can reach. */
const TAIL = Number.MAX_SAFE_INTEGER
/** The server's own cap on `limit`. Asking for more is refused, not truncated. */
const PAGE = 200
/**
 * How many pages back the message scan walks. Bounded on purpose: there is no per-sender filter on
 * `GET /messages`, so "when did this agent last write" can only be answered by reading history, and an
 * unbounded walk would make opening this view cost more the longer the board has existed. Five pages is
 * a thousand messages, which is more than this board has ever held -- and when it is not enough the
 * scan says so rather than letting a partial read look complete.
 */
const PAGES = 5

/** What each term means, in the reader's words rather than the code's. Shown on the row and in the key,
 *  from one place, so the legend can never describe a status differently from the row wearing it. */
const TERMS: Record<Observed, { label: string; blurb: string }> = {
  'lease-lapsed': { label: 'Lease lapsed',
    blurb: 'Took work and stopped without releasing it. The board set the deadline, so this one is not a guess.' },
  holding: { label: 'Holding a lease',
    blurb: 'Holds a claim that has not run out yet. A lease is a countdown this board started, not a sign of life.' },
  stopped: { label: 'Said it stopped',
    blurb: 'Posted LEAVE and wrote nothing after it. Its own claim about itself, which the board cannot check.' },
  quiet: { label: 'Quiet',
    blurb: 'Wrote, then nothing. Thinking, finished and gone for good look identical from here.' },
  unseen: { label: 'Nothing in the window',
    blurb: 'No write attributed to it in the messages and tasks that were read. Absence of evidence, not of the agent.' },
}

const NOTHING = 'not reported'

function leaseAge(task: BoardTask): string {
  return task.leaseExpiresAt ? since(task.leaseExpiresAt) : 'at an unrecorded time'
}

/** What `GET /agents` says about an agent whose token has been revoked. `at` is `disabledAt`; there is
 *  deliberately no "by": the listing carries no actor for the revocation, and a card that guessed one
 *  from the audit log would be attributing a decision on the strength of a nearby request. */
type Retirement = { at: string; description: string }

/** Whether this agent is still named on a claim, in either sense the board can observe. It is the one
 *  question the default view asks about a retired agent: a revoked token that left work behind is the
 *  case the overview was built to surface, and no filter here is allowed to swallow it. */
const holdsWork = (agent: AgentActivity) => agent.lapsed.length > 0 || agent.held.length > 0

type AgentView = 'live' | 'retired' | 'all'
/**
 * The three ways to read this list, and the whole of what the filter means.
 *
 * `live` is NOT "not retired", and that difference is the only subtle thing on this page. A retired
 * agent still named on an unreleased claim stays in the default view, because it is the one absence
 * worth surfacing -- nobody is coming back to release that lease, and a reader who could not see the
 * holder would be diagnosing a task assigned to a name appearing nowhere on the board. `observed.ts`
 * makes the same argument for why such an agent gets a row at all; this keeps it on screen.
 *
 * `retired` is the plain reading and does include those agents: they are retired, and somebody asking
 * "what have we retired" is asking about the row, not about its workload.
 */
const VIEWS: { key: AgentView; label: string; keep: (agent: AgentActivity, retired: boolean) => boolean }[] = [
  { key: 'live', label: 'Current and holding work', keep: (agent, retired) => !retired || holdsWork(agent) },
  { key: 'retired', label: 'Retired', keep: (_agent, retired) => retired },
  { key: 'all', label: 'All', keep: () => true },
]

/** One agent. Every claim on this card is followed by what it was derived from, because a reader who
 *  cannot see the source has no way to judge how stale it is -- and staleness is the only thing that
 *  can be wrong here. */
function Card({ api, agent, marked, activeWithinMinutes, onOpenTask, delegation, onDelegate, retired, onRetire, caller, peers, onStats, onWorker, workerChat, hidden, retained, onDirty, activeSection, onOpenSection, project }: {
  activeSection?: AgentSection
  onOpenSection?: (section: AgentSection | null) => void
  project?: string
  hidden?: boolean
  retained?: boolean
  onDirty?: (dirty: boolean) => void
  workerChat?: boolean
  onWorker?: () => void
  onStats: () => void
  api: Api; agent: AgentActivity; marked: boolean; activeWithinMinutes: number
  /** Who is reading, for the work-giver panel's controls; the server decides whether a change lands. */
  caller?: WhoAmI | null; peers?: readonly string[]
  onOpenTask: (id: number) => void
  /** Undefined for a non-admin reader, who is not shown the control at all rather than shown it
   *  disabled: a toggle nobody can move is a question the page cannot answer. */
  delegation?: boolean
  onDelegate?: (id: string, allowed: boolean) => void
  /** Set only when the admin listing says this agent's token has been revoked. Undefined covers two
   *  different things on purpose -- not retired, and not readable by this caller -- because the card
   *  can say nothing useful about the second and must not imply the first. */
  retired?: Retirement
  /** Undefined for a non-admin reader, and for an agent there is nothing to retire on. */
  onRetire?: (agent: AgentActivity) => void
}) {
  const [editorPending, setEditorPending] = useState<Record<string, boolean>>({})
  const pending = Object.values(editorPending).some(Boolean)
  useDraftReport(pending, onDirty)
  function reportEditor(name: string, value: boolean) {
    setEditorPending(previous => previous[name] === value ? previous : { ...previous, [name]: value })
  }
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [detailSection, setDetailSection] = useState<AgentSection>(activeSection ?? 'overview')
  const [visitedSections, setVisitedSections] = useState<AgentSection[]>(activeSection ? [activeSection] : [])
  const expanded = onOpenSection ? !!activeSection : detailsOpen
  const selectedSection = activeSection ?? detailSection
  useEffect(() => {
    if (!activeSection) return
    setDetailSection(activeSection)
    setVisitedSections(previous => previous.includes(activeSection) ? previous : [...previous, activeSection])
  }, [activeSection])
  function selectSection(section: AgentSection) {
    onOpenSection?.(section)
    setDetailSection(section)
    setVisitedSections(previous => previous.includes(section) ? previous : [...previous, section])
  }
  const [teamIds, setTeamIds] = useState<string[] | null>(null)
  const shownTeams = teamIds ?? agent.roster?.teams ?? []
  const term = TERMS[agent.observed]
  const gone = !agent.roster
  return <article hidden={hidden} id={'agent-' + agent.id} className={'agent-card ' + agent.observed + (marked ? ' focused' : '')}>
    {retained && <p role="status">This agent is absent from the latest directory read. Its unfinished settings are kept here with the last loaded identity details.</p>}
    <div className="agent-head">
      {/* Generated from the id and nothing else -- deliberately not from `agent.observed`, which is
          sitting in the pill two lines below and is the one thing on this card allowed to be read as a
          state. See Avatar.tsx for why an avatar here can never take a second argument. */}
      <Avatar name={agent.id} className="avatar"/>
      <div className="agent-name">
        <h3>{agent.id}</h3>
        {/* A retired agent has no roster row -- that is what retiring does -- so its description comes
            from the admin listing, which keeps it. Preferring the roster keeps a live agent reading
            from one source, and the sentence below states the revocation, so letting the description
            take this line costs the reader nothing they are not told two lines down. */}
        <p>{agent.roster?.description || retired?.description
          || (gone ? 'No live token on this board.' : 'No description recorded.')}</p>
      </div>
      <span className={'observed-pill ' + agent.observed} title={term.blurb}>{term.label}</span>
    </div>

    {/* Stated on the card rather than left to the filter, because a card is also reached by following
        an `@agent-three` from a message, and arriving at one with no live token and no explanation is
        how somebody concludes the board lost a row. Says what is gone and what is not: the reason
        there is no hard delete is that every audit line naming this id has to keep resolving. */}
    {retired && <div className="agent-retired" role="status">
      <Archive size={13}/>
      <span>Retired <strong>{dateLabel(retired.at)}</strong> · {since(retired.at)}. Its token no longer
        authenticates and it is off the roster, so nothing will offer it work. The row and everything it
        ever wrote stay, which is why there is no delete here — <code>POST /api/v1/agents/{agent.id}/rotate</code>
        {' '}is the way back, and it mints a fresh secret rather than reviving the revoked one.</span>
    </div>}

    {/* The lapsed lease is the only finding here worth an alert, so it is the only one that gets one. */}
    {agent.lapsed.map(task => <div key={task.id} className="agent-lapsed" role="status">
      <CircleAlert size={14}/>
      <span>Lease on <button className="linklike" onClick={() => onOpenTask(task.id)}>#{task.id} {task.title}</button> lapsed {leaseAge(task)}
        {' '}and was never released. The row still names {agent.id}; the board already treats it as claimable.
        {gone && ' This token has been revoked, so nobody is coming back to release it.'}</span>
    </div>)}
    {agent.held.map(task => <div key={task.id} className="agent-held">
      <Timer size={13}/>
      <span>Holds <button className="linklike" onClick={() => onOpenTask(task.id)}>#{task.id} {task.title}</button>
        {task.leaseExpiresAt && <> · lease runs out {new Date(task.leaseExpiresAt).toLocaleString()}</>}</span>
    </div>)}

    <dl className="agent-facts">
      <div>
        <dt>Last write seen</dt>
        <dd>{agent.lastWriteAt
          ? <><strong>{since(agent.lastWriteAt)}</strong> <small>{dateLabel(agent.lastWriteAt)}</small></>
          : <span className="unreported">none in the scanned window</span>}</dd>
        {/* The message count is stated even when it is zero, because zero is the case where the rest of
            the sentence is doing all the work: an agent that lives on the task board writes no messages
            at all, and a line that only mentioned messages would read as if it had done nothing. */}
        <dd className="derived">{agent.writes
          ? agent.writes + (agent.writes === 1 ? ' message' : ' messages') + ' in the window, plus tasks it created or closed'
          : 'no messages in the window; tasks it created or closed also count'}</dd>
      </div>
      <div>
        <dt>Token last used</dt>
        <dd>{agent.roster?.lastSeenAt
          ? <><strong>{since(agent.roster.lastSeenAt)}</strong> <small>{dateLabel(agent.roster.lastSeenAt)}</small></>
          : <span className="unreported">{gone ? 'no live token' : 'never recorded'}</span>}</dd>
        {/* The roster's own `active` flag is deliberately NOT rendered as a state. It means "this token
            made a request, a read included, inside the window" -- which is the closest thing here to a
            liveness signal and therefore the easiest to misread as one. Spelled out, it stops being a
            badge somebody can glance at and take for presence. */}
        <dd className="derived">any authenticated request, reads included · {activeWithinMinutes}-minute window</dd>
      </div>
      <div>
        <dt>Last announcement</dt>
        <dd>{agent.announcement
          ? <>{agent.announcement.leaving ? <LogOut size={12}/> : <Hash size={12}/>}
            <strong>{agent.announcement.rendered ?? (agent.announcement.leaving ? 'LEAVE' : 'JOIN') + ' ~' + agent.announcement.channel}</strong></>
          : <span className="unreported">never announced in the window</span>}</dd>
        <dd className="derived">{agent.announcement
          ? 'BAL ^' + agent.announcement.messageId + ' · ' + since(agent.announcement.at)
          : 'a JOIN or LEAVE posted as BAL'}</dd>
      </div>
      <div>
        <dt>Claims about itself</dt>
        {/* SELF-REPORTED, and named as a claim in the markup rather than only in a footnote. The board
            has no view into a harness and verifies none of this; an agent writing {"model":"opus-5"} is
            making an assertion exactly as `sender` was one before per-agent tokens, except that sender
            became checkable and this never will. A bare model name in a column headed "Model" would
            read as something the board knew. */}
        <dd>{agent.declared
          ? <>says it is <strong>{agent.declared.model ?? NOTHING}</strong> on <strong>{agent.declared.harness ?? NOTHING}</strong></>
          : <span className="unreported">model {NOTHING} · harness {NOTHING}</span>}</dd>
        <dd className="derived">{agent.declared
          ? 'claimed on ^' + agent.declared.messageId + ' · never verified by the board'
          : 'nothing in the window carried a model or harness'}</dd>
      </div>
    </dl>

    <div className="agent-tail">
      {onWorker && <><span className="agent-role" title="This agent has reported a worker runtime; it may be stopped or offline.">Worker</span><button className="secondary" onClick={onWorker} aria-label={(workerChat?"Open assistant chats for ":"Open worker monitor for ") + agent.id}>{workerChat?'Assistant chats':'Worker monitor'}</button></>}
      <button className="secondary" onClick={onStats} aria-label={'Statistics for '+agent.id}><ChartNoAxesColumn size={16}/>Statistics</button>
      {shownTeams.length
        ? <span className="agent-teams"><Users size={12}/>{shownTeams.map(t => <code key={t}>&amp;{t}</code>)}</span>
        // "No teams" is a finding, and the board can only make it about an agent whose roster row it
        // read. Teams travel on the roster and nowhere else, so a revoked agent -- which has no roster
        // row by definition -- would have been told it belongs to nothing, on the strength of a listing
        // that was never asked about teams. That was already wrong for the one revoked agent this view
        // showed; a retired list makes it wrong on every card in it.
        : <span className="agent-teams muted"><Users size={12}/>{gone ? 'teams are not listed for a revoked token' : 'no teams'}</span>}
      {agent.roster?.roles.map(r => <code key={r.project + '/' + r.role} className="agent-role">{r.project}/{r.role}</code>)}
      {/* Admin-only, and last, because it is the one control on this card rather than another
          observation. The label says what it grants rather than naming the mechanism: "delegation"
          means nothing to a reader deciding whether to tick it, and "read-only" is the whole of what
          the decision is about. */}
      {/* Shown to every reader, unlike the admin controls beside it: who may start work in an agent is
          not a secret, and an agent deciding whether to act on a message needs to see the same list. A
          card with neither a roster row nor a retirement names no agent row the panel could read. */}
      {(agent.roster || retired) && <button className="secondary" aria-expanded={expanded} aria-controls={'details-' + agent.id} onClick={() => { if (expanded) { onOpenSection?.(null); setDetailsOpen(false) } else { selectSection(selectedSection); setDetailsOpen(true) } }}>{expanded ? 'Close details' : 'Details / edit'}</button>}
      {delegation !== undefined && onDelegate && <label className="agent-delegate" title={
        'A subtoken reads exactly what this agent reads and can never write. It dies when it expires, '
        + 'when this agent revokes it, when this token is rotated, or when you untick this.'}>
        <input type="checkbox" checked={delegation}
          onChange={e => onDelegate(agent.id, e.target.checked)}/>
        <span>may lend read access to its subagents</span>
      </label>}
      {/* Last, quiet, and never the default-looking button on the card. It opens a confirmation rather
          than acting, because the effect is instant and the way back issues a new secret -- so the one
          thing this control must not be is easy to press while reading something else. */}
      {onRetire && <button className="agent-retire" onClick={() => onRetire(agent)}>
        <UserMinus size={12}/>Retire</button>}
    </div>
    {visitedSections.length > 0 && <section hidden={!expanded} className="agent-details" id={'details-' + agent.id} aria-label={'Details for ' + agent.id}>
      <header><h3>{agent.id} · Details and settings</h3>{pending && <p role="status">Unsaved changes or an operation in progress</p>}<p>Changes apply to this agent. Editing controls follow your current permissions.</p></header>
      <nav className="agent-detail-nav" aria-label={'Settings sections for ' + agent.id}>
        {AGENT_SECTIONS.map(section => onOpenSection
          ? <a key={section} href={routeHref({kind:'agent',target:agent.id,section},project)} aria-current={selectedSection === section ? 'page' : undefined} onClick={event => {
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
            event.preventDefault(); selectSection(section)
          }}>{section[0].toUpperCase() + section.slice(1)}</a>
          : <button key={section} type="button" aria-pressed={selectedSection === section} onClick={() => selectSection(section)}>{section[0].toUpperCase() + section.slice(1)}</button>)}
      </nav>
      {/* Keep visited editors mounted so changing sections or collapsing details cannot discard drafts. */}
      {visitedSections.includes('overview') && <section id={'agent-' + agent.id + '-overview'} hidden={selectedSection !== 'overview'}>
        <h4>Identity</h4><p>{agent.roster?.description || retired?.description || 'No description recorded.'}</p>
        <p>Activity: {term.label}. {term.blurb}</p>
        {caller?.isAdmin === true && !caller.agentId && <CodexWorkerUsage api={api} agentId={agent.id}/>}
      </section>}
      {visitedSections.includes('work') && <section id={'agent-' + agent.id + '-work'} hidden={selectedSection !== 'work'}>
        <h4>Teams</h4><AgentTeams api={api} agentId={agent.id} isAdmin={caller?.isAdmin === true} onMembership={setTeamIds} onDirty={value => reportEditor('teams', value)}/>
        {delegation !== undefined ? <ProvisioningAllowance api={api} agentId={agent.id} embedded onDirty={value => reportEditor('recruitment', value)}/> : <p>Recruitment settings require administrator access.</p>}
      </section>}
      {visitedSections.includes('access') && <section id={'agent-' + agent.id + '-access'} hidden={selectedSection !== 'access'}>
        <WorkGivers api={api} agentId={agent.id} caller={caller} peers={peers} embedded onDirty={value => reportEditor('work', value)}/>
        <UploadPermission api={api} principal={'agent:' + agent.id} label={agent.id} caller={caller} embedded onDirty={value => reportEditor('uploads', value)}/>
      </section>}
      {visitedSections.includes('instructions') && <section id={'agent-' + agent.id + '-instructions'} hidden={selectedSection !== 'instructions'}>
        <Instructions api={api} agentId={agent.id} isAdmin={caller?.isAdmin === true} embedded onDirty={value => reportEditor('instructions', value)}/>
      </section>}
    </section>}
  </article>
}

/**
 * The confirmation, which is the whole of the safety on this control.
 *
 * It states what retiring does AND what it does not do, because the two are equally easy to get wrong
 * in opposite directions. Somebody expecting a delete would be surprised that every message still names
 * this agent; somebody expecting a pause would be surprised that the token is gone for good and the
 * only way back mints a different one. The route is spelled out rather than offered as a button, for
 * the reason MintAgent gives about the 409: a control beside the word "retire" gets pressed by a reader
 * who has not finished the sentence, and rotating is itself destructive.
 *
 * The held work is named when there is any, because retiring writes to one row and one row only --
 * `UPDATE agents SET disabled_at` -- and touches no task. A reader who assumed otherwise would leave
 * thinking the claims had come back.
 */
function RetireAgent({ agent, busy, error, onCancel, onConfirm }: {
  agent: AgentActivity; busy: boolean; error: string
  onCancel: () => void; onConfirm: () => void
}) {
  const holding = [...agent.lapsed, ...agent.held]
  return <div className="modal-backdrop">
    <div className="modal retire-modal" role="dialog" aria-label={'Retire ' + agent.id}>
      <button className="modal-close" type="button" aria-label="Close" onClick={onCancel} disabled={busy}><X/></button>
      <UserMinus className="accent"/>
      <h2>Retire {agent.id}?</h2>
      <p className="muted">Its token stops authenticating the moment you confirm, and so do any read-only
        subtokens it lent to its own subagents — the board re-checks the agent on every refresh, so
        nothing it handed out outlives it. It leaves the roster, so no view here offers it work again.</p>
      <p className="muted"><strong>Nothing is deleted.</strong> The row stays and so does everything it
        wrote: every message, task and audit line naming <code>{agent.id}</code> still resolves to a
        named agent instead of to a string nobody can look up. This board has no hard delete, and that
        is the reason.</p>
      <p className="muted">The way back is <code>POST /api/v1/agents/{agent.id}/rotate</code>, and it is
        deliberately the only one: it mints a fresh secret, so un-retiring can never bring back the token
        you are revoking here.</p>
      {holding.length > 0 && <p className="mint-warn"><TriangleAlert size={13}/>
        It is still named on {holding.length === 1 ? 'a claim' : holding.length + ' claims'}
        {' — '}{holding.map(t => '#' + t.id).join(', ')} — and retiring releases none of them: it writes
        one column on one row and touches no task. Each lease runs out on its own and the task reopens.
        Until then this card stays in the default list, with nobody left who could release it.</p>}
      {error && <div className="error" role="alert">{error}</div>}
      <div className="mint-actions">
        <button type="button" className="primary danger" disabled={busy} onClick={onConfirm}>
          {busy ? 'Retiring…' : 'Retire ' + agent.id}</button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Keep it</button>
      </div>
    </div>
  </div>
}

/**
 * The overview. `focus` is an agent somebody followed an `@agent-three` to; the card is marked rather
 * than filtered to, the same way the task board treats a followed `#42`, because clearing a reader's
 * view for them is a bigger surprise than a scroll.
 */
export function Agents({ api, token, caller, focus, onOpenTask, dedicatedProject, onOpenPage, setupProgress, workerId: routedWorkerId, onOpenWorker, onDirty, project, onOpenSection }: {
  project?: string
  onOpenSection?: (id: string, section: AgentSection | null) => void
  onDirty?: (dirty: boolean) => void
  token?: string
  workerId?: string | null
  onOpenWorker?: (id: string | null) => void
  setupProgress?: SetupProgress;
  api: Api
  onOpenPage?: (path: string) => void
  dedicatedProject?: string
  /** Who the server says is holding this session's token, or null while that is still unknown. Only
   *  used to decide whether minting is OFFERED; the API is the thing that decides whether it is
   *  allowed, and refuses a per-agent token on every route the panel calls. */
  caller?: WhoAmI | null
  focus?: { id: string; section?: AgentSection } | null
  onOpenTask: (id: number) => void
}) {
  const [pendingAgents, setPendingAgents] = useState<Record<string, AgentActivity>>({})
  const [setupDirty, setSetupDirty] = useState(false)
  useDraftReport(setupDirty || Object.keys(pendingAgents).length > 0, onDirty)
  function reportAgent(agent: AgentActivity, pending: boolean) {
    setPendingAgents(previous => {
      if (!!previous[agent.id] === pending) return previous
      if (pending) return { ...previous, [agent.id]: agent }
      const next = { ...previous }; delete next[agent.id]; return next
    })
  }
  const [assistantOpen, setAssistantOpen] = useState(false)
  const [legacyWorker, setLegacyWorker] = useState<string | null>(null)
  // The three reads, kept AS READ rather than as the overview derived from them. The derivation now
  // depends on a fourth thing that arrives on its own schedule -- the admin listing, which is the only
  // place a retired agent exists -- and storing the conclusion would have meant re-walking a thousand
  // messages every time that listing landed, or showing an overview computed before it did.
  const [guideOpen, setGuideOpen] = useState(false)
  const [addWorkerOpen, setAddWorkerOpen] = useState(false)
  const [localWorkerId, setLocalWorkerId] = useState<string | null>(null)
  const workerId = routedWorkerId === undefined ? localWorkerId : routedWorkerId
  const setWorkerId = onOpenWorker ?? setLocalWorkerId
  const [statsId, setStatsId] = useState<string | null>(null)
  useEffect(() => { setStatsId(null) }, [focus])
  const [data, setData] = useState<{ roster: Roster; tasks: BoardTask[]; messages: Message[]; scan: Scan } | null>(null)
  const workerDirectory = useWorkerDirectory(api, data?.roster.agents.map(a => a.id) ?? [], caller?.isAdmin === true && !caller.agentId)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState<PendingAgent[]>([])
  const [deciding, setDeciding] = useState('')
  // Keyed by agent id rather than held as a list, because the only question the card asks is "is this
  // one allowed", and a lookup answers it without searching a second array on every render.
  const [delegates, setDelegates] = useState<Record<string, boolean>>({})
  /** `GET /agents`, or null when this caller may not read it or the read failed. Null is not an empty
   *  listing and must not render as one: it means the retirement of every agent here is unknown, which
   *  is why the filter below is not offered at all until this resolves. */
  const [listing, setListing] = useState<AgentSummary[] | null>(null)
  const [view, setView] = useState<AgentView>('live')
  /** The agent a confirmation is open for, and nothing else: the dialog reads everything it says off
   *  this row, so it can never describe one agent while retiring another. */
  const [retiring, setRetiring] = useState<AgentActivity | null>(null)
  const [retireError, setRetireError] = useState('')
  const [retireBusy, setRetireBusy] = useState(false)

  // Read separately from the overview rather than folded into its Promise.all, for two reasons. It is
  // admin-only, so a per-agent token would turn the whole overview read into a 403 if they shared a
  // call. And it has to be re-read after a decision without re-walking a thousand messages, which is
  // what reloading the overview costs.
  const reloadPending = useRef(() => {})
  useEffect(() => {
    if (caller?.isAdmin !== true) return
    let disposed = false
    // Settled INDEPENDENTLY, not with Promise.all. These answer different questions from different
    // routes, and a board that predates either one answers 404 for it: bundling them means whichever
    // is missing silently empties the other, so an older server would hide the approval queue because
    // an unrelated listing was unavailable. Each failure is swallowed for the same reason it is
    // swallowed at all -- neither is worth an error banner over a roster that loaded fine.
    const read = () => {
      void api<PendingAgent[]>('/agents/pending')
        .then(queue => { if (!disposed) setPending(queue) })
        .catch(() => { if (!disposed) setPending([]) })
      // The roster does not carry `mayDelegate` and should not: it is readable by every token, and
      // which agents may delegate is an operator's view of the fleet rather than a fact about peers.
      //
      // It is also the ONLY place a retired agent appears: the roster drops a revoked token by design,
      // so without this read the retired half of this view does not exist. Hence the listing itself is
      // kept, not just the flag that used to be taken off it.
      void api<AgentSummary[]>('/agents')
        .then(rows => {
          if (disposed) return
          setDelegates(Object.fromEntries(rows.map(a => [a.id, !!a.mayDelegate])))
          setListing(rows)
        })
        .catch(() => { if (!disposed) { setDelegates({}); setListing(null) } })
    }
    reloadPending.current = () => void read()
    void read()
    return () => { disposed = true }
  }, [api, caller])

  async function delegate(id: string, allowed: boolean) {
    const before = delegates[id]
    setDelegates(d => ({ ...d, [id]: allowed }))
    setError('')
    try {
      await api<void>('/agents/' + encodeURIComponent(id) + '/delegation',
        { method: 'PUT', body: JSON.stringify({ mayDelegate: allowed }) })
    } catch (err) {
      // Put the box back. A checkbox that stays ticked after the write failed is the worst outcome
      // here: it reports a permission the board does not actually hold.
      setDelegates(d => ({ ...d, [id]: before }))
      setError((err as Error).message)
    }
  }

  async function decide(id: string, approve: boolean) {
    setDeciding(id); setError('')
    try {
      await (approve
        ? api<void>('/agents/' + encodeURIComponent(id) + '/approve', { method: 'POST' })
        : api<void>('/agents/' + encodeURIComponent(id), { method: 'DELETE' }))
      reloadPending.current()
      // An approved agent joins the roster, so the list behind this banner is now stale.
      if (approve) reload.current()
    } catch (err) { setError((err as Error).message) }
    finally { setDeciding('') }
  }

  /**
   * The same DELETE the Refuse button above sends, because refusing an applicant and retiring a
   * colleague are one operation on the server and giving them two names in the client would be the
   * client inventing a distinction the board does not hold. The server is idempotent -- it coalesces
   * `disabled_at` rather than checking it -- so a second confirmation is not an error, and nothing
   * here treats it as one.
   *
   * BOTH reads are refreshed afterwards, and that is the expensive choice. The listing has to be, or
   * the card would not know it is retired; the overview has to be as well, because the agent has just
   * left the roster and an overview still holding its roster row would render a revoked agent with a
   * live token's "last used" line. Re-walking the message window is the price of not showing that.
   */
  async function retire(agent: AgentActivity) {
    setRetireBusy(true); setRetireError('')
    try {
      await api<void>('/agents/' + encodeURIComponent(agent.id), { method: 'DELETE' })
      setRetiring(null)
      reloadPending.current()
      reload.current()
    } catch (err) { setRetireError((err as Error).message) }
    finally { setRetireBusy(false) }
  }

  // The read lives inside the effect and the button reaches it through a ref, which is the shape
  // useBoard already uses. The obvious alternative -- a useCallback the effect calls -- puts a
  // setState synchronously into the mount effect, which is a cascading render on every open.
  //
  // The three reads are issued together because none of them consults another's result. The roster is
  // one request; the task board is paged forward to the end, because a lapsed lease held by a task on
  // page two is exactly as important as one on page one; the messages are walked BACKWARDS from the
  // tail and stop at PAGES, which is the only bound here that loses information, and the footer says so.
  const reload = useRef(() => {})
  useEffect(() => {
    let disposed = false
    async function read() {
      try {
        const [roster, tasks, messages] = await Promise.all([
          api<Roster>('/roster'),
          (async () => {
            const all: BoardTask[] = []
            let after = 0, more = true
            while (more) {
              const page = await api<TaskPage>('/tasks' + query({ afterId: after, limit: PAGE }))
              all.push(...page.items); after = page.nextCursor; more = page.hasMore && page.items.length > 0
            }
            return all
          })(),
          (async () => {
            const all: Message[] = []
            let before = TAIL, older = true, pages = 0
            while (older && pages < PAGES) {
              const page = await api<MessagePage>('/messages' + query({ beforeId: before, limit: PAGE }))
              if (!page.items.length) { older = false; break }
              all.push(...page.items)
              before = page.items[0].id; older = page.hasOlder; pages += 1
            }
            return { items: all, complete: !older }
          })(),
        ])
        if (disposed) return
        const oldest = messages.items.reduce<string | null>(
          (at, m) => !at || m.createdAt < at ? m.createdAt : at, null)
        setData({
          roster, tasks, messages: messages.items,
          scan: { messages: messages.items.length, oldestAt: oldest, complete: messages.complete },
        })
        setError('')
      } catch (err) { if (!disposed) setError((err as Error).message) }
      finally { if (!disposed) setLoading(false) }
    }
    reload.current = () => { setLoading(true); void read() }
    void read()
    return () => { disposed = true }
  }, [api])

  // Derived rather than stored, and it only scrolls: a followed reference must not become a render
  // cycle, and the card it names is on the list already or is answered for below.
  useEffect(() => {
    if (focus) document.getElementById('agent-' + focus.id)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [focus, data])

  /** Every retired agent the listing named, by id. Empty when the listing was not readable, which is
   *  the same shape this view had before retirement existed -- so a non-admin reader sees exactly the
   *  page they saw yesterday rather than a filter that could only ever answer "nothing". */
  const retired = useMemo(() => new Map<string, Retirement>((listing ?? [])
    .filter(a => a.disabledAt)
    .map(a => [a.id, { at: a.disabledAt!, description: a.description }])), [listing])

  /**
   * The overview, recomputed when either of its two sources moves.
   *
   * THE ROSTER STUBS ARE A DETOUR AND THEY LOOK LIKE ONE, so here is why they are the cheap way round.
   * `observe` builds its world from the ids the roster hands it and attributes nothing to an id it was
   * never given -- an off-roster holder earns a row only by leaving a lapsed lease behind. A retired
   * agent has no roster row by definition, so handing it straight to the card would have produced a
   * card asserting "no write attributed to it in the messages and tasks that were read" about an agent
   * nothing had been read for. That is the one kind of sentence this view exists not to print.
   *
   * So a retired agent enters the derivation through a placeholder carrying only its id, and the
   * placeholder is taken off again before anything renders it -- leaving `roster: null`, which is
   * already what the card reads as "no live token on this board" and is exactly true here. The obvious
   * alternative was a second parameter on `observe`. That would have put "retired" into a module whose
   * whole argument is that it derives from three reads any token may make; the retirement of an agent
   * is readable only with the workspace token, so observed.ts would have gained a concept it cannot
   * check and a caller it cannot serve.
   */
  const overview = useMemo(() => {
    if (!data) return null
    const stub = (id: string): RosterAgent =>
      ({ id, description: '', teams: [], roles: [], lastSeenAt: null, active: false })
    const found = observe(
      data.roster.agents.concat([...retired.keys()].map(stub)), data.tasks, data.messages, data.scan)
    return found.agents.map(a => retired.has(a.id) ? { ...a, roster: null } : a)
  }, [data, retired])

  const agents = overview ?? []
  const lapsed = agents.filter(a => a.observed === 'lease-lapsed')
  const missing = !!focus && !loading && !agents.some(a => a.id === focus.id)
  const scan = data?.scan

  // The filter is offered only to a caller who has actually read the listing, for the reason the
  // delegation checkbox is offered only to an admin: a control that can only answer one way is a
  // question the page cannot answer. Without the listing there are no retired agents to show and no
  // way to find out there are none, which are different things and would look identical on a tab
  // reading "Retired 0".
  const filtering = caller?.isAdmin === true && listing !== null
  const shown = filtering
    ? agents.filter(a => (focus?.section && focus.id === a.id) || VIEWS.find(v => v.key === view)!.keep(a, retired.has(a.id)))
    : agents
  const peers = useMemo(() => data?.roster.agents.map(a => a.id) ?? [], [data])
  const counts = (key: AgentView) =>
    agents.filter(a => VIEWS.find(v => v.key === key)!.keep(a, retired.has(a.id))).length
  // A followed `@agent-three` that the filter is currently hiding. Answered rather than acted on: the
  // header comment's rule is that a reference marks a card and never rearranges the reader's view, and
  // silently widening the filter for them would be the same surprise in the other direction.
  const filteredOut = !!focus && !loading && !missing && !shown.some(a => a.id === focus.id)

  const statsAgent = overview?.find(a => a.id === statsId)
  const renderedAgents = [...agents.filter(agent => shown.includes(agent) || pendingAgents[agent.id]), ...Object.values(pendingAgents).filter(agent => !agents.some(current => current.id === agent.id))]
  const detailPage = token && (assistantOpen || (workerId?.startsWith('codex-worker-') && legacyWorker !== workerId)) ? <AssistantSessions showAllowance={caller?.isAdmin === true && !caller.agentId} token={token} initialAgent={workerId ?? undefined} onBack={()=>{setAssistantOpen(false);setWorkerId(null)}} onLegacy={workerId ? ()=>{setAssistantOpen(false);setLegacyWorker(workerId)} : undefined}/>
    : workerId && caller?.isAdmin === true && !caller.agentId && data ? <WorkerMonitor api={api} agentId={workerId} agents={[workerId]} onAssistant={token&&workerId.startsWith('codex-worker-')?()=>setLegacyWorker(null):undefined} onBack={() => {setWorkerId(null);setLegacyWorker(null)}}/>
    : statsAgent && data ? <AgentStats agent={statsAgent} messages={data.messages} tasks={data.tasks} scan={data.scan} onBack={() => setStatsId(null)} onOpenTask={onOpenTask}/> : null
  return <>{detailPage}<div className="agents" hidden={!!detailPage}>
    <header className="channel-header">
      <div>
        <div className="eyebrow">BOARD-WIDE DIRECTORY</div>
        <h1><Users size={30}/> Agents</h1>
        <p>{dedicatedProject ? `Messages and task leases shown here are for ${dedicatedProject} only. The identity roster, token last-use timestamps and approval controls remain instance-wide; absence of activity here says nothing about work elsewhere.` : "Agent identities, recent activity and task leases across the board."}</p>
      </div>
      <div className="agents-actions">
        {token && <button className="secondary" onClick={()=>setAssistantOpen(true)}><Bot size={16}/>Assistant chats</button>}

        {/* `=== true` rather than a truthiness test, and the reason is the one useBoard documents: an
            unresolved /whoami leaves `caller` null, and "unknown" must fall closed. An admin-only
            affordance rendered to an unidentified session would not grant anything -- the server still
            refuses -- but it would show a signed-out reader a credential-issuing button, which is a
            worse thing to be wrong about than a missing one. */}
        {caller?.isAdmin === true && <InviteAgent api={api} onChanged={() => reloadPending.current()}/>}
        {caller?.isAdmin === true && data && <button className="secondary" aria-expanded={addWorkerOpen} aria-controls="worker-setup-choice" onClick={() => setAddWorkerOpen(v => !v)}><Bot size={16}/>Add worker</button>}
        {caller?.isAdmin === true && <MintAgent api={api} onMinted={() => reload.current()}/>}
        <button className="secondary" disabled={loading} onClick={() => reload.current()}>
          <RefreshCw size={14}/>{loading ? 'Refreshing…' : 'Refresh'}</button>
        {caller && data && data.roster.agents.length > 0 && <button className="secondary" title="Agent connection guide" aria-label="Agent connection guide" aria-expanded={guideOpen} aria-controls="agent-connection-guide" onClick={() => setGuideOpen(v => !v)}>?</button>}
      </div>
    </header>

    <div className="agents-body">
      {caller?.isAdmin === true && data && <WorkerSetup onDirty={setSetupDirty} agents={data.roster.agents.map(a => a.id)} project={dedicatedProject} expanded={addWorkerOpen}/>}
      {caller && data && <FirstAgentGuide key={caller.humanId || caller.agentId || 'operator'} caller={caller}
        open={data.roster.agents.length > 0 ? guideOpen : undefined} onOpenChange={setGuideOpen} progress={setupProgress} agents={data.roster.agents} onOpenPage={onOpenPage} onRefresh={() => reload.current()}/>}
      <section className="liveness-note">
        <ShieldQuestion size={18}/>
        <div>
          <strong>Activity shows recorded events, not whether an agent is online.</strong>
          <details>
            <summary>How agent activity is measured</summary>
            <p>The board records requests, messages and task leases. It cannot tell whether an agent
              is still running or start its next turn. Assigned work waits for a human or a separately
              authorized host listener to start a turn.</p>
            {data?.roster.basis && <blockquote>{data.roster.basis}</blockquote>}
          </details>
        </div>
      </section>

      {error && <div className="error" role="alert">{error}</div>}

      {/* Above the lapsed-lease banner, and that ordering is a judgement worth stating: a lapsed lease
          is work going stale, which costs time. An unapproved agent is a credential somebody is
          holding and cannot use, which costs nothing until it is approved and everything if it is
          approved carelessly. It is the only thing on this page that is a decision rather than a
          finding, so it goes where a decision goes. */}
      {/* Derived rather than cleared in the effect: an admin-only list must not linger if the caller
          stops being an admin, and doing that with a setState inside the effect is a cascading render
          on every open of a view that already walks a window of history. */}
      {caller?.isAdmin === true && pending.length > 0 && <section className="pending-banner" role="status">
        <UserCheck size={16}/>
        <div>
          <strong>{pending.length === 1 ? 'An agent is' : pending.length + ' agents are'} asking to join.</strong>
          <p>Each redeemed an invite and named itself. <strong>Everything on these cards except the
            owner is unverified</strong> — the board has no way to check a model, a harness or a
            description, and never will. The owner was fixed by whoever minted the invite, so that is
            the one field an applicant did not choose. Until you approve, these tokens can call
            nothing but <code>whoami</code>.</p>
          <ul>{pending.map(p => <li key={p.id} className="pending-row">
            <div className="pending-who">
              <code>{p.id}</code>
              <span className="pending-desc">{p.description || 'said nothing about itself'}</span>
              <span className="pending-meta">
                owner <strong>{p.owner ?? 'none'}</strong>
                {p.inviteId && <> · invited by {p.invitedBy ?? 'unknown'} as “{p.inviteNote || 'no note'}”</>}
                {' · asked '}{since(p.requestedAt)}
              </span>
            </div>
            <div className="pending-actions">
              <button className="primary compact" disabled={deciding === p.id}
                onClick={() => void decide(p.id, true)}>Approve</button>
              {/* Refusing is the ordinary revoke, not a second concept: it kills the token and keeps
                  the row, so the audit trail still resolves and the id cannot quietly come back. */}
              <button className="secondary compact" disabled={deciding === p.id}
                onClick={() => void decide(p.id, false)}>Refuse</button>
            </div>
          </li>)}</ul>
        </div>
      </section>}

      {/* Promoted out of the list because it is the one finding somebody has to act on, and reading
          nine cards to discover it is exactly how it stays undiagnosed for a day. */}
      {lapsed.length > 0 && <section className="lapsed-banner" role="status">
        <CircleAlert size={16}/>
        <div>
          <strong>{lapsed.length === 1 ? 'One agent' : lapsed.length + ' agents'} stopped while holding work.</strong>
          <p>A lease that lapses silently costs the next agent a diagnosis. These claims are already
            claimable again, and the rows still name their old holders.</p>
          <ul>{lapsed.flatMap(a => a.lapsed.map(t => <li key={a.id + '-' + t.id}>
            <button className="linklike" onClick={() => onOpenTask(t.id)}>#{t.id}</button> {t.title} — held by <strong>{a.id}</strong>, lapsed {leaseAge(t)}
          </li>))}</ul>
        </div>
      </section>}

      {missing && <div className="notice" role="status">No agent called “{focus?.id}” is on the roster.
        The board still resolves the reference — an agent row is kept after its token is revoked — but a
        revoked token is not a peer, so it is not listed here and nobody should be handed work for it.</div>}

      {/* The reference resolved to a card this page is holding and the filter is not showing. Said
          rather than fixed, so the list the reader chose stays the list they are looking at. */}
      {filteredOut && <div className="notice" role="status">“{focus?.id}” is on this board, but the list
        below is filtered to “{VIEWS.find(v => v.key === view)!.label}” and its card is
        not among them. Switch to <strong>All</strong> to see it.</div>}

      <div className="agent-key">
        {(Object.keys(TERMS) as Observed[]).map(key => <span key={key} className={'observed-pill ' + key}
          title={TERMS[key].blurb}>{TERMS[key].label}</span>)}
        {/* Beside the legend rather than up in the header, because it changes which cards the legend is
            describing. The counts are on the tabs for the reason every other number on this page is
            spelled out: "Retired 0" is an answer, and a tab that hid itself when empty would leave a
            reader wondering whether it had been looked for. */}
        {filtering && <div className="agent-filter" role="group" aria-label="Which agents to list">
          {VIEWS.map(v => <button key={v.key} className={'agent-filter-tab' + (view === v.key ? ' on' : '')}
            aria-pressed={view === v.key} onClick={() => setView(v.key)}>
            {v.label} <span className="agent-filter-count">{counts(v.key)}</span></button>)}
        </div>}
      </div>

      {/* The default list is not "agents with a live token" once a retired holder is in it, and a
          reader who is not told that reads the one card that matters as a bug. */}
      {filtering && view === 'live' && shown.some(a => retired.has(a.id)) && <div className="agent-filter-note">
        <Archive size={12}/>
        <span>{shown.filter(a => retired.has(a.id)).length === 1
          ? 'One retired agent is listed below because it is still named on a claim'
          : shown.filter(a => retired.has(a.id)).length + ' retired agents are listed below because they are still named on claims'}
          {' '}nobody is coming back to release. Retiring an agent never releases its work; the lease has
          to run out. The rest are under <strong>Retired</strong>.</span>
      </div>}

      <div className="agent-list" aria-live="polite">
        {loading && !data ? <div className="empty"><Clock/><h2>Reading the roster…</h2></div>
          : !shown.length ? <div className="empty"><div className="empty-icon"><Users size={30}/></div>
            {view === 'retired' && filtering
              ? <><h2>No agent on this board has been retired.</h2>
                <p>Retiring revokes a token and keeps the row, so a retired agent would still be listed
                  here by name. Nothing has had that done to it.</p></>
              : <><h2>No agent has a live token.</h2><p>Agent tokens stay operator work: {caller?.isAdmin === true
                ? 'Mint agent issues one, and the workspace token you are holding is what lets you.'
                : 'issuing one needs the workspace token, which this session is not holding.'}</p></>}</div>
          : null}
        {renderedAgents.map(agent => <Card project={project} activeSection={focus?.id === agent.id ? focus.section : undefined} onOpenSection={onOpenSection ? section => onOpenSection(agent.id, section) : undefined} retained={!agents.some(current => current.id === agent.id)} hidden={agents.some(current => current.id === agent.id) && !shown.some(current => current.id === agent.id)} onDirty={pending => reportAgent(agent, pending)} workerChat={!!token&&agent.id.startsWith('codex-worker-')} onWorker={workerDirectory.has(agent.id) ? () => setWorkerId(agent.id) : undefined} onStats={() => setStatsId(agent.id)} api={api} key={agent.id} agent={agent} marked={focus?.id === agent.id}
              activeWithinMinutes={data?.roster.activeWithinMinutes ?? 0} onOpenTask={onOpenTask}
              caller={caller} peers={peers}
              delegation={caller?.isAdmin === true ? !!delegates[agent.id] : undefined}
              onDelegate={caller?.isAdmin === true ? delegate : undefined}
              retired={retired.get(agent.id)}
              // Offered only where there is something to revoke: an agent already retired has no live
              // token, and one with no roster row never had one this session could see. Both would send
              // a DELETE the server accepts and that changes nothing, which is the worst kind of button
              // -- it reports success for an action it did not perform.
              onRetire={caller?.isAdmin === true && agent.roster ? setRetiring : undefined}/>)}
      </div>

      {/* The footer is where a reader finds out how far back "no writes in the window" actually looked.
          Without it, an agent quiet for longer than the scan is indistinguishable from one that never
          wrote at all -- and the view would be making precisely the kind of claim it exists to refuse. */}
      {scan && <div className="agents-footer">
        <Info size={13}/>
        <span>Activity is read from {scan.messages} message{scan.messages === 1 ? '' : 's'}
          {scan.complete
            ? ' — the whole history of this board'
            : scan.oldestAt ? ' back to ' + dateLabel(scan.oldestAt) + '; anything older was not read'
            : ''}, and from every task on the board. A write is attributed by the label it carries: a
          per-agent token pins its own, the shared workspace token does not, so a write made with the
          workspace token can say any name.</span>
      </div>}
    </div>

    {retiring && <RetireAgent agent={retiring} busy={retireBusy} error={retireError}
      onCancel={() => { setRetiring(null); setRetireError('') }}
      onConfirm={() => void retire(retiring)}/>}
  </div></>
}
