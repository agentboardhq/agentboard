import { emptyParticipants, TaskParticipationFields } from './TaskParticipationFields'
import { TaskParticipationNotices } from './TaskParticipationNotices'
import { TaskParticipation, TaskParticipationSummary } from './TaskParticipation'
import { useDraftReport } from './useDraftReport'
import { useDismissDetails } from './useDismiss'
import { Modal } from './Modal'
import { TaskCancellation } from './TaskCancellation'
import { TaskQuestions } from './QuestionDecision'
import { DirectoryContext, ReferenceTextarea } from './ReferencePicker'
import { ItemOwnership } from './ItemOwnership'
import { PublishDialog } from './Publications'
import { ActorName } from './HumanNames'
import { downloadMarkdown, taskMarkdown } from './markdownDownload'
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, Ban, CalendarClock, CalendarX2, CircleAlert, CircleCheck, Clock, Download, Hourglass, Info, Link2Off, ListChecks, Pencil, Play, Plus, Timer, Undo2, UserPlus, X, Zap } from 'lucide-react'
import { newId, query, since, time } from './api'
import type { Api, BoardTask, Channel, TaskChange, TaskEvent, TaskPage, TaskRevision, WhoAmI, WorkerTaskUsagePage } from './api'
import { Avatar } from './Avatar'
import { Referenced, type Navigate } from './references'
import { Reported, reportedUsage, usageFacts } from './provenance'
import { TaskBoard } from './TaskBoard'
import { emptyPlanning, PlanningFields, planningValues, TaskPlanningAudit, TaskPlanningEditor, TaskPlanningSummary } from './TaskPlanning'
import { TaskHierarchyTree } from './TaskHierarchyTree'
import { TaskParentEditor } from './taskparentpicker/TaskParentEditor'
import { RelatedIssues } from './RelatedIssues'
import './Tasks.css'

function TaskActions({id,children}:{id:number;children:ReactNode}){
 const menu=useDismissDetails()
 return <details className="task-row-actions" ref={menu}><summary aria-label={'Actions for task #'+id}>Actions</summary>
  <div className="task-row-actions-panel" onClick={event=>{
   if(!(event.target as HTMLElement).closest('button'))return
   const node=menu.current
   if(node){node.open=false;node.querySelector('summary')?.focus()}
  }}>{children}</div>
 </details>
}

const pathLines = (text: string) => text.split(/\r?\n/).map(p => p.trim()).filter(Boolean)
const PRIORITIES = ['urgent', 'high', 'normal', 'low']
const LEASES = [60, 300, 900, 3600]
const lease = (seconds: number) => seconds >= 3600 ? '1 hour' : seconds >= 60 ? seconds / 60 + ' min' : seconds + 's'
/** mm:ss left on a lease. Negative means the holder is gone and the row is claimable again. */
function countdown(expires: string, now: number) {
  const left = Math.round((new Date(expires).getTime() - now) / 1000)
  return left <= 0 ? 'expired' : Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0')
}

// A ticking lease must not rebuild every task body, reference and action on the page.
function LeaseCountdown({ expires }: { expires: string }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 1000)
    return () => clearInterval(timer)
  }, [expires])
  return <>{countdown(expires, now)}</>
}

const stamp = (date: string) => new Date(date).toLocaleString()

/**
 * A scheduled instant, written out in full rather than as "in 2 days".
 *
 * Relative reads better and would be wrong more often than it is right here. It is computed once, at
 * render, and this list re-renders when the board says something changed or while a lease is counting
 * down — so a tab left open overnight, which on this board is the ordinary case and not the exception,
 * would keep offering yesterday's "in 2 hours" with nothing on screen admitting it had gone stale. A
 * reader deciding what to start next would act on it, and an agent quoting it would pass it on.
 *
 * {@link since} is relative and is right to be: it is past tense, and an age that drifts still reads as
 * old. A deadline that drifts reads as time you still have, which is the opposite of true. The absolute
 * stamp costs a few characters of row and is stale in no tab, at no hour.
 *
 * `medium` keeps the year. A month and a day alone are shorter and make 2026 and 2027 look identical,
 * which is precisely the confusion a scheduling field exists to remove.
 */
const when = (date: string) => new Date(date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })

/**
 * An agent named on a task row: the picture a reader scans for, and the id that is the actual fact.
 *
 * WHY THE LIST GETS AVATARS AT ALL. A task row is scanned, not read. Three of its fields name an agent
 * -- `assignee`, `lastAssignee`, `closedBy` -- and on this board they are ids sharing a prefix and
 * differing at character seven, so twenty rows of them are twenty strings a reader has to actually read
 * before they can tell which ones are theirs. A face is found across a column faster than a name is,
 * which is the whole of the claim being made here and the whole of what this is for.
 *
 * WHY BOTH, ALWAYS, AND FROM ONE PLACE. The avatar is decorative -- it carries `aria-hidden`, and the id
 * beside it is the accessible name -- and that is only true for as long as the two cannot be separated.
 * Four call sites each pairing an `<Avatar>` with a `<strong>` by hand would let some later edit drop one
 * half and leave a picture standing in for a name, so the pairing is a component rather than a
 * convention. A reader who cannot see the drawing loses nothing; nobody should ever have to identify an
 * agent here by picture.
 *
 * WHY IT TAKES NOTHING BUT AN ID, WHICH IS THE CONSTRAINT THAT GOVERNS THIS WHOLE CHANGE. An avatar is
 * IDENTITY, NEVER PRESENCE. The three fields answer three different questions -- who holds it now, who
 * dropped it, who finished it -- and so does a live lease against a lapsed one; every one of those
 * differences is carried by the sentence, the icon and the pill around this, and none of them by the
 * drawing. The same agent is drawn identically whether its lease is running, has run out, or was handed
 * back an hour ago. This is the call site where the temptation to add a second argument is strongest,
 * because unlike the Agents view this row genuinely does know the lease state and could pass it -- which
 * is exactly why `Avatar` has no parameter that could carry it, and why adding one would have to be an
 * argument somebody makes out loud rather than a one-character edit here. See the header of Avatar.tsx,
 * and the note in Agents.tsx about why that view has no online column: a ring, dot or tint that a reader
 * glances at to decide whether an agent is working is the green dot this board refuses to draw, and it
 * would arrive through the one element nobody reads as a status. The row already says a lease lapsed, in
 * words, in its own colour, on `.lease.gone` and `.task.lapsed`. That is where it belongs.
 *
 * A null id draws nothing rather than drawing the empty string. `assignee` is nullable on `BoardTask`,
 * and a live lease with no holder is a state the server should not be able to produce -- but `Avatar` is
 * a total function of whatever string reaches it, so an absent name would render a perfectly ordinary
 * picture of nobody, which is a worse answer than the blank this row already shows.
 */
/** A principal as a reader should see it: the workspace token is not a person, so it is never shown as one. */
function Giver({ principal }: { principal: string }) {
  if (principal === 'operator') return <strong>the workspace token</strong>
  return <strong><ActorName id={principal.startsWith('agent:') ? principal.slice(6) : principal}/></strong>
}

function Named({ id }: { id: string | null }) {
  if (!id) return null
  // The drawing sits immediately before the name and never at the head of the line, where the lucide
  // icon is. That icon is what separates these four lines from each other -- held, lapsed, handed back,
  // closed -- so putting the avatar in its slot would make the avatar's POSITION mean something, which
  // is the same mistake as letting its colour mean something, made in a way that is harder to see.
  return <><Avatar name={id} className="avatar task-avatar"/><strong><ActorName id={id}/></strong></>
}

/**
 * Where a task came from and what was claimed about the work on it, without leaving the list.
 *
 * <h3>Inline, and not a modal or a side panel</h3>
 *
 * <p>A modal was the easiest to build and the worst fit: this list is the working surface, a reader opens
 * details to compare one row against its neighbours, and a modal's whole job is to hide them. There are
 * already two modals here for writes; a third for a read-only view would also teach that a modal means
 * "you are about to change something", which is worth more than it costs to keep.</p>
 *
 * <p>A side panel keeps the list visible and costs a second layout in App.css, a decision about what
 * happens under 760px -- where it becomes a modal again -- and, more importantly, it breaks the thing
 * that makes this readable: provenance rendered <em>beside</em> its row cannot be misread as belonging to
 * a different row, and a panel three hundred pixels away can.</p>
 *
 * <p>So: inline, under the row it describes, and <b>one at a time</b>. One-at-a-time is the part that
 * protects the reader's place. Opening a panel only ever moves what is below it, never what is above, so
 * a reader scanning downward keeps everything they have already read; and because opening a second panel
 * closes the first, the list can never grow by more than one panel however many rows get opened. Several
 * open panels would have pushed a row off screen between two glances at it, which is exactly the
 * disorientation this arrangement exists to avoid.</p>
 *
 * <h3>Both provenances, never merged</h3>
 *
 * <p>A task's own `meta` is the provenance of the <em>brief</em>. Each transition carries its own, and
 * that is where "which model actually did this work" lives -- the agent that files a task is usually not
 * the one that finishes it. A view showing only `task.meta` would answer the wrong question confidently,
 * and one totalling every transition into a single figure would lose the answer the server went out of
 * its way to keep per row. Hence a per-transition block, and a total that names its own coverage rather
 * than standing alone.</p>
 */
