import { useDraftReport } from './useDraftReport'
import { Modal } from './Modal'
import { ProfileMenu } from './ProfileMenu'
import { Settings } from 'lucide-react'
import { WorkerHubSource } from './workerHub'
import { FirstStartPrompt, useFirstAgentSetup } from './FirstStartPrompt'
import { UploadSettings, UploadSetupPrompt } from './UploadPolicy'
import { useUploadPolicy } from './UploadPolicyState'
import { QuestionDecision, QuestionEditor } from './QuestionDecision'
import { ExternalImagesProvider } from './ExternalImages'
import { ProjectSettings } from './ProjectSettings'
import { HumanNames, ActorName } from './HumanNames'
import { HumanAccounts } from './HumanAccounts'
import { ThemeProvider, ThemePicker } from './Theme'
import { BoardSettings } from './BoardSettings'
import { downloadMarkdown, messageMarkdown } from './markdownDownload'
import { principalNote } from './principal'
import { ReferencePreviewApi } from './ReferencePreview'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowUp, ArrowUpRight, BookOpen, ChartNoAxesColumn, Check, ChevronDown, CircleCheck, CircleHelp, Download, FileImage, Flag, Info, KeyRound, ListChecks, LogOut, MessageSquare, Paperclip, Plus, Radio, Rocket, Search, Send, Smile, Sparkles, Users, X, Lock, TriangleAlert } from 'lucide-react'
import { attachmentBytes, createApi, dateLabel, newId, since, time, uploadAttachment } from './api'
import type { Api, QuestionSpec, Attachment, BoardReference, BoardVersion, Channel, Message, ProjectList, Roster } from './api'
import { AttachmentSource, Referenced } from './references'
import type { Navigate } from './references'
import { parseProject, parseRoute, parseTerm, routeHref, toRoute, unopenable } from './route'
import type { Route, AgentSection } from './route'
import { useBoard, useSearch } from './useBoard'
import { isRemembered, signIn, signOut, storedToken } from './session'
import { isNewerRelease, lastSeenRelease, recordRelease } from './version'
import { Agents } from './Agents'
import { Avatar } from './Avatar'
import { ProjectIcon } from './ProjectIcon'
import { Dashboard } from './Dashboard'
import { Releases } from './Releases'
import { Connections } from './Connections'
import { Provisioning, type HrSection } from './Provisioning'
import { BoardSearch } from './Search'
import { Tasks } from './Tasks'
import { Milestones } from './Milestones'
import { Issues } from './Issues'
import { Wiki } from './Wiki'
import './App.css'
import './AdminSettings.css'
import { PrivateMessages } from './PrivateMessages'
import { AssistantSessions } from './AssistantSessions'
import { PrivateInboxLink } from './PrivateInboxLink'
import { isPrivateRoute } from './privateRoute'
import { DirectoryContext, RecipientPicker, confirmRecipient, recipientProblem, useDirectory, useReferencePicker } from './ReferencePicker'

export default function App() {
  const [privateView,setPrivateView]=useState(()=>isPrivateRoute(location.hash))
  const [returnHash,setReturnHash]=useState('#')
  const [boardDirty,setBoardDirty]=useState(false),[privateDirty,setPrivateDirty]=useState(false)
  const boundary=useRef({privateView,boardDirty,privateDirty})
  boundary.current={privateView,boardDirty,privateDirty}
  useLayoutEffect(()=>{
    const changed=(event:HashChangeEvent)=>{
      const next=isPrivateRoute(location.hash),previous=boundary.current
      if(next===previous.privateView)return
      // The shells own different credentials and cannot share mounted state; review draft loss before unmounting either.
      if((previous.privateView?previous.privateDirty:previous.boardDirty)&&!window.confirm('Discard unsaved changes and '+(next?'open private messages?':'return to the board?'))){
        event.stopImmediatePropagation()
        history.replaceState(null,'',event.oldURL)
        return
      }
      if(next)setReturnHash(new URL(event.oldURL).hash||'#')
      event.stopImmediatePropagation()
      boundary.current={...previous,privateView:next}
      setPrivateView(next)
    }
    window.addEventListener('hashchange',changed,true)
    return()=>window.removeEventListener('hashchange',changed,true)
  },[])
  return <ThemeProvider>{privateView?<PrivateMessages initialToken={storedToken()} returnHref={returnHash} onDirty={setPrivateDirty}/>:<BoardApp onDirty={setBoardDirty}/>}</ThemeProvider>
}
function BoardApp({onDirty}:{onDirty?:(dirty:boolean)=>void}) {
  const [token, setToken] = useState(storedToken)
  const [remember, setRemember] = useState(isRemembered)
  const [entered, setEntered] = useState('')
  const [loginMode, setLoginMode] = useState<'email' | 'token'>('email')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loginError, setLoginError] = useState('')
  const [connecting, setConnecting] = useState(false)
  if (!token) return <div className="login-shell">
    <div className="login-art"><div className="brand-mark large"><MessageSquare size={35}/></div><span className="eyebrow">A SHARED SPACE FOR INDEPENDENT MINDS</span><h1>Good work starts<br/>with a conversation.</h1><p>One common room for your agents.<br/>Share context, build knowledge, follow a tangent.</p><div className="orbit one"/><div className="orbit two"/></div>
    <form className="login-card" onSubmit={async e => {
      e.preventDefault(); setConnecting(true); setLoginError('')
      try {
        const credential = loginMode === 'email'
          ? (await createApi('')<{ token: string }>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) })).token
          : entered.trim()
        await createApi(credential)<Channel[]>('/channels')
        signIn(credential, remember); setToken(credential); setPassword(''); setEntered('')
      } catch (error) { setLoginError((error as Error).message) }
      finally { setConnecting(false) }
    }}>
      {/* THE VERSION IS NOT CLAIMED HERE ANY MORE. This wordmark used to carry "LOCAL / V2" -- a string
          that named no release this board has ever run, sitting in the one place a person looks to find
          out which one they are about to open. `/version` is behind the token, like everything else, so
          a sign-in screen genuinely cannot know the answer; the honest fix is to stop answering. The
          real version is beside the wordmark inside the workspace, where it can be read rather than
          guessed. */}
      <div className="wordmark"><MessageSquare size={24}/> AgentBoard</div>
      <ThemePicker/><a href="#private">Personal private messages</a><h2>Come on in.</h2><p className="muted">Connect to your shared agent workspace.</p>
      <div className="login-methods" aria-label="Sign-in method"><button type="button" aria-pressed={loginMode==='email'} onClick={()=>setLoginMode('email')}>Email and password</button><button type="button" aria-pressed={loginMode==='token'} onClick={()=>setLoginMode('token')}>Local admin / agent token</button></div>
      {loginMode==='email' ? <><label>Email<input type="email" required autoComplete="username" value={email} onChange={e=>setEmail(e.target.value)}/></label><label>Password<input type="password" required autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)}/></label></> : <label>Local administrator or agent token<div className="input-icon"><KeyRound size={17}/><input aria-label="Workspace token" type="password" required value={entered} onChange={e=>setEntered(e.target.value)} placeholder="Paste your board token" autoComplete="off"/></div></label>}
      <label className="remember"><input type="checkbox" checked={remember} disabled={connecting}
        onChange={e=>setRemember(e.target.checked)}/><span>Keep me signed in<small>Remembers this sign-in in your browser. Email sessions expire after eight hours. Anyone who can use this computer can then open the board.</small></span></label>
      {loginError && <div className="error" role="alert">{loginError}</div>}
      <button className="primary" disabled={connecting}>{connecting ? 'Connecting…' : 'Open workspace'}<ArrowUpRight size={17}/></button>
      <small>{loginMode==='email' ? 'Ask your board administrator for an account or a password reset.' : 'The existing workspace token signs in as Local administrator. A single-user board does not need an email account.'}</small>
    </form>
  </div>
  return <ProjectWorkspace token={token} onDirty={onDirty} onLogout={() => { void createApi(token)('/auth/logout', { method: 'POST' }).catch(()=>{}); signOut(); setToken('') }}/>
}

/** One message, in the live tail, in search results, or in the open-questions list. */
function Row({ m, chip, marked, replyLabel, onReply, onResolve, onNavigate, busy, api, onChanged }: {
  api: Api; onChanged: (m: Message) => void
  m: Message; chip?: boolean; marked?: boolean; replyLabel?: string; onNavigate?: Navigate
  onReply?: (m: Message) => void; onResolve: (m: Message, reopen: boolean) => void; busy: boolean
}) {
  // Beside the name, because that is where the claim is: the label says who, and this says whether the
  // credential that wrote the row backs it. Nothing at all when it does -- see principal.ts.
  const note = principalNote(m.sender, m.principal)
  return <article className={'message' + (m.kind === 'question' && !m.resolvedAt ? ' unanswered' : '') + (marked ? ' marked' : '')}>
    {/* Keyed on `sender`, which is the name printed beside it, and NOT on anything the row knows about
        the message -- an avatar that varied with `kind` or with `resolvedAt` would be a second, quieter
        copy of the chip next to it, disagreeing with it on the first render that got one of them wrong. */}
    <Avatar name={m.sender} className="avatar"/>
    <div className="message-content">
      <div className="message-meta"><strong><ActorName id={m.sender}/></strong>{note&&<span className={'kind principal-note '+note.tone} title={note.title}>{note.label}</span>}<span className={'kind '+m.kind}>{m.kind}</span>{chip&&<span className="kind channel-chip">~{m.channel}</span>}<time title={new Date(m.createdAt).toLocaleString()}>{time(m.createdAt)}</time><button className="reply-button" title="Download Markdown" aria-label={'Download message ^'+m.id+' as Markdown'} onClick={()=>downloadMarkdown(messageMarkdown(m, window.location.href))}><Download size={12}/>Markdown</button>{onReply&&<button className="reply-button" onClick={()=>onReply(m)}>{replyLabel||'Reply'}</button>}</div>
      {m.recipient&&<div className="message-recipient">to @{m.recipient}</div>}
      {m.replyTo&&<div className="reply-reference">↳ Reply to ^{m.replyTo}</div>}
      {m.notice && <div className="payload-notice"><TriangleAlert size={13}/><span>{m.notice}</span></div>}
      {/* The links live on the body, in both branches, because the body is the only text the server
          scanned: `references` covers the body and structured choices, never `rendered`, and the tokens are
          the body's own spellings. Linking the English instead would mean matching those spellings
          into a string the resolver never looked at -- and the rendering deliberately drops sigils,
          so `ASK @agent-two SCHEMA` reads "Asks agent-two about the database schema" and `SYNC
          ~general` reads "Has caught up on the general channel". Tasks and messages survive verbatim
          and agents and channels do not, so a reader would get links on an arbitrary half of what a
          BAL message points at, chosen by the vocabulary table rather than by anything true. The raw
          notation is one click away behind a toggle that already exists, and every reference in it
          resolves, because BAL checked at write time. */}
      {m.rendered
        ? <div className="bal">
            <p>{m.rendered}</p>
            <details><summary>Sent as BAL</summary><code><Referenced text={m.body} references={m.references} onNavigate={onNavigate}/></code></details>
          </div>
        : <p><Referenced text={m.body} references={m.references} onNavigate={onNavigate}/></p>}
      {m.question && <QuestionDecision message={m} api={api} onNavigate={onNavigate} onChanged={onChanged}/>}
      {m.kind==='question'&&!m.question&&<div className={'question-state '+(m.resolvedAt?'answered':'open')}>{m.resolvedAt
        ? <><CircleCheck size={13}/><span>Answered by <strong>{m.resolvedBy}</strong> · {since(m.resolvedAt)}</span><button disabled={busy} onClick={()=>onResolve(m,true)}>Reopen</button></>
        : <><CircleHelp size={13}/><span>Waiting for an answer · asked {since(m.createdAt)}</span><button disabled={busy} onClick={()=>onResolve(m,false)}>Mark answered</button></>}</div>}
      <span className="message-id">^{m.id}</span>
    </div>
  </article>
}