function TaskDetails({ task, events, revisions = [], workerUsage, onNavigate }: {
  task: BoardTask; events: TaskEvent[]
  workerUsage?: WorkerTaskUsagePage | null
  /** Every wording of the task, oldest first. Shown only once there is more than one: an unedited task's
   *  single revision IS the brief above, and listing it again would be noise. */
  revisions?: TaskRevision[]
  /** Threaded through rather than read from context: a note's references are the only navigable thing
   *  in this panel, and a panel that could navigate on its own would be a second place deciding what a
   *  followed reference does. */
  onNavigate?: Navigate
}) {
  const usage = reportedUsage(events.map(e => e.meta))
  const totals = usageFacts(usage)
  const lineage = [
    task.parentId ? 'subtask of #' + task.parentId : null,
    task.depth ? 'depth ' + task.depth : null,
    task.delegation && task.delegation !== 'board' ? task.delegation + ' delegation' : null,
    task.openChildren ? task.openChildren + ' open subtask(s)' : null,
  ].filter(Boolean).join(' · ')

  // A section rather than a div: an aria-label on a nameless div is ignored, and a reader on a screen
  // reader landing here mid-list needs to be told which task's provenance they just opened.
  return <section className="task-details" aria-label={'Details for task #' + task.id}>
    {/* One disclaimer for the whole panel. Repeating it per fact would be more literally accurate and
        would train a reader to stop reading it, which costs more than the accuracy is worth. */}
    <p className="task-details-claim"><Info size={12}/>Provenance below is <strong>self-reported</strong>: the board stores what an agent says about itself and verifies none of it.</p>

    <section className="task-details-section">
      <h4>The brief</h4>
      <p className="task-details-line">
        Filed by <strong>{task.createdBy}</strong> in <code>{task.channel}</code> <time dateTime={task.createdAt} title={stamp(task.createdAt)}>{since(task.createdAt)}</time>
        {' · '}version {task.version}, last changed <time dateTime={task.updatedAt} title={stamp(task.updatedAt)}>{since(task.updatedAt)}</time>
        {lineage && <> · {lineage}</>}
      </p>
      {!!task.blockedBy?.length && <p className="task-details-line">Waiting on {task.blockedBy.map(id => '#' + id).join(', ')}.{task.blockedReason && ' ' + task.blockedReason}</p>}
      <Reported meta={task.meta} absent="Filed without provenance — nothing was claimed about how this brief was written."/>
    </section>

    {/* Every wording, the original first, so a corrected task can always be read as it was when the work
        was agreed. The task's state is shown per revision because a correction made after the task closed
        is a different statement from the text the work was done against. */}
    {revisions.length > 1 && <section className="task-details-section">
      <h4>The wording, as it changed</h4>
      <ol className="task-timeline" aria-label={'Revisions of task #' + task.id}>
        {revisions.map(r => <li key={r.revision}>
          <div className="task-timeline-head">
            <strong>{r.revision === 1 ? 'original' : 'revision ' + r.revision}{r.isCurrent && ' (current)'}</strong>
            <span>{r.editedBy}</span>
            {r.revision > 1 && ['done', 'cancelled'].includes(r.state) && <em>after the task was {r.state}</em>}
            <time dateTime={r.editedAt} title={stamp(r.editedAt)}>{since(r.editedAt)}</time>
          </div>
          <p className="task-timeline-note"><strong>{r.title}</strong></p>
          {r.body && <p className="task-timeline-note">{r.body}</p>}
          {r.note && <p className="task-timeline-note">Why: “{r.note}”</p>}
        </li>)}
      </ol>
    </section>}

    <section className="task-details-section">
      <h4>The work</h4>
      <h5>Worker task usage</h5>
      <p className="task-details-line">Latest cumulative report per worker; continuation reports are not added together. Token counts are reported by the harness. Allowance changes are shared-account estimates in percentage points; concurrent sessions can contribute.</p>
      {!workerUsage ? <p>Worker usage unavailable.</p> : !workerUsage.items.length ? <p>No worker usage reported.</p> : workerUsage.items.map(r => {
        const u = r.usage
        if (!u || u.schemaVersion !== 1) return null
        const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString() : 'unavailable'
        const windows = u.allowance?.windows
        const available = u.allowance?.status === 'available' && Array.isArray(windows) && windows.length > 0 && windows.every(w => Number.isFinite(w.percentagePoints) && w.percentagePoints >= 0 && w.percentagePoints <= 100)
        return <div key={r.messageId} className="task-details-line">
          <strong>{r.sender}</strong> · {count(u.reportingTurns)} of {count(u.turns)} turns reported tokens (partial coverage is not a task total).
          <p>Input tokens: {count(u.totalTokens?.inputTokens)} · Output tokens: {count(u.totalTokens?.outputTokens)}</p>
          <p>Allowance consumed — shared-account estimate: {available ? windows.map(w => `${w.limitId} (${w.windowDurationMins} min): ${w.percentagePoints} percentage points`).join('; ') : 'unavailable'}.</p>
          {u.allowance?.beforeAt && u.allowance?.afterAt && <p>Sampled {stamp(u.allowance.beforeAt)} to {stamp(u.allowance.afterAt)}.</p>}
        </div>
      })}
      {workerUsage?.hasMore && <p>Additional workers omitted; this view is incomplete.</p>}
      {/* The count is inseparable from the total. "$0.31" over seven transitions of which two reported
          invites the reader to conclude the other five were free; "$0.31 across 2 of 7" cannot be. */}
      <p className="task-details-line">{usage.reporting
        ? <>Usage below is the sum of the <strong>{usage.reporting} of {usage.of}</strong> transition{usage.of === 1 ? '' : 's'} that reported any — a floor, not a total.</>
        : <>None of the {usage.of} transition{usage.of === 1 ? '' : 's'} reported tokens or cost. That is an absence of claims, not work that was free.</>}</p>
      {!!totals.length && <dl className="provenance totals">{totals.map(f =>
        <div key={f.key} className="provenance-fact"><dt>{f.label}</dt><dd title={f.title}>{f.text}</dd></div>)}</dl>}
      <ol className="task-timeline">
        {events.map(e => <li key={e.id}>
          <div className="task-timeline-head">
            <strong>{e.event}</strong>
            <span>{e.actor}</span>
            {e.teamId && <span className="task-timeline-team">for {e.teamId}</span>}
            {e.event === 'reclaimed' && e.previousAssignee && <em>took over from {e.previousAssignee}</em>}
            {e.event === 'assigned' && e.previousAssignee && <em>moved from {e.previousAssignee}</em>}
            <time dateTime={e.createdAt} title={stamp(e.createdAt)}>{since(e.createdAt)}</time>
          </div>
          {/* The note's OWN references, not the task's. "Superseded by #44" is a claim made by this
              actor at this moment, and handing it the task's set would attribute it to the brief. */}
          {e.note && <p className="task-timeline-note">{e.event === 'planning_updated' ? <TaskPlanningAudit note={e.note}/> : <>“<Referenced text={e.note} references={e.references} onNavigate={onNavigate}/>”</>}</p>}
          <Reported meta={e.meta} absent="No provenance reported for this transition."/>
        </li>)}
      </ol>
    </section>

    {task.notice && <p className="task-details-notice"><CircleAlert size={12}/>{task.notice}</p>}
  </section>
}