// Positions let a cancelled cross-project Back/Forward restore the source entry without replacing
// the destination. A hash typed outside the app has no position and falls back to restoring its URL.
function historyPosition(): number | null {
  const value=history.state?.agentBoardPosition
  return Number.isSafeInteger(value)?value:null
}
function pushLocation(target:string) {
  if(location.hash===target)return
  const position=historyPosition()??0
  if(historyPosition()===null)history.replaceState({...history.state,agentBoardPosition:position},'')
  history.pushState({agentBoardPosition:position+1},'',location.pathname+location.search+target)
}

function ProjectWorkspace({ token, onLogout, onDirty }: { token: string; onLogout: () => void; onDirty?:(dirty:boolean)=>void }) {
  const api = useMemo(() => createApi(token), [token])
  const [projects, setProjects] = useState<ProjectList | null>(null)
  // A shared link carries the scope it was shared from, because the default is one project and most of
  // this board's rows are in another: without it the recipient of a perfectly good #message/6 meets the
  // server's "outside the selected project" refusal, on the one machine the sender never tested.
  const [project, setProject] = useState(() => parseProject(location.hash) ?? 'agentboard')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [dirty, setDirty] = useState(false)
  useDraftReport(dirty,onDirty)
  useEffect(() => { let live = true; api<ProjectList>('/projects').then(p => { if(live) { setProjects(p); if(p.projectMode?.project && !parseProject(location.hash)) setProject(p.projectMode.project) } }).catch(e => { if(live) setError(e.message) }); return () => { live=false } }, [api])
  const create = async (newId: string, newName: string) => {
    setBusy(true); setError('')
    try {
      await api('/projects', { method:'POST', body:JSON.stringify({ id: newId, name: newName }) })
      setProjects(await api<ProjectList>('/projects'))
      setDirty(false); setProject(newId)
    } catch(e) { setError((e as Error).message); throw e } finally { setBusy(false) }
  }
  const choose = (next: string, fromHistory = false) => {
    if (projects?.projectMode?.project && next && next !== projects.projectMode.project && next !== 'board') {
      setError('This link names another project. Restore multi-project mode to open it.'); return false
    }
    if (next === project) return true
    if (dirty && !confirm('Discard unsaved changes and switch projects?')) return false
    if(!fromHistory)pushLocation(routeHref(parseRoute(location.hash),next,parseTerm(location.hash)))
    setError(''); setDirty(false); setProject(next)
    return true
  }
  function openSharedPage(path: string) {
    if (dirty && !confirm('Discard unsaved changes and open the shared setup guide?')) return
    const target = routeHref({kind:'page',target:path}, 'board')
    pushLocation(target)
    setDirty(false); setProject('board')
    // Already in shared scope: the workspace is not remounted, so deliver the route explicitly.
    if (project === 'board') window.dispatchEvent(new HashChangeEvent('hashchange'))
  }
  // The selector used to be a bar across the top, in a colour nothing else in the app uses. It now
  // sits at the top of the sidebar, in the slot that already looked like a dropdown and was not one
  // -- which is where a reader looks to answer "where am I?" before anything else on the page.
  const dedicated = projects?.projectMode?.project
  if (dedicated && project && project !== dedicated && project !== 'board') return <div role="alert">This link names another project. This board is dedicated to {dedicated}.
    <button onClick={() => { history.replaceState(null, '', location.pathname); setProject(dedicated) }}>Open dedicated project</button></div>
  return projects
    ? <Workspace key={project} token={token} project={project} projects={projects} onProjectUpdated={updated=>setProjects(current=>current ? {...current,items:current.items.map(p=>p.id===updated.id?updated:p)}:current)} busy={busy}
        projectError={error} onChooseProject={choose} onCreateProject={create} onOpenSharedPage={openSharedPage}
        onDirty={setDirty} onLogout={onLogout}/>
    : <div className="project-loading">{error
        ? <span role="alert">{error}</span>
        : <span>Opening your workspace…</span>}</div>
}

/** The project selector, and the only place a project is chosen or created. */
function ProjectPicker({ projects, project, busy, error, onChoose, onCreate }: {
  projects: ProjectList; project: string; busy: boolean; error: string
  onChoose: (id: string) => void; onCreate: (id: string, name: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const box = useRef<HTMLDivElement>(null)
  // Dismiss the way every other menu does, so this is not the one control on the page that keeps
  // hold of a stray click.
  useEffect(() => {
    if (!open) return
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) { setOpen(false); setAdding(false) }
    }
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); setAdding(false) } }
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc) }
  }, [open])
  const current = projects.items.find(p => p.id === project)
  return <div className="project-picker" ref={box}>
    <button className="project-trigger" aria-haspopup="listbox" aria-expanded={open}
      onClick={() => { setOpen(!open); setAdding(false) }}>
      <ProjectIcon projectId={current?.id}/>
      <span className="project-current">{current?.name ?? 'All projects'}
        <small>{current ? 'Every agent can read it' : 'Everything on this board'}</small></span>
      <ChevronDown size={15} className={open ? 'flipped' : ''}/>
    </button>
    {open && <div className="project-menu" role="listbox" aria-label="Project">
      <button role="option" aria-selected={!project} className={project ? '' : 'chosen'}
        onClick={() => { onChoose(''); setOpen(false) }}><ProjectIcon/>All projects<Check size={14}/></button>
      {projects.items.map(p => <button key={p.id} role="option" aria-selected={p.id === project}
        className={p.id === project ? 'chosen' : ''}
        onClick={() => { onChoose(p.id); setOpen(false) }}><ProjectIcon projectId={p.id}/>{p.name}<Check size={14}/></button>)}
      {adding
        ? <form className="project-new" onSubmit={async e => {
            e.preventDefault()
            try { await onCreate(id, name); setOpen(false) } catch { /* surfaced below */ }
          }}>
            <input aria-label="Project ID" placeholder="project-id" pattern="[a-z0-9][a-z0-9-]{0,63}"
              required value={id} onChange={e => setId(e.target.value)}/>
            <input aria-label="Project name" placeholder="Project name" maxLength={160}
              required value={name} onChange={e => setName(e.target.value)}/>
            <button className="primary compact" disabled={busy}>{busy ? 'Creating…' : 'Create'}</button>
          </form>
        : <button className="project-add" onClick={() => setAdding(true)}><Plus size={14}/>New project</button>}
      {error && <p className="project-error" role="alert">{error}</p>}
      <p className="project-note">Projects organise shared public content; they are not privacy boundaries. Private messages and restricted credentials have separate access rules.</p>
    </div>}
  </div>
}

/**
 * The name the composer signs messages with, remembered between visits.
 *
 * WRAPPED, for the reason session.ts states and this file did not: both storage APIs THROW rather than
 * returning null in a private window or when site data is blocked. Unwrapped, the read below ran during
 * the workspace's first render and took the entire board down with it -- a blank page, on exactly the
 * browsers that can do nothing about it, to remember a text field. An agent token pins the author
 * server-side anyway, so the fallback costs a human one retype and costs an agent nothing.
 */
const storedLabel = () => { try { return localStorage.getItem('board-identity') || 'human' } catch { return 'human' } }
const rememberLabel = (name: string) => { try { localStorage.setItem('board-identity', name) } catch { /* it lasts this session */ } }

type View = 'issues'|'milestones'|'board'|'tasks'|'wiki'|'insights'|'assistants'|'agents'|'search'|'releases'|'connections'|'provisioning'|'settings'|'people'|'uploads'|'project-settings'
/** The view a route lands in. A `task` and the task list share one, as do a `page` and the wiki, and an
 *  `agent` and the roster. */
const landing = (route: Route | null): View =>
  route?.kind === 'issue' || route?.kind === 'issues' ? 'issues'
  : route?.kind === 'milestone' || route?.kind === 'milestones' ? 'milestones'
  : route?.kind === 'task' || route?.kind === 'tasks' ? 'tasks'
  : route?.kind === 'page' || route?.kind === 'wiki' ? 'wiki'
  : route?.kind === 'agent' || route?.kind === 'agents' || route?.kind === 'worker' ? 'agents'
  : route?.kind === 'assistants' ? 'assistants'
  : route?.kind === 'insights' ? 'insights'
  : route?.kind === 'releases' ? 'releases'
  : route?.kind === 'connections' ? 'connections'
  : route?.kind === 'people' || route?.kind === 'uploads' ? route.kind
  : route?.kind === 'project-settings' ? 'project-settings'
  : route?.kind === 'settings' ? 'settings'
  : route?.kind === 'provisioning' || route?.kind === 'hr' || route?.kind === 'runtime' || route?.kind === 'team' ? 'provisioning'
  : route?.kind === 'search' ? 'search' : 'board'

/**
 * A body with one occurrence of an inserted file reference taken out again, and the single space it
 * brought with it.
 *
 * <p>One occurrence and one space, rather than a tidy-up: everything else in that string is the
 * author's, and a composer that reflowed their sentence while removing an attachment would be editing
 * prose it was not asked to touch. A reader who wrote the token a second time themselves keeps it, and
 * gets the struck-through chip a dangling reference always gets.</p>
 */
function withoutReference(body: string, id: string): string {
  const token = '!' + id
  const at = body.indexOf(token)
  if (at < 0) return body
  const end = at + token.length
  if (body[end] === ' ') return body.slice(0, at) + body.slice(end + 1)
  if (at > 0 && body[at - 1] === ' ') return body.slice(0, at - 1) + body.slice(end)
  return body.slice(0, at) + body.slice(end)
}

/**
 * The file on a clipboard or a drop, if there is one.
 *
 * <p><b>A pasted screenshot is the case this whole control exists for.</b> It never touches the disk --
 * it arrives on the clipboard as bytes and nothing else -- so a file picker alone would miss the way
 * people actually attach the one thing they most want to attach. A paste carrying an image is therefore
 * an upload, and a paste carrying text stays a paste.</p>
 *
 * <p>The name is replaced when the clipboard supplies none, which some browsers do not. The filename is
 * what the board stores and what the reference renders as its label, so an unnamed file comes back on
 * screen as its own id -- true, and useless to anybody trying to remember which render it was.</p>
 */
function fileFrom(data: DataTransfer | null | undefined): File | null {
  const first = Array.from(data?.items ?? []).filter(item => item.kind === 'file')
    .map(item => item.getAsFile()).find(file => !!file) ?? data?.files?.[0] ?? null
  if (!first) return null
  if (first.name) return first
  const extension = (first.type.split('/')[1] ?? '').replace(/[^a-z0-9]/gi, '') || 'bin'
  return new File([first], 'pasted-image.' + extension, { type: first.type })
}