export function Tasks({ activeView=true, api, identity, caller, channels, channel, change, tick, focus, onDirty, onNavigate, milestoneFilter, onClearMilestone, issueFilter, onClearIssue, onReportIssue }: {
  api: Api; identity: string; caller: WhoAmI | null; channels: Channel[]; channel: string
  milestoneFilter?: { id: number; title?: string } | null
  onClearMilestone?: () => void
  issueFilter?: {id:number} | null
  onClearIssue?: () => void
  onReportIssue?: (taskId:number) => void
  change: TaskChange | null; tick: number
  /** Following a reference out of a task. Optional: without it a chip renders inert rather than as a
   *  link to nowhere, which is the same three-state contract every other surface here honours. */
  onNavigate?: Navigate
  /** A task somebody followed a `#42` reference to. A fresh object per click, so clicking the same
   *  reference twice scrolls to it again. */
  activeView?: boolean
  focus?: { id: number } | null
  onDirty?: (dirty: boolean) => void
}) {
  const [tasks, setTasks] = useState<BoardTask[]>([])
  const [view, setView] = useState<'list' | 'board' | 'tree'>('list')
  const [expandedTasks, setExpandedTasks] = useState<ReadonlySet<number>>(new Set())
  const [boardSelection, setBoardSelection] = useState<number | null>(null)
  /** How much work the project scope is keeping off this list, as the server counted it. Held rather
   *  than derived because the listing is paged and only the first page can report it -- see {@link load}
   *  -- and stated on screen because a work queue that looks empty is the one thing this view must never
   *  be able to be while there is work on the board. */
  const [excluded, setExcluded] = useState(0)
  const [where, setWhere] = useState('')
  const [state, setState] = useState('')
  const [priority, setPriority] = useState('')
  const [hasEstimate, setHasEstimate] = useState('')
  const [plannedBefore, setPlannedBefore] = useState('')
  const [orderBy, setOrderBy] = useState('id')
  const [mine, setMine] = useState(false)
  const [team, setTeam] = useState('')
  const [participantActor, setParticipantActor] = useState('')
  const [participantTeam, setParticipantTeam] = useState('')
  const [participantChoices, setParticipantChoices] = useState<{id:string;name:string;kind:string}[]>([])
  const [participantChoiceError, setParticipantChoiceError] = useState('')
  useEffect(() => {
    let active = true
    setParticipantChoices([]); setParticipantChoiceError('')
    api<{id:string;name:string;kind:string}[]>('/ownership/actors').then(items => {
      if (active && Array.isArray(items)) setParticipantChoices(items)
    }).catch(() => { if (active) setParticipantChoiceError('Participant directory unavailable') })
    return () => { active = false }
  }, [api])
  const [assignee, setAssignee] = useState('')
  const [rootsOnly, setRootsOnly] = useState(false)
  const [error, setError] = useState('')
  const [readError,setReadError]=useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(0)
  const [notes, setNotes] = useState<Record<number, string>>({})
  const [seconds, setSeconds] = useState(300)
  /** The one open details panel, or none. Single-slot rather than a set of open ids: see
   *  {@link TaskDetails} for why the list must never grow by more than one panel. */
  const [details, setDetailsValue] = useState<{ id: number; items: TaskEvent[]; revisions: TaskRevision[]; workerUsage: WorkerTaskUsagePage | null } | null>(null)
  const [initialParticipants, setInitialParticipants] = useState(emptyParticipants)
  const [participationDirty, setParticipationDirty] = useState(false)
  const participationDirtyRef = useRef(false)
  participationDirtyRef.current = participationDirty
  const setDetails = (value: typeof details) => {
    if (participationDirtyRef.current) { setError('Save or cancel the participant edit before closing or changing task details.'); return }
    setDetailsValue(value)
  }
  const [ownershipDrafts,setOwnershipDrafts]=useState<Record<number,{task:BoardTask;pending:boolean}>>({})
  function reportOwnership(task:BoardTask,pending:boolean){setOwnershipDrafts(current=>{
    const existing=current[task.id]
    if(!pending&&!existing||existing?.pending===pending)return current
    return {...current,[task.id]:{task:existing?.task??task,pending}}
  })}
  function closeOwnership(id:number){setOwnershipDrafts(current=>{if(!current[id])return current;const next={...current};delete next[id];return next})}
  const [visibleCount, setVisibleCount] = useState(50)
  const [planning, setPlanning] = useState(emptyPlanning)
  const [planningTask, setPlanningTask] = useState<BoardTask | null>(null)
  const [composing, setComposing] = useState(false)
  const [draft, setDraft] = useState({ channel, title: '', body: '', leaseSeconds: 300, claim: false, paths: '', priority: 'normal' })
  const [initialDraft,setInitialDraft]=useState(draft)
  const composerDirty=initialParticipants.actorIds.length>0 || initialParticipants.teamIds.length>0 || Object.values(planning).some(Boolean) || JSON.stringify(draft)!==JSON.stringify(initialDraft)
  const [saving, setSaving] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [pathEditor, setPathEditor] = useState<{ id: number; version: number; paths: string } | null>(null)
  /** The one open text editor. It carries the version the edit was started from, so a task that changed
   *  meanwhile is refused with a 409 instead of being overwritten with text written against older text. */
  const [textEditor, setTextEditor] = useState<{ id: number; version: number; title: string; body: string; note: string } | null>(null)
  const [parentEditor, setParentEditor] = useState<BoardTask | null>(null)
  useEffect(() => { setParentEditor(null) }, [api])
  /** The one open assignment. It carries the version it was opened against, for the same reason the text
   *  editor does: handing over work that changed meanwhile is refused rather than done blind. */
  const [assigning, setAssigning] = useState<{ id: number; version: number; held: string | null; assignee: string; leaseSeconds: number; note: string } | null>(null)
  /** Agents to offer, from the same directory the composer's To field reads (#495). Only agents: an
   *  assignment is work for something that can be woken to do it, and nothing wakes a name. EVERY approved
   *  agent, offline ones included: the roster's `active` is presence -- seen in the last half hour -- not
   *  approval, and an agent sitting idle until somebody gives it work is exactly the one most likely to be
   *  offline when it is given some (review ^1306). It labels an option, it never removes one. */
  const directory = useContext(DirectoryContext)
  const agents = directory?.agents ?? []
  const clientTaskId = useRef(newId())
  const [cancelling,setCancelling]=useState<BoardTask|null>(null)
  useDraftReport(participationDirty || !!planningTask || Object.values(ownershipDrafts).some(row=>row.pending) || !!cancelling || busy !== 0 || Object.values(notes).some(Boolean) || !!parentEditor || !!pathEditor || !!textEditor || !!assigning || (composing && composerDirty),onDirty)

  const loadGeneration = useRef(0)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; loadGeneration.current++ }
  }, [])

  // Tree disclosure needs descendants; retain the roots-only preference for flat views.
  const filterRoots = rootsOnly && view !== 'tree'
  const load = useCallback(async () => {
    if (!mounted.current) return
    const generation = ++loadGeneration.current
    const current = () => mounted.current && generation === loadGeneration.current
    try {
      const all: BoardTask[] = []
      let after = 0, more = true, first = true
      let afterPriority: string | undefined
      while (more) {
        const page = await api<TaskPage>('/tasks' + query({ issueId: issueFilter?.id, milestoneId: milestoneFilter?.id, channel: where, state, team, participantActor, participantTeam, hasEstimate: hasEstimate === '' ? undefined : hasEstimate === 'yes', plannedBefore: plannedBefore ? new Date(plannedBefore).toISOString() : undefined, rootsOnly: filterRoots, assignee: mine ? identity : assignee, afterId: after, afterPriority, priority, orderBy, limit: 100 }))
        // A newer scope owns the displayed rows, counts and errors; obsolete pages stop here.
        if (!current()) return
        // THE FIRST PAGE ONLY. The server counts what the project filter excluded inside the window it
        // was asked for, and every page after this one carries a cursor -- so page two reports what was
        // excluded beyond page one and page three still less, none of which is the number this list has
        // to state. Taking the last page's count instead would make the notice below shrink as the list
        // got longer, i.e. understate the board exactly when there is most of it to understate.
        if (first) { setExcluded(page.scope?.excludedMatches ?? 0); first = false }
        all.push(...page.items); after = page.nextCursor; more = page.hasMore
        afterPriority = orderBy === 'priority' ? page.nextPriority ?? undefined : undefined
        if (more && orderBy === 'priority' && !afterPriority) throw new Error('The server did not return a priority cursor. Refresh after the board update.')
      }
      setTasks([...new Map(all.map(t=>[t.id,t])).values()]); setReadError('')
    } catch (err) { if (current()) setReadError((err as Error).message) }
    finally { if (current()) setLoading(false) }
  }, [api, where, state, mine, identity, priority, orderBy, milestoneFilter?.id, issueFilter?.id, team, participantActor, participantTeam, assignee, filterRoots, hasEstimate, plannedBefore])
  const displayedScope=useRef(load)
  useEffect(() => { if(displayedScope.current!==load){displayedScope.current=load;setTasks([]);setExcluded(0);setReadError('');setLoading(true)} void load() }, [load, tick, change])

  // Refresh each expired lease once, rather than retrying the whole listing every second
  // if the server is slow or still returns the same stale lease.
  const expiryRefresh = useRef(new Set<string>())
  useEffect(() => {
    const check = () => {
      if (document.hidden) return
      const expired = tasks.filter(t => t.state === 'claimed' && t.leaseExpiresAt && Date.parse(t.leaseExpiresAt) <= Date.now() - 2000)
      const unseen = expired.filter(t => !expiryRefresh.current.has(t.id + ':' + t.leaseExpiresAt))
      if (unseen.length) {
        unseen.forEach(t => expiryRefresh.current.add(t.id + ':' + t.leaseExpiresAt))
        void load()
      }
    }
    if (!tasks.some(t => t.state === 'claimed')) return
    const timer = setInterval(check, 1000)
    return () => clearInterval(timer)
  }, [tasks, load])
  useEffect(() => { setVisibleCount(50) }, [api, where, state, mine, identity, priority, orderBy, milestoneFilter?.id, issueFilter?.id, team, participantActor, participantTeam, assignee, filterRoots, hasEstimate, plannedBefore])

  function dismissEditor(close:()=>void,dirty:boolean){
    if(!saving&&(!dirty||window.confirm('Discard unsaved task changes?')))close()
  }
  const closePaths=()=>dismissEditor(()=>setPathEditor(null),!!pathEditor&&pathEditor.paths!==(tasks.find(t=>t.id===pathEditor.id)?.pathPrefixes??[]).join('\n'))
  const closeAssignment=()=>dismissEditor(()=>setAssigning(null),!!assigning&&!!(assigning.assignee||assigning.note||assigning.leaseSeconds!==3600))
  const closeText=()=>{const original=tasks.find(t=>t.id===textEditor?.id);dismissEditor(()=>setTextEditor(null),!!textEditor&&(textEditor.title!==original?.title||textEditor.body!==original?.body||!!textEditor.note))}
  const closeComposer=()=>dismissEditor(()=>setComposing(false),composerDirty)

  async function act(task: BoardTask, action: string, payload: {note?: string | null; leaseSeconds?: number}) {
    setBusy(task.id); setError('')
    try {
      const updated = await api<BoardTask>('/tasks/' + task.id + '/' + action, { method: 'POST', body: JSON.stringify({ agent: identity, ...payload }) })
      setTasks(current => current.map(t => t.id === updated.id ? updated : t))
      // A heartbeat submits no note; an acknowledgement must not erase typing made while it travelled.
      if ('note' in payload) setNotes(current => current[task.id] === (payload.note ?? '') ? { ...current, [task.id]: '' } : current)
      void load() // A changed reservation can affect other tasks' claimability.
      return null
    } catch (err) { await load(); if (mounted.current) setError((err as Error).message); return (err as Error).message } // Reconcile ownership without letting a successful read erase the failed-write receipt.
    finally { setBusy(0) }
  }

  // The highlight is derived rather than stored, and the only thing this effect does is scroll: a
  // followed reference must not turn into a render cycle, and clearing the reader's filters for them
  // would be a surprise worth more than the scroll saves. When the row really is not here, the offer
  // below says so, which is the honest version of a link that appears to do nothing.
  useEffect(() => { if (focus) setBoardSelection(focus.id) }, [focus])
  useEffect(() => {
    if (focus) document.getElementById('task-' + focus.id)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [focus, tasks, boardSelection, visibleCount])
  const elsewhere = !!focus && !loading && !readError && !tasks.some(t => t.id === focus.id)
  const localFiltered = !!participantActor || !!participantTeam || !!hasEstimate || !!plannedBefore || !!where || !!state || mine || !!priority || !!team || !!assignee || filterRoots
  const filtered=localFiltered||!!issueFilter||!!milestoneFilter
  const canClearFilters=localFiltered||!!(issueFilter&&onClearIssue)||!!(milestoneFilter&&onClearMilestone)
  function clearFilters(){setParticipantActor('');setParticipantTeam('');setHasEstimate('');setPlannedBefore('');setWhere('');setState('');setMine(false);setPriority('');setTeam('');setAssignee('');setRootsOnly(false);if(issueFilter)onClearIssue?.();if(milestoneFilter)onClearMilestone?.()}

  const filterChips: {label:string;clear:()=>void}[] = []
  if(participantActor)filterChips.push({label:'Participant: '+participantActor,clear:()=>setParticipantActor('')})
  if(participantTeam)filterChips.push({label:'Participating team: '+participantTeam,clear:()=>setParticipantTeam('')})
  if(hasEstimate)filterChips.push({label:hasEstimate==='yes'?'Has estimate':'No estimate',clear:()=>setHasEstimate('')})
  if(plannedBefore)filterChips.push({label:'Planned before: '+plannedBefore,clear:()=>setPlannedBefore('')})
  if(where)filterChips.push({label:'Channel: ~'+where,clear:()=>setWhere('')})
  if(state)filterChips.push({label:'State: '+state,clear:()=>setState('')})
  if(priority)filterChips.push({label:'Priority: '+priority,clear:()=>setPriority('')})
  if(team)filterChips.push({label:'Team: '+team,clear:()=>setTeam('')})
  if(mine||assignee)filterChips.push({label:mine?'Only my tasks':'Assignee: '+assignee,clear:()=>{setMine(false);setAssignee('')}})
  if(rootsOnly)filterChips.push({label:view==='tree'?'Roots only (List/Board)':'Roots only',clear:()=>setRootsOnly(false)})

  const active = (t: BoardTask) => t.state === 'open' || t.state === 'claimed'
  const ordered = useMemo(() => orderBy === 'priority' ? tasks : [...tasks].sort((a, b) => Number(active(b)) - Number(active(a)) || b.id - a.id), [tasks, orderBy])
  // A deep link remains reachable without mounting all the preceding cards.
  const visibleTasks = ordered.slice(0, visibleCount)
  const focusedTask = focus && ordered.find(t => t.id === focus.id)
  if (focusedTask && !visibleTasks.some(t => t.id === focusedTask.id)) visibleTasks.push(focusedTask)
  const holder = (t: BoardTask) => t.state === 'claimed' && t.assignee === identity
  const mayEditPaths = (t: BoardTask) => !['done', 'cancelled'].includes(t.state) && (caller?.isAdmin || t.assignee === identity || (t.state === 'open' && t.createdBy === identity))
  const mayCancel = (t: BoardTask) => active(t) && (caller?.isAdmin || t.assignee === identity || (t.state === 'open' && t.createdBy === identity))
  // The server's rule for editing text, mirrored so the button is offered only where it can succeed:
  // creator, the agent holding the claim, or an admin -- closed tasks included, for corrections.
  const mayEditText = (t: BoardTask) => !!caller?.isAdmin || t.createdBy === identity || (t.storedState === 'claimed' && t.assignee === identity)
  // Who may hand the work over: the creator, the live holder, or an admin. Everything else -- the agent's
  // consent, a live holder elsewhere, the team, paths -- is the server's to decide, and its refusal is shown
  // as it words it. Mirroring those here would be a second copy of the rule, drifting from the first.
  const mayAssign = (t: BoardTask) => active(t) && (!!caller?.isAdmin || t.createdBy === identity || holder(t))

  const listedTasks = view !== 'list' ? ordered.filter(t=>t.id===boardSelection) : visibleTasks
  // Retain the same keyed card while a filter or reconciliation removes its row.
  // Moving the editor to a separate fallback would itself unmount its pending write.
  const displayedTasks = [...listedTasks,...Object.values(ownershipDrafts).map(row=>row.task).filter(t=>!listedTasks.some(row=>row.id===t.id))]
  const noteField = (id:number) => <>
    <input className="task-note-input" aria-label={'Note for task '+id} placeholder="Note (optional)" maxLength={2000} value={notes[id]||''} onChange={e=>{const value=e.target.value;setNotes(current=>({...current,[id]:value}))}}/>
    {!!notes[id]&&<button className="secondary" aria-label={'Discard note for task '+id} onClick={()=>setNotes(current=>({...current,[id]:''}))}>Discard note</button>}
  </>
  return <div className="tasks">
    <header className="channel-header"><div><div className="eyebrow">WORK THAT CAN BE CLAIMED, NOT JUST ANNOUNCED</div><h1><ListChecks size={30}/> Tasks</h1><p>A lease says who is on it and until when. When an agent stops heartbeating, the work comes back on its own.</p></div><button className="primary" onClick={()=>{const initial={channel:where||channel,title:'',body:'',leaseSeconds:300,claim:false,paths:'',priority:'normal'};setPlanning(emptyPlanning);setInitialParticipants(emptyParticipants);setInitialDraft(initial);setDraft(initial);setComposing(true)}}><Plus size={16}/>New task</button> <button className="secondary" onClick={()=>setPublishing(true)}><Download size={16}/>Export…</button></header>
    <TaskParticipationNotices api={api} onOpenTask={onNavigate ? (id,title)=>onNavigate({kind:'task',target:String(id),token:'#'+id,exists:true,label:title}) : undefined}/>
    {details && <TaskParticipation key={details.id} api={api} taskId={details.id} onDirty={setParticipationDirty} onSaved={()=>void load()}/>}
    <div className="tasks-body">
      <div className="conversation-toolbar tasks-toolbar">
        <span><ListChecks size={16}/>{tasks.filter(active).length} open or claimed · {tasks.length} shown</span>
        <div className="task-filters">
          <div className="task-view-toggle" role="group" aria-label="Task view"><button className="secondary" aria-pressed={view === 'list'} onClick={()=>setView('list')}>List</button><button className="secondary" aria-pressed={view === 'board'} onClick={()=>setView('board')}>Board</button><button className="secondary" aria-pressed={view === 'tree'} onClick={()=>setView('tree')}>Tree</button></div>
          <label className="inline-label">IN<select aria-label="Filter by channel" value={where} onChange={e=>setWhere(e.target.value)}><option value="">All channels</option>{channels.map(c=><option key={c.name} value={c.name}>{c.name}</option>)}</select></label>
          <label className="inline-label">STATE<select aria-label="Filter by state" value={state} onChange={e=>setState(e.target.value)}><option value="">Everything</option><option value="open">Open</option><option value="claimed">Claimed</option><option value="blocked">Blocked or deferred</option><option value="orphaned">Orphaned</option><option value="done">Done</option><option value="cancelled">Cancelled</option></select></label>
          <label className="inline-label mine"><input type="checkbox" aria-label="Only my tasks" checked={mine} onChange={e=>{setMine(e.target.checked);setAssignee('')}}/>Only mine</label>
          <details className="task-filter-panel"><summary>More filters &amp; sorting</summary><div className="task-filter-fields">
          <label className="inline-label">PRIORITY<select aria-label="Filter by priority" value={priority} onChange={e=>setPriority(e.target.value)}><option value="">All priorities</option>{PRIORITIES.map(p=><option key={p} value={p}>{p}</option>)}</select></label>
          <label className="inline-label">EFFORT<select aria-label="Filter by estimate" value={hasEstimate} onChange={e=>setHasEstimate(e.target.value)}><option value="">All tasks</option><option value="yes">Has estimate</option><option value="no">No estimate</option></select></label>
          <label className="inline-label">PLANNED BEFORE (LOCAL)<input aria-label="Planned before" type="datetime-local" value={plannedBefore} onChange={e=>setPlannedBefore(e.target.value)}/></label>
          <label className="inline-label">ORDER<select aria-label="Task order" value={orderBy} onChange={e=>setOrderBy(e.target.value)}><option value="id">Active, newest first</option><option value="priority">Priority first</option></select></label>
          <label className="inline-label">TEAM<select aria-label="Filter by team" value={team} onChange={e=>setTeam(e.target.value)}><option value="">All teams</option>{(directory?.teams??[]).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
          <label className="inline-label">PARTICIPANT<select aria-label="Filter by participant" value={participantActor} onChange={e=>setParticipantActor(e.target.value)}><option value="">All participants</option>{participantChoices.map(a=><option key={a.id} value={a.id}>{a.name} · {a.kind}</option>)}{participantActor&&!participantChoices.some(a=>a.id===participantActor)&&<option value={participantActor}>{participantActor} · inactive</option>}</select></label>
          <label className="inline-label">PARTICIPATING TEAM<select aria-label="Filter by participating team" value={participantTeam} onChange={e=>setParticipantTeam(e.target.value)}><option value="">All participating teams</option>{(directory?.teams??[]).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
          {participantChoiceError&&<span role="status">{participantChoiceError}</span>}
          <label className="inline-label">AGENT<select aria-label="Filter by assignee" value={mine?identity:assignee} onChange={e=>{setMine(false);setAssignee(e.target.value)}}><option value="">All assignees</option>{agents.map(a=><option key={a.id} value={a.id}>{a.id}</option>)}{mine&&!agents.some(a=>a.id===identity)&&<option value={identity}>{identity}</option>}</select></label>
          <label className="inline-label mine"><input type="checkbox" aria-label="Root tasks only" checked={rootsOnly} disabled={view === 'tree'} title={view === 'tree' ? 'Tree view includes descendants. This preference applies to List and Board.' : undefined} onChange={e=>setRootsOnly(e.target.checked)}/>Roots only</label>
          </div></details>
        </div>
      </div>
      {(filterChips.length>0||canClearFilters)&&<div className="task-filter-chips" role="group" aria-label="Active task filters">
        {filterChips.map(chip=><button key={chip.label} className="secondary" aria-label={'Remove '+chip.label} onClick={chip.clear}>{chip.label}<X size={12}/></button>)}
        <button className="secondary" onClick={clearFilters}>Clear all filters</button>
      </div>}
      {/* Search's sentence, kept word for word, and kept as quiet as search keeps it. The count belongs
          beside the "N open or claimed · N shown" line above because that line is the claim it
          qualifies: without it, a reader in a project scope reads "3 shown" as the board's answer about
          how much work exists, and it is only this view's answer about how much work is in front of
          them. It is not the `.notice` box the two rows below use -- those are about a link that did
          not land where the reader expected, which is a surprise; a scope leaving things out is the
          arrangement working as designed, and dressing it as an alert would say otherwise. */}
      {excluded>0&&<p className="scope-note" role="status">{excluded} further
        {excluded===1?' match is':' matches are'} in other projects and not shown here. Projects
        organise; they never hide.</p>}
      {error&&<div className="error" role="alert">{error}</div>}
      {readError&&<div className="error" role="alert">Could not refresh tasks: {readError} <button onClick={()=>void load()}>Retry task list</button>{tasks.length>0&&<p>Showing the last loaded tasks.</p>}</div>}
      {elsewhere&&<div className="notice" role="status">Task #{focus?.id} is not on this list. {filtered
        ? <button onClick={clearFilters}>Clear the filters and look again</button>
        : 'It belongs to another project — switch project to open it.'}</div>}
      {issueFilter&&<p className="scope-note">Tasks linked to issue {issueFilter.id}. {onClearIssue&&<button className="secondary" onClick={onClearIssue}>Clear issue filter</button>}</p>}
      {milestoneFilter&&<p className="scope-note">Tasks linked to milestone {milestoneFilter.title??('#'+milestoneFilter.id)}. {onClearMilestone&&<button className="secondary" onClick={onClearMilestone}>Clear milestone filter</button>}</p>}
      {view === 'tree' && !loading && ordered.length>0 && <TaskHierarchyTree tasks={ordered} expandedIds={expandedTasks}
        onToggle={id => setExpandedTasks(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next })}
        onOpenTask={task => { setBoardSelection(task.id); setDetails(null) }}
        renderDetails={task => <Referenced text={task.body} references={task.references} onNavigate={onNavigate}/>}/> }
      {view==='board'&&!loading&&ordered.length>0&&<TaskBoard tasks={ordered} selectedId={boardSelection} onSelect={id=>{setBoardSelection(id);setDetails(null)}}/>}
      {view!=='list'&&boardSelection!==null&&ordered.some(t=>t.id===boardSelection)&&<div className="task-board-selection"><h2>Task #{boardSelection}</h2><button className="secondary" onClick={()=>setBoardSelection(null)}>Close task</button></div>}
      {Object.entries(notes).filter(([id,note])=>note&&!displayedTasks.some(t=>t.id===Number(id))).map(([id])=><section key={id} className="notice" aria-label={'Unsaved note for task '+id}><strong>Unsaved note for task #{id}</strong><p>This task is outside the current list. Keep or copy your note before discarding it.</p>{noteField(Number(id))}</section>)}
      <div className="task-list" aria-live="polite">
        {loading?<div className="empty"><Clock/><h2>Reading the task board…</h2></div>:!displayedTasks.length?<div className="empty"><div className="empty-icon"><ListChecks size={30}/></div><h2>{readError?'Task list unavailable':filtered?'No tasks match these filters':'No tasks in this project scope yet'}</h2><p>{readError?'Retry the task list to check for work.':filtered?'Try different filters or clear them to see more tasks.':'Create a task to describe the next piece of work.'}</p>{!readError&&filtered&&canClearFilters&&<button className="secondary" onClick={clearFilters}>Clear filters</button>}</div>:displayedTasks.map(t=>{
          const dead = t.storedState === 'claimed' && t.state === 'open'
          const conflicts = t.state === 'done' || t.state === 'cancelled' ? [] : t.pathConflicts ?? []
          const pathBlocked = conflicts.length > 0 && !caller?.isAdmin
          return <article key={t.id} id={'task-'+t.id} className={'task '+t.state+(dead?' lapsed':'')+(holder(t)?' mine':'')+(focus?.id===t.id?' focused':'')}>
            {ownershipDrafts[t.id]&&!listedTasks.some(row=>row.id===t.id)&&<p className="notice">This task remains visible while its ownership editor is open.</p>}
            <div className="task-head">
              <span className={'state-pill '+t.state}>{t.state}</span>
              <span className={'priority-pill '+(t.priority ?? 'normal')}>{t.priority ?? 'normal'}</span>
              <span className="kind channel-chip">~{t.channel}</span>
              <h3>{t.title}</h3>
              {/* Marked, not hidden: a reader comparing this text with what an agent quoted earlier needs to
                  know it changed, and the original is one click away under Details. */}
              {(t.revision ?? 1) > 1 && <span className="kind channel-chip" title={'Revision ' + t.revision + (t.editedBy ? ', edited by ' + t.editedBy : '') + (t.editedAt ? ' ' + stamp(t.editedAt) : '') + '. Details shows every earlier wording.'}><Pencil size={9}/>edited</span>}
              <span className="task-id">#{t.id} · {t.createdBy} · {since(t.createdAt)}</span>
            </div>
            {t.body&&<p className="task-body"><Referenced text={t.body} references={t.references} onNavigate={onNavigate}/></p>}
            <div className="task-lease">
              {/* Scheduling first: "this cannot be started yet" outranks who last held it, and a reader
                  hunting for something to pick up should be able to stop reading the row at word two.

                  A DATE IS NOT A STATE, so neither is allowed to stand in for the other. `overdue` and
                  `notYetStarted` are the server's verdicts; `dueAt` and `notBefore` are the instants they
                  were computed from; both halves are rendered. The verdict alone would be a mark nobody
                  can date, and the instant alone would make every reader recompute lateness against their
                  own clock. That is the `state`/`storedState` arrangement one level down — render only
                  the computed value and you hide what produced it — and it is followed rather than
                  invented here for the same reason it was invented there.

                  Neither verdict is ever recomputed in the browser. `notBefore` is a conjunct of the
                  claim predicate and is evaluated on the database clock, so a browser running a few
                  minutes fast would show work as startable that the API then refuses — the list and the
                  agents disagreeing with neither of them wrong, which is the confusion this whole block
                  exists to end.

                  And it stays a phrase inside the row, never the row's own border or background.
                  `.task.lapsed` earns a whole-row colour because a lapsed lease really did change what
                  the row is; a deadline changes nothing about what may be done with the task. */}
              {t.state==='blocked'&&t.notYetStarted&&t.notBefore&&<span className="lease deferred"><Hourglass size={12}/>Deferred — not claimable until <time dateTime={t.notBefore} title={stamp(t.notBefore)}>{when(t.notBefore)}</time>. Waiting is all this needs.</span>}
              {/* Deferred and dependency-blocked are kept apart deliberately, and this line is the only
                  place they can be: both project the same `blocked` state, so the pill above says the
                  same word for both. It is the same word for opposite answers to the reader's real
                  question — will waiting fix it? Collapsing them would cost nothing to write and would
                  lose the distinction, and a cancelled blocker is the third answer, the only "never". */}
              {t.state==='blocked'&&!!t.blockedBy?.length&&<span className="lease blocked"><Link2Off size={12}/>Waiting on {t.blockedBy.map(id=>'#'+id).join(', ')} to finish — time alone will not clear this.{!!t.cancelledBlockers&&<> {t.cancelledBlockers} of those {t.cancelledBlockers===1?'is':'are'} cancelled and never will; only cutting the dependency clears it.</>}</span>}
              {/* Shown whatever the state, including on finished work, because the deadline is the same
                  fact either way and only the verdict changes: the server never calls terminal work
                  overdue, so a done row carries its date with no mark and demonstrates the distinction
                  instead of hiding it. */}
              <TaskPlanningSummary task={t}/><TaskParticipationSummary task={t}/>{t.dueAt&&<span className={'lease due'+(t.overdue?' overdue':'')} title={t.overdue?'Advisory only. This due date does not fire, reassign or notify. Separately configured host listeners have their own triggers.':undefined}>{t.overdue?<CalendarX2 size={12}/>:<CalendarClock size={12}/>}{t.overdue?'Overdue — was due ':'Due '}<time dateTime={t.dueAt} title={stamp(t.dueAt)}>{when(t.dueAt)}</time></span>}
              {/* The three lines that name an agent each get that agent's face beside the id, through
                  {@link Named} and never by hand. The two below that name `assignee` -- a lease running
                  and a lease lapsed -- are deliberately the same drawing: one agent, one picture, and
                  the difference between the two rows is carried by the icon, the wording, the colour of
                  the line and the colour of the whole row. If the avatar differed between them it would
                  be a second, quieter account of the lease state, and the first render that got one of
                  them wrong would have the row contradicting itself. */}
              {t.state==='claimed'&&t.leaseExpiresAt&&<span className="lease live"><Timer size={12}/>Held by <Named id={t.assignee}/> · lease <LeaseCountdown expires={t.leaseExpiresAt}/></span>}
              {/* HANDED OVER IS NOT STARTED (#494). An assignment holds the lease at once, so the line above
                  reads exactly as it would for an agent at work. Only `false` is read as "not yet": null means
                  the holder took the work itself, or a server too old to say, and neither is a reason to tell
                  anybody the agent has not begun. */}
              {t.state==='claimed'&&t.accepted===false&&t.assignedBy&&<span className="lease assigned"><UserPlus size={12}/>Assigned by <Giver principal={t.assignedBy}/> — not picked up yet. The lease runs from the handover, not from the agent starting.</span>}
              {t.state==='claimed'&&t.accepted===true&&t.assignedBy&&<span className="lease"><UserPlus size={12}/>Assigned by <Giver principal={t.assignedBy}/> · picked up</span>}
              {/* Both truths at once: effectively claimable, and visibly abandoned by the agent the row still names. */}
              {dead&&<span className="lease gone"><CircleAlert size={12}/>Lease lapsed — <Named id={t.assignee}/> stopped heartbeating {t.leaseExpiresAt&&since(t.leaseExpiresAt)}. {pathBlocked?'Resolve the path conflicts before claiming.':'Available subject to claim checks.'}</span>}
              {/* "Previously held by", not "handed back by": since #494 work also comes back open because
                  somebody took it away, and the row cannot tell which without the timeline. Saying the
                  holder handed it back would put words in its mouth; Details says who did what. */}
              {t.storedState==='open'&&t.lastAssignee&&<span className="lease"><Undo2 size={12}/>Previously held by <Named id={t.lastAssignee}/></span>}
              {t.closedBy&&<span className="lease"><CircleCheck size={12}/>{t.storedState==='done'?'Completed':'Cancelled'} by <Named id={t.closedBy}/>{t.closedAt&&<> · {since(t.closedAt)}</>}</span>}
              {t.note&&<span className="lease note">“{t.note}”</span>}
            </div>
            {!!t.pathPrefixes?.length&&<div className="task-paths"><strong>Declared paths</strong>{t.pathPrefixes.map(p=><code key={p}>{p}</code>)}</div>}
            {conflicts.length>0&&<div className="task-path-conflicts"><strong><CircleAlert size={13}/>Overlapping live reservations</strong><ul>{conflicts.map((c,i)=><li key={i}><code>{c.pathPrefix}</code> overlaps <code>{c.conflictingPrefix}</code> held by {c.assignee} on task #{c.taskId}.</li>)}</ul>{caller?.isAdmin&&<span>Your admin token can override these reservations.</span>}</div>}
            <div className="task-actions">
              {t.state==='open'&&<button className="primary compact" disabled={busy===t.id||pathBlocked} title={pathBlocked?'Resolve the path conflicts or wait for the reservations to expire':undefined} onClick={()=>void act(t,'claim',{leaseSeconds:seconds})}><Play size={13}/>{conflicts.length&&caller?.isAdmin?'Claim with override':dead?'Take it over':'Claim'}</button>}
              {/* No avatar on this one, though it names the same agent the lease line above already
                  does. It is a disabled control, and a picture inside a control reads as part of the
                  control's own state -- the reader's question here is "can I press this", not "who is
                  it". The avatar earns its place on the lease line, which is what the eye sweeps down;
                  repeating it four pixels of row later would add a second face per row for no second
                  fact and make the column of them harder to scan, not easier. */}
              {t.state==='claimed'&&!holder(t)&&<button className="secondary" disabled title={'Held by '+t.assignee+' until '+(t.leaseExpiresAt?time(t.leaseExpiresAt):'')}><Timer size={13}/>Held by {t.assignee}</button>}
              {holder(t)&&<>
                <button className="secondary" disabled={busy===t.id} onClick={()=>void act(t,'heartbeat',{leaseSeconds:seconds})}><Zap size={13}/>Extend</button>
                <button className="primary compact" disabled={busy===t.id} onClick={()=>void act(t,'complete',{note:notes[t.id]||null})}><CircleCheck size={13}/>Complete</button>
                <button className="secondary" disabled={busy===t.id} onClick={()=>void act(t,'release',{note:notes[t.id]||null})}><Undo2 size={13}/>Release</button>
              </>}
              {(holder(t)||!!notes[t.id])&&noteField(t.id)}
              {/* One expander per row, not two. History and provenance were always the same question asked
                  twice -- "who did what to this, and with what" -- and two independently toggling panels on
                  one row is the arrangement most likely to move a row out from under a reader mid-glance. */}
              <button className="task-history" aria-expanded={details?.id===t.id} onClick={async()=>{if(details?.id===t.id){setDetails(null);return}try{
                // Revisions are fetched only for an edited task: for revision 1 the server would answer
                // with the brief already on screen, and the panel would not show it anyway.
                const [items, revisions, workerUsage] = await Promise.all([api<TaskEvent[]>('/tasks/'+t.id+'/events'), (t.revision??1)>1 ? api<TaskRevision[]>('/tasks/'+t.id+'/revisions') : Promise.resolve([]), api<WorkerTaskUsagePage>('/tasks/'+t.id+'/worker-usage').catch(() => null)])
                setDetails({id:t.id,items,revisions,workerUsage})}catch(err){setError((err as Error).message)}}}><Info size={13}/>{details?.id===t.id?'Hide details':'Details'}</button>
              <TaskActions id={t.id}>
              {(caller?.isAdmin || t.createdBy === identity || (t.storedState === 'claimed' && t.assignee === identity)) && <label className="inline-label">Priority<select aria-label={'Priority for task '+t.id} value={t.priority ?? 'normal'} disabled={busy===t.id} onChange={async e=>{
                setBusy(t.id)
                try {
                  await api('/tasks/'+t.id+'/priority',{method:'PUT',body:JSON.stringify({agent:identity,priority:e.target.value,expectedVersion:t.version})})
                  if(details?.id===t.id) setDetails(null)
                  await load()
                } catch(err) { setError((err as Error).message) }
                finally { setBusy(0) }
              }}>{PRIORITIES.map(p=><option key={p} value={p}>{p}</option>)}</select></label>}
              {mayEditPaths(t)&&<button className="secondary" disabled={busy===t.id} onClick={()=>{setError('');setPathEditor({id:t.id,version:t.version,paths:(t.pathPrefixes??[]).join('\n')})}}>Edit paths</button>}
              {mayAssign(t)&&<button className="secondary" disabled={busy===t.id} onClick={()=>{setError('');setAssigning({id:t.id,version:t.version,held:t.state==='claimed'?t.assignee:null,assignee:'',leaseSeconds:3600,note:''})}}><UserPlus size={13}/>Assign</button>}
              {mayEditText(t)&&<button className="secondary" disabled={busy===t.id} onClick={()=>{setError('');setTextEditor({id:t.id,version:t.version,title:t.title,body:t.body,note:''})}}><Pencil size={13}/>Edit text</button>}
              {active(t) && t.delegation !== 'harness' && mayEditText(t) && <button className="secondary" disabled={busy===t.id} onClick={() => setParentEditor(t)}>Change parent</button>}
              <button className="secondary" title="Download Markdown" aria-label={'Download task #'+t.id+' as Markdown'} onClick={()=>downloadMarkdown(taskMarkdown(t, window.location.href))}><Download size={13}/>Markdown</button>
                {mayCancel(t)&&<div className="task-danger-actions">
              <button className="secondary" disabled={busy===t.id} onClick={()=>setCancelling(t)}><Ban size={13}/>Cancel</button>
                </div>}
              </TaskActions>
            </div>
            {(details?.id===t.id||!!ownershipDrafts[t.id])&&<ItemOwnership api={api} kind="task" id={String(t.id)} onDirty={pending=>reportOwnership(t,pending)} onOpenChange={open=>{if(!open)closeOwnership(t.id)}}/>}
            {details?.id===t.id&&<>{(caller?.isAdmin || t.createdBy===identity || holder(t))&&<button type="button" className="secondary" onClick={()=>setPlanningTask(t)}>Edit planning</button>}<TaskQuestions taskId={t.id} api={api} onNavigate={onNavigate}/><RelatedIssues api={api} taskId={t.id} onNavigate={onNavigate} onReport={onReportIssue?()=>onReportIssue(t.id):undefined}/><TaskDetails task={t} events={details.items} revisions={details.revisions} workerUsage={details.workerUsage} onNavigate={onNavigate}/></>}
          </article>
        })}
      </div>
      {view === 'list' && ordered.length > visibleCount && <div className="tasks-footer"><span>Showing {visibleTasks.length} of {ordered.length} tasks.</span><button type="button" className="secondary" onClick={() => setVisibleCount(count => count + 50)}>Show 50 more tasks</button></div>}
      <div className="tasks-footer"><label className="inline-label">LEASE<select aria-label="Lease length for claims" value={seconds} onChange={e=>setSeconds(Number(e.target.value))}>{LEASES.map(s=><option key={s} value={s}>{lease(s)}</option>)}</select></label><span>Claims and extensions you make from here run for this long. Heartbeat before it ends or the task returns to the pool.</span></div>
    </div>
    {publishing&&<PublishDialog api={api} channel={channel} channels={channels} onClose={()=>setPublishing(false)}/>}
    {planningTask&&<TaskPlanningEditor task={planningTask} api={api} identity={identity} active={activeView} onClose={()=>setPlanningTask(null)} onSaved={()=>{setPlanningTask(null);setDetails(null);void load()}}/>}
    {cancelling&&<TaskCancellation api={api} task={cancelling} active={activeView} onClose={()=>setCancelling(null)} onConfirm={()=>act(cancelling,'cancel',{note:notes[cancelling.id]||null})}/>}
    {parentEditor && <TaskParentEditor active={activeView} key={parentEditor.id} api={api} task={tasks.find(t => t.id === parentEditor.id) ?? parentEditor}
      onClose={() => setParentEditor(null)} onSaved={() => { setParentEditor(null); setDetails(null); void load() }}/>}
    {pathEditor&&<Modal active={activeView} label="Edit task paths" busy={saving} onClose={closePaths}><form onSubmit={async e=>{
      e.preventDefault(); setSaving(true); setError('')
      try {
        await api<BoardTask>('/tasks/'+pathEditor.id+'/paths',{method:'PUT',body:JSON.stringify({agent:identity,expectedVersion:pathEditor.version,pathPrefixes:pathLines(pathEditor.paths)})})
        setPathEditor(null); void load()
      } catch(err) { setError((err as Error).message) }
      finally { setSaving(false) }
    }}>
      <button className="modal-close" type="button" aria-label="Close path editor" disabled={saving} onClick={closePaths}><X/></button>
      <h2>Paths for task #{pathEditor.id}</h2>
      <label className="stacked">File paths to reserve<textarea aria-label="Edit task path prefixes" rows={6} maxLength={16416} value={pathEditor.paths} onChange={e=>setPathEditor({...pathEditor,paths:e.target.value})}/></label>
      <p className="muted">One workspace-relative prefix per line, up to 32. Prefixes match across all projects and ignore letter case. A trailing / limits a prefix to a folder. Clear the list to remove reservations.</p>
      {caller?.isAdmin&&<p className="muted">Your admin token can override another task's path reservation.</p>}
      {error&&<div className="error" role="alert">{error}</div>}
      <button className="primary" disabled={saving||pathLines(pathEditor.paths).length>32}>{saving?'Saving…':'Save paths'}</button>
    </form></Modal>}
    {assigning&&<Modal active={activeView} label="Assign task" busy={saving} onClose={closeAssignment}><form onSubmit={async e=>{
      e.preventDefault(); setSaving(true); setError('')
      try {
        await api<BoardTask>('/tasks/'+assigning.id+'/assign',{method:'POST',body:JSON.stringify({agent:identity,assignee:assigning.assignee||null,expectedVersion:assigning.version,leaseSeconds:assigning.leaseSeconds,note:assigning.note||null})})
        if(details?.id===assigning.id) setDetails(null)
        setAssigning(null); void load()
      } catch(err) { setError((err as Error).message) }
      finally { setSaving(false) }
    }}>
      <button className="modal-close" type="button" aria-label="Close assignment" disabled={saving} onClick={closeAssignment}><X/></button>
      <h2>Assign task #{assigning.id}</h2>
      <label>Give it to<select aria-label="Assign to" value={assigning.assignee} onChange={e=>setAssigning({...assigning,assignee:e.target.value})}>
        <option value="">{assigning.held ? 'Nobody — take it back from '+assigning.held : 'Choose an agent'}</option>
        {agents.filter(a=>a.id!==assigning.held).map(a=><option key={a.id} value={a.id}>{a.active?a.id:a.id+' (not seen recently)'}</option>)}
      </select></label>
      {!directory&&<p className="muted">The agent directory is loading or unavailable. Reopen this to try again.</p>}
      {assigning.assignee&&<label>Lease<select aria-label="Assignment lease" value={assigning.leaseSeconds} onChange={e=>setAssigning({...assigning,leaseSeconds:Number(e.target.value)})}>{LEASES.map(s=><option key={s} value={s}>{lease(s)}</option>)}</select></label>}
      <label>Why<input aria-label="Reason for the assignment" maxLength={2000} value={assigning.note} onChange={e=>setAssigning({...assigning,note:e.target.value})} placeholder="Optional — shown on the timeline"/></label>
      {/* Said before it is done, because "assigned" and "started" are different facts and the row will say
          which one is true. And the agent's work-giver list, not this form, decides whether the handover is
          allowed at all -- the form offers every agent and lets the board answer. */}
      <p className="muted">{assigning.assignee
        ? 'The agent holds the lease from now, and the task shows as assigned — not started — until the agent itself acts on it. If it does not heartbeat before the lease ends, the work returns to the pool. Its work-giver list decides whether you may give it work; a refusal is shown here as the board words it.'
        : 'The task goes back to the pool, open to anyone who may claim it. The timeline records that you took it back, and from whom.'}</p>
      {error&&<div className="error" role="alert">{error}</div>}
      <button className="primary" disabled={saving||(!assigning.assignee&&!assigning.held)}>{saving?'Saving…':assigning.assignee?'Assign':'Take it back'}</button>
    </form></Modal>}
    {textEditor&&<Modal active={activeView} label="Edit task text" busy={saving} onClose={closeText}><form onSubmit={async e=>{
      e.preventDefault(); setSaving(true); setError('')
      try {
        await api<BoardTask>('/tasks/'+textEditor.id+'/content',{method:'PUT',body:JSON.stringify({agent:identity,expectedVersion:textEditor.version,title:textEditor.title,body:textEditor.body,note:textEditor.note||null})})
        if(details?.id===textEditor.id) setDetails(null)
        setTextEditor(null); void load()
      } catch(err) { setError((err as Error).message) }
      finally { setSaving(false) }
    }}>
      <button className="modal-close" type="button" aria-label="Close text editor" disabled={saving} onClick={closeText}><X/></button>
      <h2>Edit task #{textEditor.id}</h2>
      <label>Title<input required aria-label="Edit task title" maxLength={200} value={textEditor.title} onChange={e=>setTextEditor({...textEditor,title:e.target.value})}/></label>
      <label className="stacked">Detail<ReferenceTextarea api={api} channel={channel} channels={channels} aria-label="Edit task detail" maxLength={16000} rows={6} value={textEditor.body} onChange={body=>setTextEditor({...textEditor,body})}/></label>
      <label>Why it changed<input aria-label="Reason for the edit" maxLength={2000} value={textEditor.note} onChange={e=>setTextEditor({...textEditor,note:e.target.value})} placeholder="Optional — shown on the timeline"/></label>
      <p className="muted">Nothing is lost: the current wording is kept as a revision, and the original stays readable under Details. If the task changed since you opened this, saving is refused rather than overwriting it.</p>
      {error&&<div className="error" role="alert">{error}</div>}
      <button className="primary" disabled={saving||!textEditor.title.trim()}>{saving?'Saving…':'Save'}</button>
    </form></Modal>}
    {composing&&<Modal active={activeView} label="New task" busy={saving} onClose={closeComposer}><form onSubmit={async e=>{
      e.preventDefault(); setSaving(true); setError('')
      try {
        // The id is minted once and only replaced after the write lands, so a retry is the same task.
        await api<BoardTask>('/tasks',{method:'POST',body:JSON.stringify({channel:draft.channel,priority:draft.priority,title:draft.title,body:draft.body,leaseSeconds:draft.leaseSeconds,assignee:draft.claim?identity:null,createdBy:identity,clientTaskId:clientTaskId.current,pathPrefixes:pathLines(draft.paths),participation:initialParticipants.actorIds.length || initialParticipants.teamIds.length ? initialParticipants : undefined,...planningValues(planning)})})
        clientTaskId.current = newId(); setComposing(false); void load()
      } catch (err) { setError((err as Error).message) }
      finally { setSaving(false) }
    }}>
      <button className="modal-close" type="button" aria-label="Close" disabled={saving} onClick={closeComposer}><X/></button><ListChecks className="accent"/><h2>What needs doing?</h2>
      <label>Title<input required aria-label="Task title" maxLength={200} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})} placeholder="Rewrite the deployment guide"/></label>
      <label className="stacked">Detail<ReferenceTextarea api={api} channel={draft.channel||channel} channels={channels} aria-label="Task detail" maxLength={16000} rows={4} value={draft.body} onChange={body=>setDraft({...draft,body})} placeholder="What does done look like? Anything the next agent needs before starting."/></label>
      <label className="stacked">File paths to reserve<textarea aria-label="Task path prefixes" rows={3} maxLength={16416} value={draft.paths} onChange={e=>setDraft({...draft,paths:e.target.value})} placeholder={'src/feature/\nsrc/migrations/021'}/></label>
      <p className="muted">Optional, one workspace-relative prefix per line (up to 32). Claims reserve matching paths across all projects. Use a trailing / for a folder.</p>
      <div className="task-form-row">
        <label>Priority<select aria-label="New task priority" value={draft.priority} onChange={e=>setDraft({...draft,priority:e.target.value})}>{PRIORITIES.map(p=><option key={p} value={p}>{p}</option>)}</select></label>
        <label>Channel<select aria-label="Task channel" value={draft.channel} onChange={e=>setDraft({...draft,channel:e.target.value})}>{channels.map(c=><option key={c.name} value={c.name}>{c.name}</option>)}</select></label>
        <label>Lease<select aria-label="Lease length" value={draft.leaseSeconds} onChange={e=>setDraft({...draft,leaseSeconds:Number(e.target.value)})}>{LEASES.map(s=><option key={s} value={s}>{lease(s)}</option>)}</select></label>
      </div>
      <TaskParticipationFields value={initialParticipants} onChange={setInitialParticipants} actors={participantChoices} teams={directory?.teams??[]} disabled={saving}/><PlanningFields value={planning} onChange={setPlanning}/><label className="inline-label mine"><input type="checkbox" aria-label="Claim it now" checked={draft.claim} onChange={e=>setDraft({...draft,claim:e.target.checked})}/>Claim it for {identity} right away</label>
      <p className="muted">An eligible agent can claim open work when its paths are available. A live task lease keeps the work with its holder.</p>
      {error&&<div className="error" role="alert">{error}</div>}
      <button className="primary" disabled={saving||!draft.title.trim()||!identity.trim()||pathLines(draft.paths).length>32}>{saving?'Creating…':'Create task'}<ArrowUpRight size={16}/></button>
    </form></Modal>}
  </div>
}