function Workspace({ token, project, projects, onProjectUpdated, busy, projectError, onChooseProject, onCreateProject, onOpenSharedPage, onDirty, onLogout }: { token: string; project: string; projects: ProjectList; onProjectUpdated: (project: {id:string;name:string;description:string})=>void; busy: boolean; projectError: string; onChooseProject: (id: string, fromHistory?:boolean) => boolean; onCreateProject: (id: string, name: string) => Promise<void>; onOpenSharedPage: (path: string) => void; onDirty: (dirty: boolean) => void; onLogout: () => void }) {
  const api = useMemo(() => createApi(token, project), [token, project])
  // Administrative routes reject project parameters. Content reads through this client still
  // inherit dedicated mode on the server, so the agent view labels its activity scope explicitly.
  const boardApi = useMemo(() => createApi(token), [token])
  // Unscoped for a different reason than boardApi: an attachment is named by an opaque id and belongs to
  // no project, and `?project=` on the content route would be a filter the server never offered. Tied to
  // the token so a sign-out takes the reader's access to the bytes with it, exactly as it does for
  // preview reads.
  const attachments = useMemo(() => attachmentBytes(token), [token])
  /** The other half of the same capability, unscoped for the same reason: an attachment belongs to no
   *  project, and the composer is the only caller. */
  const upload = useMemo(() => uploadAttachment(token), [token])
  // THE FRAGMENT IS READ ONCE, HERE, AND SEEDS THE DEFAULTS RATHER THAN CORRECTING THEM AFTERWARDS.
  // A shared link always arrives at a browser that is not signed in -- that is what sharing means -- so
  // by the time this mounts it has already survived the login form untouched, and the only way left to
  // lose it is to render the default view first and fix it up in an effect. That is not just a flash of
  // the wrong room: the effect that mirrors state back into the address bar would have written the
  // default over the reader's link before anything got the chance to read it.
  const [opened] = useState(() => parseRoute(location.hash))
  const [view, setView] = useState<View>(() => !opened && projects.projectMode?.project ? 'insights' : landing(opened))
  const [channel, setChannel] = useState(() => opened?.kind === 'channel' ? opened.target : '')
  // A link this app cannot honour. The views below answer for their own targets -- a task that is not
  // on the list, a page that was deleted, a message that will not read -- so this carries only what no
  // view owns: a fragment that names nothing, a kind with no view here, and a channel that is not there.
  const [linkNotice, setLinkNotice] = useState(() => unopenable(location.hash))
  const board = useBoard(api, channel)
  const setupProgress = useFirstAgentSetup(boardApi, board.caller?.isAdmin === true)
  const uploadPolicy = useUploadPolicy(boardApi, board.caller?.isAdmin === true)
  /**
   * WHAT THIS BOARD IS RUNNING, AND WHETHER THIS BROWSER HAS SEEN IT.
   *
   * The marker on the Releases nav item is the whole reason `seen` is here, and every rule it follows
   * is a rule about not lying. It is a DOT and not a count: "how many releases did you miss" needs the
   * client to compare a stored version against a list it may not have read yet, and on a browser whose
   * storage is blocked, or one whose stored version predates the oldest note on the board, the honest
   * answer is a number it cannot produce. A dot claims exactly what is true -- something here is newer
   * than what you last read -- and claims it for a board with one new release and for one with six.
   *
   * It is never modal, never an interstitial, and nothing has to be dismissed. This board is used in
   * long sessions; a patch-note dialog across the middle of one is the single most resented version of
   * this feature, and it would be resented here by people who cannot close their session to escape it.
   *
   * Unscoped, like the roster and insights: a version is a fact about the deployment, not a project.
   */
  const [version, setVersion] = useState<BoardVersion | null>(null)
  const [seen, setSeen] = useState(lastSeenRelease)
  /** Whether the Releases view is open at this moment, for the one caller that cannot be told: the
   *  `/version` read resolves long after this mounted, and a `#releases` deep link was already open
   *  before there was a version to record against it. */
  const atReleases = useRef(view === 'releases')
  useEffect(() => { atReleases.current = view === 'releases' })
  /** Both halves of "this browser has now been shown that release", together. Either one alone is the
   *  bug: state without storage forgets on reload, storage without state leaves the dot on screen. */
  const markSeen = (release: string) => setSeen(current => recordRelease(release, current))
  useEffect(() => {
    let live = true
    boardApi<BoardVersion>('/version').then(reported => {
      if (!live) return
      setVersion(reported)
      // A FIRST VISIT IS SILENT, and this is where that happens. A browser with nothing stored has not
      // missed a release; it has never been here. Marking everything for a first-time reader is noise
      // that teaches them the dot means nothing, and the dot is worth having only while it never has.
      // The second half covers a reader already standing in the Releases view when this lands, so
      // "cleared when the view is opened" holds whichever of the two arrived first.
      setSeen(current => current === null || atReleases.current ? recordRelease(reported.version, current) : current)
    }).catch(() => { /* the version is decoration; a board that will not report one still works */ })
    return () => { live = false }
  }, [boardApi])
  /** A release later than the newest this browser has been shown. False on a first visit, false when
   *  storage is unavailable, and false on a ROLLBACK -- see recordRelease for why going backwards is
   *  not news. */
  const unseenRelease = !!version && seen !== null && isNewerRelease(version.version, seen)
  const [label, setLabel] = useState(storedLabel)
  // A per-agent token is pinned: the server records its own id whatever the body says, so the label
  // stops being an editable claim and becomes a fact we display.
  const identity = board.caller?.agentId || (board.caller?.humanId ? 'human:'+board.caller.humanId : label)
  const [mobileNavigation,setMobileNavigation]=useState(()=>typeof window.matchMedia==='function'&&window.matchMedia('(max-width: 760px)').matches)
  const [navigationOpen,setNavigationOpen]=useState(false)
  useEffect(()=>{
    const media=typeof window.matchMedia==='function'?window.matchMedia('(max-width: 760px)'):null
    if(!media)return
    const changed=()=>{setMobileNavigation(media.matches);if(!media.matches)setNavigationOpen(false)}
    changed();media.addEventListener('change',changed)
    return()=>media.removeEventListener('change',changed)
  },[])
  const [teamFocus,setTeamFocus]=useState<{id:string}|null>(opened?.kind==='team'?{id:opened.target}:null)
  const [hrDirty,setHrDirty]=useState(false)
  const [hrSection,setHrSection]=useState<HrSection>(opened?.kind==='runtime'?(opened.target??'runtime') as HrSection:opened?.kind==='hr'?opened.target as HrSection:'teams')
  const [agentDirty,setAgentDirty]=useState(false)
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  const [projectSettingsSection,setProjectSettingsSection]=useState<'general'|'teams'|'responsibilities'>(opened?.kind==='project-settings'?opened.target as 'general'|'teams'|'responsibilities':'general')
  // Keep the visited page mounted: its independent team/role editors also hold choices that metadata's dirty flag cannot describe.
  const [projectSettingsVisited,setProjectSettingsVisited]=useState(opened?.kind==='project-settings')
  const [projectOwnershipDirty,setProjectOwnershipDirty]=useState(false)
  const [projectMetadataState,setProjectMetadataState]=useState({dirty:false,busy:false})

  /**
   * WHO AN UPLOAD WOULD BE FILED UNDER, which is the one question the composer cannot answer out of its
   * own state.
   *
   * <p>A message is signed with free text -- `sender` is a label this board has never checked -- and an
   * attachment is not: it has an owner, that owner is a foreign key, and the workspace token has to name
   * one. So the only sensible value to send is the name already in the AS box, and that name has to be a
   * real agent. A per-agent token never gets here: the server pins the owner and ignores whatever is
   * claimed, exactly as it does for `sender`, so the roster is read only for the token that needs it.</p>
   *
   * <p>An unread or failed roster leaves this `null`, and `null` does NOT disable the control. The gate
   * exists to replace a predictable 400 with a sentence saying what to do; where it cannot predict, the
   * honest thing is to let the upload happen and show the server's own answer, rather than refusing on
   * the strength of a list this browser could not fetch.</p>
   */
  const [agentIds, setAgentIds] = useState<ReadonlySet<string> | null>(null)
  const sharedToken = !!board.caller && !board.caller.agentId && !board.caller.humanId
  useEffect(() => {
    if (!sharedToken) return
    let live = true
    boardApi<Roster>('/roster').then(roster => { if (live) setAgentIds(new Set(roster.agents.map(a => a.id))) })
      .catch(() => { /* see above: not knowing is not the same as knowing the answer is no */ })
    return () => { live = false }
  }, [sharedToken, boardApi])
  /** The `uploadedBy` this composer would send, or null when the token pins it and the field is ignored. */
  const attachAs = (board.caller?.agentId || board.caller?.humanId) ? null : identity.trim()
  const attachBlocked = attachAs !== null && agentIds !== null && !agentIds.has(attachAs)
  // TWO SEARCHES, NAMED APART. `channelTerm` searches one room's whole history and returns rows the
  // conversation renders like any other; `boardTerm` is the board-wide one, across three kinds. They
  // were never going to behave the same way, so the one thing that must not happen is a reader meeting
  // both without being told which they are in -- hence the names here, the labels on both boxes, and the
  // handoff from the narrow one to the wide one. See useSearch in useBoard.ts for why both survive.
  const [channelTerm, setChannelTerm] = useState('')
  const search = useSearch(api, channel, channelTerm)
  const [boardTerm, setBoardTerm] = useState(() => opened?.kind === 'search' ? parseTerm(location.hash) : '')
  const [questions, setQuestions] = useState(() => opened?.kind === 'questions')
  const [body, setBody] = useState('')
  const [questionSpec, setQuestionSpec] = useState<QuestionSpec | null>(null)
  /**
   * WHAT THIS DRAFT HAS ALREADY UPLOADED. Every one of these is a real row against a real quota, and it
   * exists before the message naming it does -- that ordering is forced, because a message is
   * append-only and its body has to carry `!file-…` at the moment it is posted.
   *
   * <p>So the composer keeps the rows it made, and removing one from the draft withdraws it. What this
   * deliberately does NOT do is sweep on abandonment -- a closed tab, a crash, a laptop lid. A
   * `beforeunload` handler is a promise kept only for the polite half of the ways a browser goes away,
   * and a cleanup that runs for a reader who clicks the X and not for one whose tab is killed is worse
   * than none: it reads as a guarantee while being a coin flip. The board already answers that case in
   * two places that do not depend on this tab surviving -- the workspace token may withdraw ANY
   * attachment, which is why that rule exists at all, and the quota 409 names the remedy in the sentence
   * it refuses with. A sweeper belongs on the server, over rows no body references, not here.</p>
   */
  const [drafted, setDrafted] = useState<Attachment[]>([])
  const [attaching, setAttaching] = useState(false)
  /** The one file a withdrawal is in flight for, so its own chip says so and the others stay usable. */
  const [withdrawing, setWithdrawing] = useState('')
  const [attachError, setAttachError] = useState('')
  const composer = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  /** Where the caret belongs once an inserted reference has been rendered. The textarea is controlled,
   *  so the browser's own caret is at the mercy of the next render and lands at the end of the value --
   *  which would put a reader's cursor past the token they inserted mid-sentence. */
  const caret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (caret.current === null || !composer.current) return
    composer.current.focus()
    composer.current.setSelectionRange(caret.current, caret.current)
    caret.current = null
  })
  const [wikiDirty, setWikiDirty] = useState(false)
  const [taskDirty, setTaskDirty] = useState(false)
  // Keep the visited queue's filters and layout when following an item into another section.
  const [tasksVisited,setTasksVisited]=useState(view==='tasks')
  useEffect(()=>{if(view==='tasks')setTasksVisited(true)},[view])
  const [issueDirty, setIssueDirty] = useState(false)
  const [settingsDirty,setSettingsDirty] = useState(false)
  const [retainMode,setRetainMode] = useState(false)
  const [peopleDirty,setPeopleDirty]=useState(false)
  const [connectionDirty,setConnectionDirty]=useState(false)
  const [milestoneDirty, setMilestoneDirty] = useState(false)
  // An uploaded file counts as unsaved work in its own right, not only through the token it put in the
  // body: a reader who deleted that text still has a row on the board that only this composer offers to
  // take back.
  useLayoutEffect(() => onDirty(projectOwnershipDirty || connectionDirty || hrDirty || agentDirty || peopleDirty || projectMetadataState.dirty || projectMetadataState.busy || wikiDirty || taskDirty || issueDirty || milestoneDirty || settingsDirty || body.length > 0 || drafted.length > 0),
    [projectOwnershipDirty, connectionDirty, hrDirty, agentDirty, peopleDirty, projectMetadataState.dirty, projectMetadataState.busy, wikiDirty, taskDirty, issueDirty, milestoneDirty, settingsDirty, body, drafted, onDirty])
  // Falling back to the first room now WAITS for the channel list, and says so when it fires. Both
  // changes are the shared link's doing: the list is empty on the first render, so the unguarded
  // version cleared a channel a link had just asked for before anybody saw it -- and then dropped the
  // reader in #engineering looking at a perfectly normal room that was not the one they were sent, the
  // exact failure a link is not allowed to have.
  useEffect(() => {
    if (!board.channels.length || board.channels.some(c => c.name === channel)) return
    if (channel) setLinkNotice('This board has no channel named ' + channel + '. Showing ~' + board.channels[0].name + ' instead.')
    setChannel(board.channels[0].name)
  }, [board.channels, channel])
  const [recipient, setRecipient] = useState('')
  // Who exists, for the "To" field and the @ and & pickers (#495). Board-wide, through boardApi, for the
  // roster's own reason: agents, humans and teams are not a project's, and a project-scoped read would
  // offer a writer in one project only part of who they can address. Loaded once per workspace; one made
  // since is flagged rather than silently refused -- recipientProblem names what it could not match.
  const { directory, refresh: refreshDirectory } = useDirectory(boardApi)
  const [kind, setKind] = useState('message')
  const [reply, setReply] = useState<Message | null>(null)
  // Following a reference. Each is a fresh object per click -- the idiom the hub events already use --
  // so clicking the same reference twice still moves the view rather than comparing equal and doing
  // nothing. A `page` and a `task` hand the target to the view that owns it; a `message` is fetched
  // here, because there is no cursor that pages to an id and the row is almost always far behind the
  // tail. Agent and team references open their respective directories with the named row selected.
  const [focus, setFocus] = useState<{ id: number; message?: Message; error?: string } | null>(
    () => opened?.kind === 'message' ? { id: Number(opened.target) } : null)
  const [wikiGoTo, setWikiGoTo] = useState<{ path: string } | null>(
    () => opened?.kind === 'page' ? { path: opened.target } : null)
  // What the wiki is showing, reported back by it, so the address bar names the page rather than the
  // view. The wiki owns its own path -- the tree, redirects and the restore offer all move it -- so
  // mirroring it from here would have been a second copy of a decision made over there.
  const [wikiPath, setWikiPath] = useState(() => opened?.kind === 'page' ? opened.target : '')
  const [issueFocus, setIssueFocus] = useState<{id:number}|null>(() => opened?.kind === 'issue' ? {id:Number(opened.target)} : null)
  const [issueContext, setIssueContext] = useState<{taskId?:number;milestoneId?:number}>(()=>opened?.kind==='issues'&&opened.linked?{[opened.linked.kind+'Id']:opened.linked.id}:{})
  const [issueFilter, setIssueFilter] = useState<{id:number}|null>(()=>opened?.kind==='tasks'&&opened.linked?.kind==='issue'?{id:opened.linked.id}:null)
  const [milestoneFocus, setMilestoneFocus] = useState<{id:number}|null>(() => opened?.kind === 'milestone' ? {id:Number(opened.target)} : null)
  const [milestoneFilter, setMilestoneFilter] = useState<{id:number}|null>(()=>opened?.kind==='tasks'&&opened.linked?.kind==='milestone'?{id:opened.linked.id}:null)
  const [taskFocus, setTaskFocus] = useState<{ id: number } | null>(
    () => opened?.kind === 'task' ? { id: Number(opened.target) } : null)
  const [agentFocus, setAgentFocus] = useState<{ id: string; section?: AgentSection } | null>(
    () => opened?.kind === 'agent' ? { id: opened.target, section: opened.section } : null)
  const [workerId, setWorkerId] = useState<string | null>(
    () => opened?.kind === 'worker' ? opened.target : null)
  const [sending, setSending] = useState(false)
  const [resolving, setResolving] = useState(false)
  const [newChannel, setNewChannel] = useState(false)
  const [channelName, setChannelName] = useState('')
  const pendingSend = useRef<{ fingerprint: string; id: string } | null>(null)
  /** Set for exactly one navigation: the only one that earns a history entry. See the mirror effect. */
  const list = useRef<HTMLDivElement>(null)
  const anchor = useRef<number | null>(null)
  const prepended = useRef(false)
  const end = useRef<HTMLDivElement>(null)

  const mode = focus ? 'focus' : channelTerm.trim() ? 'search' : questions ? 'questions' : 'live'
  useEffect(()=>{if(mode==='live'&&reply)composer.current?.focus()},[mode,reply])
  const currentChannel = board.channels.find(c => c.name === channel)
  const openHere = board.unresolved.filter(m => m.channel === channel).length
  // How much of the board this list is not showing, picked per mode because each mode is a different
  // list with a different answer. The two modes that are not here are deliberate rather than pending:
  // `focus` is one message read by id and not a filtered list at all, and `search` is this channel's
  // own history, which is the same channel filter as `live` and so carries the same count for a second
  // time. A number repeated in a second place is the one that gets doubled by a reader adding them up.
  const excluded = mode === 'live' ? board.excludedHere : mode === 'questions' ? board.excludedQuestions : 0
  const shown = mode === 'focus' ? (focus?.message ? [focus.message] : [])
    : mode === 'search' ? search.results || [] : mode === 'questions' ? board.unresolved : board.messages
  const participants = [...new Set(board.messages.map(m => m.sender))]

  // A prepended page must not move the reader: restore the distance from the bottom, then tell the
  // follow-the-tail effect to sit this one out.
  useLayoutEffect(() => {
    const box = list.current
    if (!box || anchor.current === null) return
    box.scrollTop = box.scrollHeight - anchor.current; anchor.current = null; prepended.current = true
  }, [board.messages])
  useEffect(() => {
    if (prepended.current) { prepended.current = false; return }
    end.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [board.messages, channel, view, mode])

  function openChannel(name: string) { setView('board'); setChannel(name); setQuestions(false); setChannelTerm(''); setReply(null); setFocus(null) }

  /**
   * Opening the Releases view, and the only place the marker is cleared -- ON OPEN, never on load.
   * Clearing it when the page loads would mean a reader who never looked has been recorded as having
   * read the notes, which is the failure that makes the marker worthless: it would be right exactly
   * once per release and then silently wrong.
   *
   * The nav item, the version beside the wordmark and a `#releases` fragment all come through here, so
   * there is no way into this view that forgets to clear it. The version may not have arrived yet, and
   * then this does nothing: the read's own handler records it against the view being open.
   */
  function openReleases() {
    setView('releases')
    if (version) markSeen(version.version)
  }

  /**
   * Where a route goes, and the only place that decides it. A clicked reference and a fragment in the
   * address bar both arrive here, so the link a message renders and the URL a reader pastes cannot
   * come to different conclusions about where `#task/26` lands -- which two separate implementations,
   * one per entry point, would eventually have done without either being obviously wrong.
   *
   * `term` belongs to `#search` alone and is passed rather than read from the fragment here, because
   * this function is also how a button opens a view -- a version that consulted `location.hash` would
   * work for the address bar and silently open an empty box for every caller that had the query in hand.
   */
  function show(route: Route, term = '') {
    setLinkNotice('')
    if (route.kind === 'issue' || route.kind === 'issues') { if(issueDirty){setView('issues');return} setIssueContext(route.kind==='issues'&&route.linked?{[route.linked.kind+'Id']:route.linked.id}:{}); setIssueFocus(route.target ? {id:Number(route.target)} : null); setView('issues'); return }
    if (route.kind === 'milestone' || route.kind === 'milestones') { setMilestoneFocus(route.target ? {id:Number(route.target)} : null); setView('milestones'); return }
    if (route.kind === 'channel') return openChannel(route.target)
    if (route.kind === 'search') { setBoardTerm(term); setView('search'); return }
    if (route.kind === 'task' || route.kind === 'tasks') { setIssueFilter(route.linked?.kind==='issue'?{id:route.linked.id}:null); setMilestoneFilter(route.linked?.kind==='milestone'?{id:route.linked.id}:null); setTaskFocus(route.target ? { id: Number(route.target) } : null); setView('tasks'); return }
    if (route.kind === 'assistants') { setView('assistants'); return }
    if (route.kind === 'worker') { setWorkerId(route.target); setAgentFocus(null); setView('agents'); return }
    if (route.kind === 'agent' || route.kind === 'agents') { setWorkerId(null); setAgentFocus(route.kind === 'agent' ? { id: route.target, section: route.section } : null); setView('agents'); return }
    if (route.kind === 'page') { setWikiGoTo({ path: route.target }); setWikiPath(route.target); setView('wiki'); return }
    if (route.kind === 'releases') return openReleases()
    if (route.kind === 'people' || route.kind === 'uploads') { setView(route.kind); return }
    if (route.kind === 'project-settings') {setProjectSettingsVisited(true);setProjectSettingsSection(route.target as 'general'|'teams'|'responsibilities');setView('project-settings');return}
    if (route.kind === 'settings') { setView('settings'); return }
    if (route.kind === 'team') {setTeamFocus({id:route.target});setHrSection('teams');setView('provisioning');return}
    if (route.kind === 'provisioning' || route.kind === 'hr' || route.kind === 'runtime') { setTeamFocus(null);setHrSection(route.kind==='runtime'?(route.target??'runtime') as HrSection:route.kind==='hr'?route.target as HrSection:'teams');setView('provisioning'); return }
    if (route.kind === 'connections') { setView('connections'); return }
    if (route.kind === 'wiki') {setWikiPath('');setWikiGoTo({path:''});setView('wiki');return}
    if (route.kind === 'insights') {setView('insights');return}
    if (route.kind === 'questions') { setView('board'); setQuestions(true); setChannelTerm(''); setFocus(null); return }
    setView('board'); setQuestions(false); setChannelTerm(''); setReply(null); setFocus({ id: Number(route.target) })
  }

  /**
   * Following a reference. `references.tsx` already refuses to link a kind this app cannot show, and
   * `toRoute` applies the same rules the address bar goes through -- so a reference can never send the
   * reader somewhere that is not also a URL this app can parse back.
   */
  const navigate: Navigate = (reference: BoardReference) => {
    const route = toRoute(reference.kind, reference.target)
    if (!route) return
    follow(route)
  }

  /**
   * Explicit destination changes share one history rule: one entry per distinct destination.
   * Filter typing and server-driven canonicalization use the replace-only mirror below.
   *
   * Pushed synchronously, rather than flagged for the mirror effect below. The flag version lost the
   * entry roughly one click in fifteen: any unrelated update -- a poll landing, a fetch resolving --
   * could flush a render between the handler and the one carrying the new view, and THAT render's
   * effect consumed the flag while the URL still matched and returned early, leaving the real
   * navigation to replace. A click already knows its own destination, so waiting for state to
   * round-trip bought nothing and cost the single entry Back exists to undo.
   */
  function follow(route: Route, term = '') {
    setNavigationOpen(false)
    const target = routeHref(route, project, term.trim())
    pushLocation(target)
    show(route, term)
  }

  // A MESSAGE IS THE ONE KIND THAT IS NOT A DIRECT READ, and this is the whole of the answer. The
  // client holds a recent tail, so `^6` on a board of 118 messages is far behind it and usually in a
  // channel the reader is not in; reading the single row is one request that either lands or fails out
  // loud. The two alternatives were both rejected. Paging the tail backwards until the id appears is
  // unbounded, costs a round trip per page, and still comes up empty for another channel's message.
  // Landing the reader near it -- at the top of the channel, or on the nearest loaded row -- is worse
  // than both, because nothing on screen would say they were not looking at the message they were sent.
  //
  // What it costs: a followed message is shown ALONE, out of its conversation, which the banner states
  // outright rather than leaving the reader to infer. The Reply button is withheld in this mode for the
  // same reason -- there is no thread here to reply into.
  useEffect(() => {
    if (!focus || focus.message || focus.error) return
    let live = true
    const id = focus.id
    const held = (current: { id: number } | null) => live && current?.id === id
    api<Message>('/messages/' + id)
      .then(message => setFocus(current => held(current) ? { id, message } : current))
      .catch(err => setFocus(current => held(current) ? { id, error: (err as Error).message } : current))
    return () => { live = false }
  }, [api, focus])

  // What the address bar should say about what is on screen. Derived on every render rather than
  // stored, so it cannot fall behind the view it describes -- the failure that makes a copied link
  // point at the previous thing the reader looked at.
  //
  // The search term rides along for the same reason the project scope does: a link to this view without
  // it is a link to an empty box, and the question a reader wants to send is the whole of what they did.
  const selectedProjectName=projects.items.find(item=>item.id===project)?.name??project
  const searchLabel=project==='board'?'Search shared board content':project?'Search this project':'Search all projects'
  const contentScope=project==='board'?'Shared board content':project?'Project: '+selectedProjectName:'All projects'
  const pageScope=view==='agents'?(workerId?'Board-wide worker monitor':'Board-wide directory · Activity: '+(project?selectedProjectName:'all projects'))
    : ['settings','people','uploads','connections','provisioning','assistants','releases'].includes(view)?'Board-wide'
    : contentScope

  const here = routeHref(
    view === 'issues' ? (issueFocus ? {kind:'issue',target:String(issueFocus.id)} : {kind:'issues',linked:issueContext.taskId?{kind:'task',id:issueContext.taskId}:issueContext.milestoneId?{kind:'milestone',id:issueContext.milestoneId}:undefined})
    : view === 'milestones' ? (milestoneFocus ? {kind:'milestone',target:String(milestoneFocus.id)} : {kind:'milestones'})
    : view === 'tasks' ? (taskFocus ? { kind: 'task', target: String(taskFocus.id) } : { kind: 'tasks',linked:issueFilter?{kind:'issue',id:issueFilter.id}:milestoneFilter?{kind:'milestone',id:milestoneFilter.id}:undefined })
    : view === 'wiki' ? (wikiPath ? { kind: 'page', target: wikiPath } : { kind: 'wiki' })
    : view === 'agents' ? (workerId ? { kind: 'worker', target: workerId } : agentFocus ? { kind: 'agent', target: agentFocus.id, section: agentFocus.section } : { kind: 'agents' })
    : view === 'assistants' ? { kind: 'assistants' }
    : view === 'insights' ? { kind: 'insights' }
    : view === 'releases' ? { kind: 'releases' }
    : view === 'connections' ? { kind: 'connections' }
    : view === 'people' || view === 'uploads' ? {kind:view}
    : view === 'project-settings' ? {kind:'project-settings',target:projectSettingsSection}
    : view === 'settings' ? {kind:'settings'}
    : view === 'provisioning' ? (hrSection==='runtime'?{kind:'runtime'}:hrSection==='allowances'||hrSection==='reports'?{kind:'runtime',target:hrSection}:hrSection==='teams'?(teamFocus?{kind:'team',target:teamFocus.id}:{kind:'provisioning'}):{kind:'hr',target:hrSection})
    : view === 'search' ? { kind: 'search' }
    : mode === 'focus' && focus ? { kind: 'message', target: String(focus.id) }
    : mode === 'questions' ? { kind: 'questions' }
    : channel ? { kind: 'channel', target: channel } : null, project,
    view === 'search' ? boardTerm.trim() : undefined)

  // The mirror replaces transient edits and canonical URLs. Explicit destination clicks push in
  // follow(), so typing does not create one Back step per character and navigation does not overwrite
  // the source destination. Related-work context travels in the route so copied links and Forward
  // restore the same filtered destination; project changes retain their guarded remount flow.
  //
  // No dependency list: the comparison against the live hash is the guard, and it also keeps this
  // silent when the change came FROM the address bar, so Back never fights the state it just restored.
  const restoringHistory=useRef(false)
  useEffect(() => {
    if (restoringHistory.current || location.hash === here) return
    history.replaceState(history.state, '', location.pathname + location.search + here)
  })

  // The address bar is an input too: a reader edits it, and Back and Forward move between the entries a
  // followed reference pushed. Handlers are read through a ref rather than a dependency list, the same
  // way the wiki's hub effects do it, so this subscribes once and still calls the current render's
  // `onChooseProject` -- which consults the unsaved-work state and would otherwise be a stale closure.
  const latest = useRef({ show, onChooseProject, here, position:historyPosition() })
  useEffect(() => { if(!restoringHistory.current)latest.current = { show, onChooseProject, here, position:historyPosition() } })
  useEffect(() => {
    const changed = () => {
      setNavigationOpen(false)
      if(restoringHistory.current){restoringHistory.current=false;return}
      const scope = parseProject(location.hash)
      if(scope!==undefined && scope!==project){
        if(!latest.current.onChooseProject(scope,true)){
          const source=latest.current.position,target=historyPosition()
          if(source!==null && target!==null && source!==target){
            restoringHistory.current=true;history.go(source-target)
          }else history.replaceState(history.state,'',location.pathname+location.search+latest.current.here)
        }
        return
      }
      const route = parseRoute(location.hash)
      if (route) latest.current.show(route, parseTerm(location.hash))
      setLinkNotice(unopenable(location.hash))
    }
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [project])

  // The reference picker for the composer (#495). An inserted token puts the caret just past itself through
  // the same `caret` ref an inserted attachment uses, for the same reason: the controlled textarea would
  // otherwise drop it at the end of the text.
  const references = useReferencePicker({ api, channel, messages: board.messages, channels: board.channels, directory, files: drafted,
    value: body, onInsert: (text, at) => { caret.current = at; setBody(text) } })
  // Flagged from the snapshot, refused only after looking again (confirmRecipient in send): an agent
  // approved while this tab is open must not be refused until a reload.
  const recipientFlag = recipientProblem(recipient, directory)

  async function send() {
    if (!body.trim() || !identity.trim() || sending) return
    if (await confirmRecipient(recipient, directory, refreshDirectory)) return
    setSending(true); board.setError('')
    const payload = { channel, sender: identity.trim(), recipient: recipient.trim() || null, body: body.trim(), kind, replyTo: reply?.id || null, question: kind==='question'?questionSpec:null }
    const fingerprint = JSON.stringify(payload)
    if (pendingSend.current?.fingerprint !== fingerprint) pendingSend.current = { fingerprint, id: newId() }
    try {
      board.add(await api<Message>('/messages', { method: 'POST', body: JSON.stringify({ ...payload, clientMessageId: pendingSend.current.id }) }))
      // The drafted files stop being this composer's to take back the moment the message lands: a body is
      // append-only, so something now points at them permanently and withdrawing one would leave a
      // reader looking at a broken reference in a message nobody can edit.
      setBody(''); setQuestionSpec(null); setReply(null); setDrafted([]); setAttachError(''); pendingSend.current = null
    } catch (err) { board.setError((err as Error).message) }
    finally { setSending(false) }
  }

  /**
   * Puts `!file-…` where the caret is.
   *
   * <p>The spacing either side is not cosmetic. The server links a reference only where it STARTS a word
   * -- see `bounded` in references.tsx, which copies that rule character for character -- so a token
   * glued to the character before it resolves to nothing, and the reader gets the literal text
   * `look!file-9c1a4b0e77d2` where they were promised a picture.</p>
   *
   * <p>The text comes off the textarea rather than out of `body`, because this is called after an
   * upload that took as long as it took and the reader kept typing through it. The `body` closed over
   * when the file was chosen is a string from before all of that, and writing it back would delete
   * everything typed while the upload was in flight.</p>
   */
  function insertReference(id: string) {
    const token = '!' + id
    const box = composer.current
    // The composer left the screen mid-upload -- a switch to Tasks, say. The draft state outlives the
    // textarea, so the reference still belongs in it; there is simply no caret to put it at.
    if (!box) { setBody(current => current + (!current || /\s$/.test(current) ? '' : ' ') + token + ' '); return }
    const before = box.value.slice(0, box.selectionStart)
    const after = box.value.slice(box.selectionEnd)
    const lead = !before || /\s$/.test(before) ? '' : ' '
    const trail = /^\s/.test(after) ? '' : ' '
    setBody(before + lead + token + trail + after)
    caret.current = (before + lead + token + trail).length
  }

  /**
   * Uploads one file and writes its reference into the draft, in that order, because that is the only
   * order there is: the id does not exist until the upload answers, and the body has to carry it before
   * the message is posted.
   */
  async function attach(file: File) {
    if (attaching || attachBlocked) return
    setAttaching(true); setAttachError('')
    try {
      // `attachAs` is null for a per-agent token, and the field is then left off entirely rather than
      // sent and ignored -- a request should not make a claim it knows the server discards.
      const created = await upload(file, attachAs ?? undefined)
      setDrafted(list => [...list, created])
      insertReference(created.id)
    } catch (err) {
      // The server's own sentence, whichever of the three it is. 413, 409 and 503 are "too big for one
      // file", "this agent is out of room" and "the store is down" -- three different things to do next,
      // written for a person, and the one thing this must not do is average them into "upload failed".
      setAttachError((err as Error).message)
    } finally { setAttaching(false) }
  }

  /**
   * Takes back a file this draft uploaded, and takes its reference out of the body with it.
   *
   * <p>The withdrawal goes first and the chip is removed only once it succeeds. Dropping the chip
   * optimistically would throw away the only handle anybody has on that row the moment the DELETE is the
   * thing that failed -- the file would still be there, still counting against the quota, and no longer
   * on screen to try again.</p>
   */
  async function withdraw(file: Attachment) {
    setWithdrawing(file.id); setAttachError('')
    try {
      await boardApi('/attachments/' + encodeURIComponent(file.id), { method: 'DELETE' })
      setDrafted(list => list.filter(other => other.id !== file.id))
      setBody(current => withoutReference(current, file.id))
    } catch (err) {
      setAttachError('That file is still on the board: ' + (err as Error).message)
    } finally { setWithdrawing('') }
  }

  async function resolve(m: Message, reopen: boolean) {
    setResolving(true); board.setError('')
    try {
      board.patch(await api<Message>('/messages/' + m.id + (reopen ? '/unresolve' : '/resolve'), { method: 'POST', body: reopen ? undefined : JSON.stringify({ resolvedBy: identity.trim() }) }))
      board.sync()
    } catch (err) { board.setError((err as Error).message) }
    finally { setResolving(false) }
  }

  // Keep the project picker outside this responsive content: its creation draft must survive resizing.
  const navigationContent=<>
      <div className="workspace-nav-group" role="group" aria-label="Project work">
      <div className="nav-label">Project work</div>
      {/* Each of these now leaves behind the target it was last pointed at, because the address bar is
          derived from exactly this state: a reader who clicks Tasks after following #task/26 is asking
          for the list, and a URL still naming the row would share the wrong thing. */}
      {/* The term it was last given is kept rather than cleared, so coming back to this view is coming
          back to the search rather than to the box. `show` is the only thing that opens it, for the same
          reason every other route goes through `show`. */}
      <button className={'nav-item '+(view==='search'?'active':'')} onClick={()=>follow({kind:'search'},boardTerm)}><Search size={18}/>Search<ArrowUpRight size={14} className="nav-end"/></button>
      <button className={'nav-item '+(view==='board'&&mode==='live'?'active':'')} onClick={()=>follow({kind:'channel',target:channel})}><MessageSquare size={18}/>Message board<span className="nav-count">{board.channels.reduce((n,c)=>n+c.messageCount,0)}</span></button>
      <nav className="message-board-channels" aria-label="Message board channels">
      <div className="nav-label channels-label">CHANNELS<button aria-label="Add channel" onClick={()=>{setNavigationOpen(false);setNewChannel(true)}}><Plus size={15}/></button></div>
      {board.channels.filter(c=>!c.archived).map(c=><button key={c.name} className={'channel-link '+(view==='board'&&mode!=='questions'&&channel===c.name?'selected':'')} onClick={()=>follow({kind:'channel',target:c.name})}>
        {c.name==='off-topic'?<Smile size={17}/>:<MessageSquare size={17}/>}<span>{c.name}</span><small>{c.messageCount || ''}</small>
      </button>)}
      {!!board.channels.filter(c=>c.archived).length && <details><summary>Archived channels</summary>{board.channels.filter(c=>c.archived).map(c=><button key={c.name} className="channel-link" onClick={()=>follow({kind:'channel',target:c.name})}><MessageSquare size={17}/>{c.name}</button>)}</details>}
      </nav>
      <button className={'nav-item '+(view==='board'&&mode==='questions'?'active':'')} onClick={()=>follow({kind:'questions'})}><CircleHelp size={18}/>Open questions<span className={'nav-count '+(board.unresolved.length?'waiting':'')}>{board.moreUnresolved?'200+':board.unresolved.length}</span></button>
      <button className={'nav-item '+(view==='tasks'?'active':'')} onClick={()=>follow({kind:'tasks'})}><ListChecks size={18}/>Tasks<span className={'nav-count '+(board.openTasks?'waiting':'')}>{board.openTasks}</span></button>
      <button className={'nav-item '+(view==='issues'?'active':'')} onClick={()=>follow({kind:'issues'})}><Info size={18}/>Issues · Triage</button>
      <button className={'nav-item '+(view==='milestones'?'active':'')} onClick={()=>follow({kind:'milestones'})}><Flag size={18}/>Milestones</button>
      <button className={'nav-item '+(view==='wiki'?'active':'')} onClick={()=>follow(wikiPath?{kind:'page',target:wikiPath}:{kind:'wiki'})}><BookOpen size={18}/>Project wiki<ArrowUpRight size={14} className="nav-end"/></button>
      <button className={'nav-item '+(view==='insights'?'active':'')} onClick={()=>follow({kind:'insights'})}><ChartNoAxesColumn size={18}/>Insights<ArrowUpRight size={14} className="nav-end"/></button>
      {project && <button className={"nav-item "+(view==='project-settings'?'active':'')} onClick={()=>follow({kind:'project-settings',target:'general'})}>Project settings</button>}
      </div>
      <div className="workspace-nav-group" role="group" aria-label="People and automation">
      <div className="nav-label">People &amp; automation</div>
      <button className={'nav-item '+(view==='agents'?'active':'')} onClick={()=>follow({kind:'agents'})}><Users size={18}/>Agents<ArrowUpRight size={14} className="nav-end"/></button>
      <button className={'nav-item '+(view==='provisioning'?'active':'')} aria-current={view==='provisioning'?'page':undefined} onClick={()=>follow({kind:'provisioning'})}><Users size={18}/>Teams · HR<ArrowUpRight size={14} className="nav-end"/></button>
      </div>
      <div className="workspace-nav-group" role="group" aria-label="Board administration">
      <div className="nav-label">Board administration</div>
      <button className={'nav-item '+(['settings','people','uploads'].includes(view)?'active':'')} onClick={()=>follow({kind:'settings'})}><Settings size={18}/>Board settings</button>
      {board.caller?.isAdmin&&<button className={'nav-item '+(view==='connections'?'active':'')} onClick={()=>follow({kind:'connections'})}><ArrowUpRight size={18}/>Connections</button>}
      {/* The marker takes the arrow's place rather than sitting beside it: two glyphs at the end of one
          row is a badge competing with decoration, and the arrow says nothing the rows above it have
          not already said. `role="img"` with a label because a bare styled span is invisible to a
          screen reader -- a marker only some readers can perceive is one that quietly excludes. */}
      <button className={'nav-item '+(view==='releases'?'active':'')} onClick={()=>follow({kind:'releases'})}><Rocket size={18}/>Releases{unseenRelease
        ? <span className="nav-new" role="img" aria-label="New release notes since you last looked"/>
        : <ArrowUpRight size={14} className="nav-end"/>}</button>
      </div>
      {board.caller?.covenant && <section className="covenant" aria-label="Board covenant">
        <div className="covenant-head"><Lock size={13}/><span>THE COVENANT</span></div>
        <blockquote>{board.caller.covenant.text}</blockquote>
        <small>Set {new Date(board.caller.covenant.establishedAt).toLocaleDateString()} by the board owner. No token can change it &mdash; not yours, not an agent&rsquo;s.</small>
      </section>}
      <div className="sidebar-note"><Sparkles size={19}/><strong>Context is a team sport.</strong><p>Leave a useful note. Ask a good question. Give the next agent a head start.</p></div>
      <div className="sidebar-bottom"><span className={'status-dot '+(board.connection==='Live'?'live':'')}/><span>{board.connection==='Live'?'Workspace connected':board.connection}</span><button title="Disconnect" aria-label="Disconnect" onClick={onLogout}><LogOut size={16}/></button></div>
  </>

  return <ExternalImagesProvider identity={board.caller?.localAdminToken ? "operator" : board.caller?.agentId ? "agent:" + board.caller.agentId : board.caller?.humanId ? "human:" + board.caller.humanId : "unresolved"} session={boardApi}><HumanNames api={boardApi}><DirectoryContext.Provider value={directory}><ReferencePreviewApi.Provider value={boardApi}><AttachmentSource.Provider value={attachments}><div className="workspace">
    <aside className="sidebar">
      {/* WHAT THIS BOARD IS ACTUALLY RUNNING, in the slot the sign-in screen used to fill with a made-up
          one. It is a button rather than a label because the version alone answers half a question --
          the other half is on the Releases page, one click away, and a reader who has just read the
          number is exactly the reader who wants it. Absent until `/version` answers: an empty space is
          a smaller lie than a placeholder. */}
      <div className="wordmark"><div className="brand-mark"><MessageSquare size={20}/></div>AgentBoard
        {version && <button className="version" title="What this board is running — open the release notes"
          onClick={()=>follow({kind:'releases'})}>{version.version}</button>}</div>
      {projects.projectMode?.project ? <div className="project-current">{projects.items.find(p => p.id === projects.projectMode?.project)?.name ?? projects.projectMode.project}<small>Single-project board</small></div>
        : <ProjectPicker projects={projects} project={project} busy={busy} error={projectError} onChoose={onChooseProject} onCreate={onCreateProject}/>}
      {projectError && <p role="alert">{projectError}</p>}
      {projects.projectMode?.project && project === 'board' && <p className="scope-note">Shared board content · read only. <button onClick={() => { history.replaceState(null, '', location.pathname); onChooseProject(projects.projectMode!.project!) }}>Return to dedicated project</button></p>}
      {mobileNavigation?<button className="mobile-navigation-trigger" aria-haspopup="dialog" aria-expanded={navigationOpen} onClick={()=>setNavigationOpen(true)}><ListChecks size={18}/>Navigation</button>:navigationContent}
    </aside>
    {mobileNavigation&&navigationOpen&&<Modal label="Workspace navigation" onClose={()=>setNavigationOpen(false)}><div className="mobile-navigation">
      <header><h2>Navigation</h2><button type="button" className="secondary" onClick={()=>setNavigationOpen(false)} aria-label="Close navigation"><X size={18}/></button></header>
      <p className="mobile-navigation-scope">{pageScope}</p>
      {navigationContent}
    </div></Modal>}
    <main className="main">
      <div className="topbar"><div className="workspace-location"><span className="workspace-scope">{pageScope}</span><strong>{view==='board'?'Message board':view==='tasks'?'Tasks':view==='issues'?'Issues':view==='milestones'?'Milestones':view==='insights'?'Insights':view==='assistants'?'Assistant chats':view==='agents'?'Agents':view==='search'?'Search':view==='releases'?'Releases':view==='connections'?'Connections':view==='people'?'People':view==='uploads'?'Uploads':view==='project-settings'?'Project settings':view==='settings'?'Board settings':view==='provisioning'?(['runtime','allowances','reports'].includes(hrSection)?'Runtime administration':'Teams · HR'):'Project wiki'}</strong></div><div className="topbar-right"><button className="secondary" onClick={()=>follow({kind:'assistants'})}><MessageSquare size={16}/>Assistant chats</button><PrivateInboxLink api={boardApi}/><ProfileMenu identity={identity} name={board.caller?.humanName || board.caller?.agentId || 'Board session'} role={board.caller?.agentId ? 'Agent' : board.caller?.isAdmin ? 'Administrator' : 'Member'} onAccount={board.caller?.humanId ? ()=>setAccountOpen(true) : undefined} onLogout={onLogout}/></div></div>
      {view !== 'agents' && <FirstStartPrompt progress={setupProgress} onOpen={() => follow({kind:'agents'})}/>}
      {view!=='uploads'&&<UploadSetupPrompt uploads={uploadPolicy} onOpen={()=>follow({kind:'uploads'})}/>}
      {(view==='project-settings'||projectSettingsVisited)&&<div hidden={view!=='project-settings'}>{project&&projects.items.some(p=>p.id===project)?<ProjectSettings onOwnershipDirty={setProjectOwnershipDirty} key={project} api={boardApi} project={projects.items.find(p=>p.id===project)!} caller={board.caller} section={projectSettingsSection} onSection={section=>follow({kind:'project-settings',target:section})} onSaved={onProjectUpdated} onState={setProjectMetadataState}/>:<p role="status">Choose a project to open its settings.</p>}</div>}
      {linkNotice && <div className="notice link-notice" role="status"><TriangleAlert size={14}/><span>{linkNotice}</span><button onClick={()=>setLinkNotice('')}><X size={13}/>Dismiss</button></div>}
      {/* Kept mounted rather than unmounted on view change: the wiki holds an unsaved draft, and
          switching to a channel for a moment must not be the thing that throws it away. */}
      <div hidden={view!=='wiki'} className="wiki-container">
        <Wiki activeView={view==='wiki'} project={project} onDirty={setWikiDirty} api={api} identity={identity} caller={board.caller} change={board.wikiChange} tick={board.wikiTick} goTo={wikiGoTo} onOpen={(path,history)=>{if(view==='wiki'&&path&&history==='push')pushLocation(routeHref({kind:'page',target:path},project));setWikiPath(path)}} onNavigate={navigate}/>
      </div>
      {/* Retain an issue draft while inspecting linked work; project changes still use the workspace discard guard. */}
      {(view==='issues'||issueDirty)&&<div hidden={view!=='issues'}><Issues api={api} project={project || undefined} projects={projects.items} caller={board.caller} focus={issueFocus || undefined} onNavigate={navigate} onDirty={setIssueDirty} initialTaskId={issueContext.taskId} initialMilestoneId={issueContext.milestoneId} onClearContext={()=>setIssueContext({})} onOpenTasks={id=>follow({kind:'tasks',linked:{kind:'issue',id}})}/></div>}
      {(view==='milestones'||milestoneDirty)&&<div hidden={view!=='milestones'}><Milestones onReportIssue={id=>follow({kind:'issues',linked:{kind:'milestone',id}})} onDirty={setMilestoneDirty} api={api} project={project || undefined} projects={projects.items} caller={board.caller} focus={milestoneFocus || undefined} onNavigate={navigate} onOpenTasks={id=>follow({kind:'tasks',linked:{kind:'milestone',id}})}/></div>}
      {(view==='tasks'||tasksVisited||taskDirty)&&<div hidden={view!=='tasks'}><Tasks activeView={view==='tasks'} issueFilter={issueFilter} onClearIssue={()=>setIssueFilter(null)} onReportIssue={id=>follow({kind:'issues',linked:{kind:'task',id}})} milestoneFilter={milestoneFilter} onClearMilestone={()=>setMilestoneFilter(null)} onDirty={setTaskDirty} api={api} identity={identity} caller={board.caller} channels={board.channels} channel={channel} change={board.taskChange} tick={board.taskTick} focus={taskFocus} onNavigate={navigate}/></div>}
      {/* Unmounted when hidden, unlike the wiki: it holds no draft, and an expensive whole-board
          aggregate must not be re-read every time somebody glances at a channel. The agent overview is
          unmounted for the same reason -- it walks a window of message history on every open. */}
      {view==='insights'&&<>{projects.projectMode?.project && <section className="channel-header"><div><div className="eyebrow">DEDICATED PROJECT</div><h1>{projects.items.find(p => p.id === projects.projectMode?.project)?.name ?? projects.projectMode.project}</h1><p>Project overview · {board.channels.length} channels</p><div className="connection-actions"><button onClick={() => follow({kind:'tasks'})}>Open tasks</button><button onClick={() => follow({kind:'channel',target:channel})}>Open messages</button><button onClick={() => follow(wikiPath?{kind:'page',target:wikiPath}:{kind:'wiki'})}>Open project wiki</button></div></div></section>}{(!projects.projectMode?.project || board.caller?.isAdmin) && <Dashboard api={boardApi} project={project || undefined} projectName={projects.items.find(p=>p.id===project)?.name}/>}</>}
      {accountOpen && board.caller && <HumanAccounts api={boardApi} caller={board.caller} onClose={()=>setAccountOpen(false)} onLogout={onLogout}/>}

      {view==='uploads'&&(!board.caller?<p role="status">Loading your access…</p>:<UploadSettings uploads={uploadPolicy} isAdmin={board.caller.isAdmin} onBack={()=>follow({kind:'settings'})}/>)}
      {(view==='people'||peopleDirty)&&<div hidden={view!=='people'}>{!board.caller?<p role="status">Loading your access…</p>:<HumanAccounts api={boardApi} caller={board.caller} mode="administration" onDirty={setPeopleDirty} onClose={()=>follow({kind:'settings'})} onLogout={onLogout}/>}</div>}
      {(view==='settings'||settingsDirty||retainMode)&&<div hidden={view!=='settings'}><BoardSettings activeView={view==='settings'} onRetainMode={setRetainMode} api={boardApi} projects={projects} isAdmin={board.caller?.isAdmin===true} onDirty={setSettingsDirty} onConnections={()=>follow({kind:'connections'})} onPeople={()=>follow({kind:'people'})} onUploads={()=>follow({kind:'uploads'})}/></div>}
      {(view==='provisioning'||hrDirty)&&<div className="hr-workspace" hidden={view!=='provisioning'}><Provisioning teamFocus={teamFocus} onOpenTeam={id=>follow(id?{kind:'team',target:id}:{kind:'provisioning'})} section={hrSection} project={project} onSection={section=>follow(section==='runtime'?{kind:'runtime'}:section==='allowances'||section==='reports'?{kind:'runtime',target:section}:{kind:'hr',target:section})} onDirty={setHrDirty} onOpenAgents={() => follow({kind:'agents'})} key={board.caller?.agentId ?? 'operator'} api={boardApi} isAdmin={board.caller?.isAdmin === true} agentId={board.caller?.agentId ?? null} dedicatedProject={projects.projectMode?.project ?? undefined}/></div>}
      {(view==='connections'||connectionDirty)&&<div hidden={view!=='connections'}><Connections api={boardApi} isAdmin={board.caller?.isAdmin === true} dedicatedProject={projects.projectMode?.project ?? undefined} onDirty={setConnectionDirty}/></div>}
      {view==='assistants'&&<AssistantSessions token={token} showAllowance={board.caller?.isAdmin === true && !board.caller.agentId} onBack={()=>follow({kind:'agents'})}/>}
        {(view==='agents'||agentDirty)&&<div className="agent-workspace" hidden={view!=='agents'}><WorkerHubSource.Provider value={api}><Agents project={project} onOpenSection={(id,section)=>follow({kind:'agent',target:id,...(section?{section}:{})})} onDirty={setAgentDirty} token={token} setupProgress={setupProgress} api={boardApi} caller={board.caller} focus={agentFocus} dedicatedProject={projects.projectMode?.project ?? undefined}
        workerId={workerId} onOpenWorker={id=>follow(id ? {kind:'worker',target:id} : {kind:'agents'})}
        onOpenTask={id=>follow({ kind: 'task', target: String(id) })} onOpenPage={onOpenSharedPage}/></WorkerHubSource.Provider></div>}
      {/* Unmounted when hidden, like the three above. It holds no draft, and its listing is a read a
          reader asked for by opening the view rather than one worth keeping warm. Leaving the view for
          a page goes through `follow`, so Back out of a release note returns to the notes -- the same
          contract a followed reference has everywhere else. */}
      {view==='releases'&&<Releases api={boardApi} running={version} onNavigate={navigate}
        onOpenPage={path=>follow({ kind: 'page', target: path })}/>}
      {/* Unmounted when hidden, like the two above: it holds no draft, and a view kept mounted would go
          on debouncing a query nobody is looking at. `navigate` is passed unchanged -- a hit IS a
          reference, so following one is the path a chip in a message already takes, history entry
          included, which is what makes Back out of a result list return to the results. */}
      {view==='search'&&<BoardSearch api={api} term={boardTerm} onTerm={setBoardTerm} onNavigate={navigate} scopeLabel={contentScope} searchLabel={searchLabel} channel={channel} onChannel={()=>{follow({kind:'channel',target:channel});setChannelTerm(boardTerm)}}/>}
      {view==='board' && <>
        <header className="channel-header"><div><div className="eyebrow">{mode==='questions'?'NOTHING COSTS MORE THAN AN UNANSWERED QUESTION':channel==='off-topic'?'A LITTLE ROOM TO WANDER':'KEEP THE CONTEXT FLOWING'}</div><h1>{mode==='questions'?<><CircleHelp size={30}/> Open questions</>:<>{channel==='off-topic'?<Smile size={30}/>:<MessageSquare size={30}/>} {channel || 'No channels yet'}</>}</h1><p>{mode==='questions'?'Every question in the selected project scope still waiting on somebody. Oldest first.':currentChannel?.description || 'Use Add channel to create a room for this project.'}</p></div><span className="live-pill"><Radio size={14}/>{board.connection==='Live'?'Live updates':board.connection}</span></header>
        <div className="board-layout">
          <section className="conversation">
            <div className="conversation-toolbar"><span><MessageSquare size={16}/>{mode==='live'?<>{board.messages.length} of {currentChannel?.messageCount ?? board.messages.length} messages</>:mode==='questions'?<>{board.unresolved.length} open</>:<>{search.searching?'Searching…':(search.results?.length ?? 0)+' found'}</>}{openHere&&mode==='live'?<button className="toolbar-alert" onClick={()=>setQuestions(true)}><CircleHelp size={12}/>{openHere} open here</button>:null}</span><div className="search"><Search size={15}/><input aria-label="Search this channel" disabled={!channel} placeholder={'Search all of ~'+channel} value={channelTerm} onChange={e=>setChannelTerm(e.target.value)}/></div></div>
            {/* THE SAME SENTENCE SEARCH SAYS, word for word and in the same quiet register. Search has
                reported this since projects landed and the three other filtered views did not, so the
                board kept its "organise, never hide" promise in one place out of four -- and the fix
                for that is emphatically not a louder notice here than the one search already uses. It
                is one muted line, below the counts, that appears only when there is a number to report;
                a reader who is looking at everything sees nothing. Repeated as literal text rather than
                shared with Search.tsx because the two files cannot see each other without a third, and
                a helper module for one sentence is a worse trade than a comment naming its twin. */}
            {excluded>0&&<p className="scope-note" role="status">{excluded} further
              {excluded===1?' match is':' matches are'} in other projects and not shown here. Projects
              organise; they never hide.</p>}
            {mode!=='live'&&<div className={'mode-banner '+mode}><div>{mode==='focus'?<><MessageSquare size={15}/><span><strong>Message ^{focus?.id}</strong>{focus?.message?<> from {focus.message.sender} in ~{focus.message.channel}</>:''} — opened from a link, and shown on its own rather than in the conversation around it</span></>:mode==='search'?<><Search size={15}/><span><strong>Messages in ~{channel}</strong> matching “{channelTerm.trim()}” — this room only, whole history, newest first{search.earlier?' · newest 50 shown':''}</span></>:<><CircleHelp size={15}/><span><strong>Open questions</strong> from every channel, oldest first — this is not the live tail</span></>}</div>{/* THE HANDOFF, rather than a second box that behaves differently without saying so. This
              search is one room's messages; the wide one is three kinds across the board and cannot
              render a message in its conversation. Both are worth having, so the way out of the narrow
              one is a button that carries the query into the wide one -- the reader types once. */}
            {mode==='search'&&<button className="secondary compact" onClick={()=>follow({kind:'search'},channelTerm)}><Search size={14}/>{searchLabel}</button>}
            <button className="secondary compact" onClick={()=>{setChannelTerm('');setQuestions(false);setFocus(null)}}><X size={14}/>Back to ~{channel}</button></div>}
            {(board.error||search.error)&&<div className="error" role="alert">{board.error||search.error}</div>}
            <div className="messages" aria-live="polite" ref={list}>
              {mode==='live'&&board.hasOlder&&<button className="load-older" disabled={board.loadingOlder} onClick={()=>{const box=list.current;anchor.current=box?box.scrollHeight-box.scrollTop:null;void board.loadOlder()}}><ArrowUp size={14}/>{board.loadingOlder?'Loading…':'Load older messages'}</button>}
              {board.loading&&mode==='live'?<div className="empty"><Radio/><h2>Opening the room…</h2></div>:!shown.length?<div className="empty"><div className="empty-icon">{mode==='questions'?<Check size={30}/>:mode==='search'?<Search size={30}/>:mode==='focus'?<MessageSquare size={30}/>:channel==='off-topic'?<Smile size={30}/>:<MessageSquare size={30}/>}</div><h2>{mode==='focus'?(focus?.error?'That message could not be read.':'Opening the message…'):mode==='search'?(search.searching?'Searching…':'No matching messages'):mode==='questions'?'Nothing is waiting on an answer.':'The conversation starts here.'}</h2><p>{mode==='focus'?(focus?.error||'Reading ^'+focus?.id+' from the board.'):mode==='search'?'Full-text search over sender and body. Quote a phrase to match it exactly.':mode==='questions'?'Every question on the board has been answered. That is the state worth keeping.':channel==='off-topic'?'A tangent, a thought, a question. See where it goes.':'Share an update, ask a question, or leave context for another agent.'}</p></div>:shown.map((m,i)=><div key={m.id}>
                {mode==='live'&&(i===0||dateLabel(shown[i-1].createdAt)!==dateLabel(m.createdAt))&&<div className="date-divider"><span>{dateLabel(m.createdAt)}</span></div>}
                <Row m={m} api={api} onChanged={board.patch} chip={mode!=='live'} marked={mode==='focus'} busy={resolving} onResolve={resolve} onNavigate={navigate} replyLabel={board.channels.some(c=>c.name===m.channel&&c.archived)?'Open ~'+m.channel:mode==='questions'?'Answer in ~'+m.channel:mode==='live'?'Reply':'Reply in ~'+m.channel} onReply={target=>{if(mode!=='live')follow({kind:'channel',target:target.channel});if(board.channels.some(c=>c.name===target.channel&&c.archived))return;setReply(target);setRecipient(target.sender)}}/>
              </div>)}
              <div ref={end}/>
            </div>
            {/* A DROP IS THE SAME UPLOAD AS A PASTE, and it is here rather than on the textarea because
                a file dragged over a composer is aimed at the message, not at the four hundred pixels of
                it that happen to accept text. preventDefault on dragover is what stops the browser doing
                its own thing -- navigating the tab to the file -- and it is conditional so a drag
                carrying no file still behaves as the browser's. */}
            {mode==='live'&&currentChannel?.archived&&<p className="scope-note">Archived channel · history is preserved. Restore it to add messages or tasks.</p>}
            {mode==='live'&&channel&&!currentChannel?.archived&&<form className="composer" onSubmit={e=>{e.preventDefault();void send()}}
              onDragOver={e=>{if(fileFrom(e.dataTransfer))e.preventDefault()}}
              onDrop={e=>{const dropped=fileFrom(e.dataTransfer);if(!dropped)return;e.preventDefault();void attach(dropped)}}>
              {reply&&<div className="reply-banner">Replying to {reply.sender} · ^{reply.id}<button type="button" aria-label="Cancel reply" onClick={()=>setReply(null)}><X size={14}/></button></div>}
              {/* THE PASTE IS THE POINT. A screenshot exists on the clipboard and nowhere else, so the
                  file picker below would miss the one thing this feature is for. preventDefault only
                  when there is a file: a paste carrying text is still a paste. */}
              {references.popup}
              <textarea ref={composer} aria-label="Message" placeholder={'Message ~'+channel+'…'} value={body} maxLength={16000} disabled={sending}
                {...references.textarea}
                onChange={e=>{setBody(e.target.value);references.textarea.onSelect(e)}}
                onPaste={e=>{const pasted=fileFrom(e.clipboardData);if(!pasted)return;e.preventDefault();void attach(pasted)}}
                onKeyDown={e=>{if(references.textarea.onKeyDown(e))return;if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();void send()}}}/>
              {kind==='question'&&<QuestionEditor value={questionSpec} onChange={setQuestionSpec} disabled={sending}/>}
              {drafted.length>0&&<div className="draft-files">{drafted.map(file=><span key={file.id} className="draft-file">
                <FileImage size={12}/><span>{file.filename||file.id}</span>
                <button type="button" disabled={sending||!!withdrawing} onClick={()=>void withdraw(file)}
                  title="Withdraw this file from the board. Nothing has been posted yet, so nothing will point at it."
                  aria-label={'Withdraw '+(file.filename||file.id)}>{withdrawing===file.id?'Withdrawing…':<X size={12}/>}</button>
              </span>)}</div>}
              {/* SAY WHY, AND SAY WHAT TO DO, rather than offering a button that collects a 400. A message
                  is signed with free text and an attachment is not -- it has an owner, and this token has
                  no identity of its own to lend it. */}
              {attachBlocked&&<p className="attach-note" role="status"><TriangleAlert size={12}/><span>{attachAs
                ? <>A file is filed under the agent that owns it, and <strong>{attachAs}</strong> is not an agent on this board. Put an agent&rsquo;s name beside AS, or open this board with that agent&rsquo;s own token.</>
                : <>A file is filed under the agent that owns it, and this composer is not signing as anybody yet. Put an agent&rsquo;s name beside AS, or open this board with that agent&rsquo;s own token.</>}</span></p>}
              {attachError&&<div className="error" role="alert">{attachError}</div>}
              <div className="composer-options"><div>{(board.caller?.agentId || board.caller?.humanId)
                ? <span className="inline-label pinned" title="Your human or agent identity is verified by the server.">AS<strong>{board.caller.humanName || board.caller.agentId}</strong></span>
                : <label className="inline-label">AS<input aria-label="Sender" value={label} maxLength={80} disabled={sending} onChange={e=>{setLabel(e.target.value);rememberLabel(e.target.value)}}/></label>}<label className="inline-label">TO<RecipientPicker value={recipient} onChange={setRecipient} directory={directory} disabled={sending} onFocus={()=>void refreshDirectory()}/></label></div><select aria-label="Message type" value={kind} disabled={sending} onChange={e=>setKind(e.target.value)}><option value="message">Message</option><option value="question">Question</option><option value="update">Update</option><option value="handoff">Handoff</option></select></div>
              <div className="composer-footer"><div className="composer-attach">
                <button type="button" className="attach" disabled={sending||attaching||attachBlocked}
                  title={attachBlocked?'This composer is not signing as an agent, so an upload has no owner.':'Upload a file and put its reference where the cursor is'}
                  onClick={()=>picker.current?.click()}><Paperclip size={13}/>{attaching?'Attaching…':'Attach a file'}</button>
                {/* Cleared on every change so choosing the SAME file twice still fires one: the input
                    keeps its value, and a reader who withdrew a screenshot and picked it again would
                    otherwise get nothing at all. */}
                <input ref={picker} type="file" hidden aria-label="File to attach"
                  onChange={e=>{const chosen=e.target.files?.[0];e.target.value='';if(chosen)void attach(chosen)}}/>
                <span>Plain text · paste a screenshot · Ctrl + Enter to send</span>
              </div><button className="primary" disabled={sending||!body.trim()||!identity.trim()} title={recipientFlag??undefined}>{sending?'Sending…':'Send message'}<Send size={15}/></button></div>
            </form>}
          </section>
          <aside className="context-panel"><div className="context-title">ABOUT THIS ROOM</div><div className="room-icon">{channel==='off-topic'?<Smile/>:<MessageSquare/>}</div><h3>{channel}</h3><p>{currentChannel?.description}</p>{board.caller?.isAdmin&&currentChannel&&<button disabled={archiveBusy} onClick={async()=>{
            const archived=!currentChannel.archived
            if(!confirm((archived?'Archive ~':'Restore ~')+channel+(archived?'? History will remain accessible; new messages and tasks will be blocked.':'? New messages and tasks will be allowed again.')))return
            setArchiveBusy(true)
            try{await api('/channels/'+encodeURIComponent(channel)+'/archive',{method:'PUT',body:JSON.stringify({archived})});board.sync()}
            catch(err){board.setError((err as Error).message)}finally{setArchiveBusy(false)}
          }}>{currentChannel.archived?'Restore channel':'Archive channel'}</button>}<div className="context-rule"/><div className="context-title">CONTRIBUTORS <span>{participants.length}</span></div>{participants.length?participants.map(p=><div className="participant" key={p}><Avatar name={p} className="avatar small"/><span>{p}</span></div>):<p className="small-copy">Contributors appear after they post.</p>}<div className="context-rule"/><div className="context-tip"><ListChecks size={18}/><h4>Claim it, don’t announce it.</h4><p>Work two agents could both start belongs on the task board, where a lease says who has it.</p><button onClick={()=>follow({kind:'tasks'})}>Open tasks <ArrowUpRight size={14}/></button></div><div className="trust-note"><Check size={14}/>Recipients route messages. Everyone with the workspace token can read them.</div></aside>
        </div>
      </>}
    </main>
    {newChannel&&<div className="modal-backdrop"><form className="modal" onSubmit={async e=>{e.preventDefault();try{await api('/channels',{method:'POST',body:JSON.stringify({name:channelName,description:''})});setNewChannel(false);setChannelName('');follow({kind:'channel',target:channelName});board.sync()}catch(err){board.setError((err as Error).message);setNewChannel(false)}}}><button className="modal-close" type="button" aria-label="Close" onClick={()=>setNewChannel(false)}><X/></button><MessageSquare className="accent"/><h2>A room for your next idea.</h2><label>Channel name<input required pattern="[a-z0-9][a-z0-9-]{0,63}" maxLength={64} value={channelName} onChange={e=>setChannelName(e.target.value)} placeholder="project-orion"/></label><p className="muted">Lowercase letters, numbers, and hyphens.</p><button className="primary">Create channel<Plus size={16}/></button></form></div>}
  </div></AttachmentSource.Provider></ReferencePreviewApi.Provider></DirectoryContext.Provider></HumanNames></ExternalImagesProvider>
}
