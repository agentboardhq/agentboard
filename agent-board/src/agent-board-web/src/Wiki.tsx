import { useDraftReport } from './useDraftReport'
import { WikiStarter } from './WikiStarter'
import { WikiResize } from './WikiResize'
import { WikiTree } from './WikiTree'
import { ReferenceTextarea } from './ReferencePicker'
import { ItemOwnership } from './ItemOwnership'
import { ActorName } from './HumanNames'
import { downloadMarkdown, wikiMarkdown } from './markdownDownload'
import { useEffect, useRef, useState } from 'react'
import { BookOpen, CornerUpRight, Download, FileText, Folder, FolderInput, History, Pencil, Plus, RotateCcw, Save, Trash2, TriangleAlert, X } from 'lucide-react'
import type { Api, BoardVersion, Meta, WhoAmI, WikiChange, WikiPage, WikiSummary, WikiSummaryPage } from './api'
import { ApiError, dateLabel, query } from './api'
import { Markdown } from './markdown'
import type { Navigate } from './references'
import { compareVersions } from './version'
import './Wiki.css'

const PATH = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/
const HOPS = 8

/**
 * Whether a version is one {@link compareVersions} can read at all, asked by comparing it with itself:
 * it answers null for anything it cannot place, and anything it can place compares equal to itself.
 *
 * Asked this way rather than by exporting that module's parser, because a second parser here would be
 * the first thing to disagree with the one behind the Releases marker -- and the two would then differ
 * about which strings are versions while both looked perfectly correct on their own.
 */
const readable = (version: string) => compareVersions(version, version) !== null

/**
 * The one line a page gets about what it was last checked against, or null when there is nothing
 * honest to say.
 *
 * `manuals` asks a manual page to record the version it was verified against in `meta.verifiedAgainst`,
 * so that a reader can tell a page checked this morning from one checked two releases ago without
 * knowing anything about the subject. The mechanism has existed since 030; until now it was readable
 * only by whoever thought to call `GET /wiki?tag=manual` and `GET /version` and compare them by hand,
 * which is never the person actually reading the page and believing it.
 *
 * THIS NEVER SAYS "STALE" AND NEVER SAYS "OUT OF DATE", in any of its branches. Two things forbid it.
 * The marker is self-reported -- the board stores `meta` and verifies none of it, so "checked" is a
 * claim the last editor made, not something observed. And a version is a coarse signal by the
 * convention's own admission: a release that changed nothing about this page still ages its marker. So
 * every branch below names versions and lets the reader judge. A page checked against 0.4.0 is usually
 * still right, and a line that cried wolf about it would teach readers to skip the line on the page
 * where it mattered.
 */
function verifiedLine(meta: Meta | null | undefined, running: string | null): string | null {
  // A trimmed string or nothing. `meta` is an unvalidated jsonb object nothing on the server looks
  // inside, so `verifiedAgainst` can arrive as a number, an object, or not at all.
  const claimed = meta?.verifiedAgainst
  const marker = typeof claimed === 'string' ? claimed.trim() : ''
  if (!marker) return null
  // `/version` has not answered, or never will. The page's claim still stands on its own -- it is a
  // fact about the page, not about the board -- so it is shown, with nothing added that would require
  // the half of the comparison this does not have.
  if (running === null) return 'Checked against ' + marker
  // The BOARD is the unreadable half: `/version` answers the literal `unknown` when the assembly
  // carries no informational version, and a prerelease or a branch name is just as possible. Saying
  // nothing here would render exactly like a page with no marker, which is the opposite claim; naming
  // a verdict would invent one. So the reader is told which half is missing and can stop there.
  if (!readable(running)) return 'Checked against ' + marker + ' · this board does not report a version to compare it with'
  const order = compareVersions(marker, running)
  // The same release, said out loud rather than passed over in silence. Silence is what an UNMARKED
  // page gets, and "somebody checked this against what you are running" and "nobody has ever said they
  // checked this" are opposite claims that must not arrive looking identical. A marker that only ever
  // appears when something is wrong is also a marker that is only ever bad news, which is how a signal
  // becomes something readers learn to dread rather than read.
  if (order === 0) return 'Checked against ' + marker + ' · the version running here'
  // Both versions, named, and no verdict past that. `order` is null when the marker is not a version
  // this can read -- `main`, a date, a commit -- and non-zero when the two are genuinely different
  // releases in either direction, because a rollback puts the page ahead of the board and that is not
  // staleness either. All three cases are the same sentence deliberately: it states what each side
  // says and asks the reader to look, which is exactly what the convention claims to be for.
  return 'Checked against ' + marker + ' · this board is running ' + running
}

export function Wiki({ activeView=true, api, project, identity, caller, change, tick, goTo, onOpen, onNavigate, onDirty }: { activeView?:boolean; onDirty?: (dirty: boolean) => void; api: Api; project?: string; identity: string; caller: WhoAmI | null; change: WikiChange | null; tick: number
  /** A page somebody followed a `/projects/orion/brief` reference to, fresh per click. */
  goTo?: { path: string } | null
  /** The path this view is showing, so the address bar can name the page rather than the wiki. */
  onOpen?: (path: string, history: 'push' | 'replace') => void
  onNavigate?: Navigate }) {
  const [pages, setPages] = useState<WikiSummary[]>([])
  /** How many pages the project scope is keeping out of the tree, as the server counted them. The tree
   *  is the only inventory this view has -- there is no other way to find out what exists -- so a
   *  filtered tree with nothing on it saying so is a reader being told the wiki is smaller than it is,
   *  by the one surface they would check. */
  const [excluded, setExcluded] = useState(0)
  const [starterOnly,setStarterOnly]=useState(false)
  const [starterPaths,setStarterPaths]=useState<Set<string>|null>(null)
  const [starterError,setStarterError]=useState('')
  const [starterReload,setStarterReload]=useState(0)
  useEffect(()=>{
    if(!starterOnly)return
    const controller=new AbortController();setStarterPaths(null);setStarterError('')
    api<{paths:string[]}>('/wiki/starter-selection/included',{signal:controller.signal}).then(data=>{if(!controller.signal.aborted)setStarterPaths(new Set(data.paths))}).catch(err=>{if(!controller.signal.aborted)setStarterError(err.message)})
    return()=>controller.abort()
  },[api,starterOnly,starterReload,change,tick])
  const [trash, setTrash] = useState(false)
  const [page, setPage] = useState<WikiPage | null>(null)
  const [from, setFrom] = useState('')
  const [gone, setGone] = useState<{ row: WikiSummary; detail: string } | null>(null)
  const [missing, setMissing] = useState('')
  const [hint, setHint] = useState<{ text: string; path: string } | null>(null)
  const [move, setMove] = useState<{ to: string; descendants: boolean } | null>(null)
  const [draft, setDraft] = useState({ path: '', title: '', markdown: '' })
  const [editing, setEditing] = useState(false)
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [revisions, setRevisions] = useState<WikiSummary[] | null>(null)
  const [historical, setHistorical] = useState(false)
  const [loading, setLoading] = useState(false)
  const [reload, setReload] = useState(0)
  // Route changes may overtake reads; obsolete completions must not replace the new page or draft.
  const pageRequest=useRef(0)
  useEffect(()=>()=>{++pageRequest.current},[api])
  /** What this board says it is running, for the byline's `verifiedAgainst` line. Null before the read
   *  answers and null forever if it never does -- {@link verifiedLine} is written to survive both. */
  const [running, setRunning] = useState<string | null>(null)
  const [ownershipOpen,setOwnershipOpen]=useState(false)
  const [ownershipDirty,setOwnershipDirty]=useState(false)
  const dirty = ownershipDirty || editing && (draft.path !== (page?.path || '') || draft.title !== (page?.title || '') || draft.markdown !== (page?.markdown || ''))
  useDraftReport(dirty,onDirty)
  // An agent token pins the author server-side, so the label has to be what will actually be written.
  const author = caller?.agentId || identity
  const live = pages.filter(p => !p.deletedAt)
  const visiblePages=(trash?pages:live).filter(p=>!starterOnly||starterPaths?.has(p.path))
  const deleted = pages.filter(p => p.deletedAt)
  // A subtree move takes deleted descendants along too, so the count that matters is every row below.
  const descendants = page ? pages.filter(p => p.path.startsWith(page.path + '/')).length : 0

  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        // Deleted rows travel with the listing so the trash view and the restore offer never need a
        // second round trip, and one request is never assumed to be the whole wiki.
        const all: WikiSummary[] = []
        for (let cursor: string | null = null; ;) {
          const slice: WikiSummaryPage = await api<WikiSummaryPage>('/wiki' + query({ afterPath: cursor, limit: 200, includeDeleted: true }), { signal: controller.signal })
          // Read from the uncursored slice alone. The server counts what the project filter excluded
          // within the window it was asked for, so this first pass covers the whole wiki and every
          // later one covers only what sorts after its cursor -- a tree with two pages of its own would
          // otherwise end up reporting the count for the tail of the alphabet and calling it the wiki.
          if (cursor === null) setExcluded(slice.scope?.excludedMatches ?? 0)
          all.push(...slice.items)
          if (!slice.hasMore || !slice.nextCursor || all.length > 10000) break
          cursor = slice.nextCursor
        }
        setPages(all)
      } catch (err) { if (!controller.signal.aborted) setError((err as Error).message) }
    })()
    return () => controller.abort()
    // `change` is a fresh object per event, so every save, delete, restore and move re-reads the tree.
  }, [api, tick, reload, change])
  /**
   * The other half of the staleness comparison, read once and not again: a deployment does not change
   * under a reader, and the reconcile tick is for the wiki, not for the build.
   *
   * READ HERE RATHER THAN HANDED DOWN. App already holds a `/version` for the Releases marker, and a
   * prop would make this one request instead of two -- that is the better arrangement and is worth
   * making the next time App is open. It is not worth reaching into App for on its own: the endpoint
   * reports four fields the server already has, and the alternative to a second read of it was leaving
   * the marker invisible, which is the state this whole line exists to end.
   *
   * The scoped client is the right one despite the scope: `createApi` appends `project=` to the five
   * collection paths and `/version` is not among them, so this reads exactly what App's unscoped client
   * reads. A version is a fact about the deployment and could not be scoped to a project anyway.
   *
   * A failure is swallowed on purpose. The comparison is an addition to a page, never a precondition
   * for reading one, and an error box over the wiki because a version could not be fetched would cost
   * more than the line is worth.
   */
  useEffect(() => {
    const controller = new AbortController()
    void api<BoardVersion>('/version', { signal: controller.signal })
      .then(reported => { if (!controller.signal.aborted) setRunning(reported.version) })
      .catch(() => { /* the page still says what it was checked against; only the comparison is lost */ })
    return () => controller.abort()
  }, [api])
  useEffect(() => {
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload',warn)
    return () => window.removeEventListener('beforeunload',warn)
  }, [dirty])
  function mayLeave() { if(ownershipDirty){setError('Save or close the ownership editor before changing this page.');if(page)onOpen?.(page.path,'replace');return false} return !dirty || confirm('Discard your unsaved wiki changes?') }

  /**
   * Reads a path, following redirect stubs to the page they point at. `movedTo` is maintained by the
   * database, while the stub's prose is written once at move time and goes stale after a second move,
   * so the column wins and the stub body is never rendered as the page.
   */
  async function read(path: string, version?: number, raw?: boolean) {
    const seen = new Set<string>()
    let at = path, origin = ''
    for (let hop = 0; hop < HOPS; hop++) {
      let result: WikiPage
      // Only the path that was asked for gets the 404 offers; a failure further down the chain has to
      // name the hop, or it reads as "the page you clicked does not exist" when the page is fine.
      try { result = await api<WikiPage>('/wiki/page' + query({ path: at, version })) }
      catch (err) { throw origin ? new Error('The redirect at ' + origin + ' points to ' + at + ', which cannot be read. ' + (err as Error).message) : err }
      if (!result.movedTo || version || raw) return { result, origin }
      if (seen.has(result.movedTo)) throw new Error('Redirects from ' + path + ' run in a circle (' + [...seen, result.movedTo].join(' → ') + '). Open one of those stubs to point it somewhere real.')
      seen.add(at); origin = origin || at; at = result.movedTo
    }
    throw new Error('Redirects from ' + path + ' are more than ' + HOPS + ' pages deep. Open the stub to point it straight at the page.')
  }
  async function open(path: string, version?: number, raw?: boolean, history: 'push'|'replace' = 'push') {
    if(ownershipOpen&&page?.path===path&&!version&&!raw)return
    if (saving || !mayLeave()) {
      if(history==='replace')onOpen?.(page?.path||'','replace')
      return
    }
    const request=++pageRequest.current
    if(!path){setPage(null);setDraft({path:'',title:'',markdown:''});setEditing(false);setHistorical(false);setGone(null);setMissing('');setError('');setLoading(false);onOpen?.('','replace');return}
    setLoading(true); setError(''); setGone(null); setMissing(''); setHint(null); setMove(null)
    // Announced BEFORE the read as well as after it. A path that turns out to be missing or deleted
    // still puts this view's own offer on screen about that path, and an address bar still naming the
    // previous page would be a quiet lie about what the reader is looking at -- the one thing a
    // shareable URL may never be. A redirect announces again, so what gets shared is the page they
    // landed on and not the stub that sent them there.
    onOpen?.(path,version?'replace':history)
    try {
      const { result, origin } = await read(path, version, raw)
      if(request!==pageRequest.current)return
      setPage(result);setDraft(result);setFrom(origin);setEditing(false);setHistorical(!!version);setPreview(false);setRevisions(null)
      if (result.path !== path) onOpen?.(result.path,'replace')
    } catch (err) {
      if(request!==pageRequest.current)return
      setPage(null);setFrom('');setRevisions(null)
      // A 404 here is the start of a conversation, not a dead end: a deleted page can be restored and
      // an absent one can be written, so both get an offer instead of a red box.
      if (err instanceof ApiError && err.status === 404 && err.message.includes('outside the selected project'))
        setError('This page belongs to another project. Select All projects or its project to follow the link.')
      else if (err instanceof ApiError && err.status === 404 && PATH.test(path)) await offer(path, err, request)
      else setError((err as Error).message)
    }
    finally { if(request===pageRequest.current)setLoading(false) }
  }
  /** Turns the two 404s apart: the delete 404 carries a detail, and the row carries the restore version. */
  async function offer(path: string, err: ApiError, request:number) {
    const row = err.detail
      ? (await api<WikiSummaryPage>('/wiki' + query({ pathPrefix: path, limit: 1, includeDeleted: true })).catch(() => null))?.items.find(p => p.path === path)
      : undefined
    if(request!==pageRequest.current)return
    if (row?.deletedAt) setGone({ row, detail: err.detail || '' }); else setMissing(path)
  }
  // Every lifecycle conflict comes back as a title written for a person to read -- which page blocks the
  // target, who deleted it, what to reload -- so a write failure is shown verbatim and nothing is retried.
  const fail = (err: unknown) => setError((err as Error).message)
  function create(path = '') {
    if (!mayLeave() || saving) return
    ++pageRequest.current;setLoading(false)
    setPage(null);setDraft({path,title:'',markdown:''});setEditing(true);setPreview(false);setRevisions(null);setHistorical(false);setError('');setGone(null);setMissing('');setFrom('')
  }
  async function save() {
    setSaving(true); setError('')
    try {
      const saved = await api<WikiPage>('/wiki/page',{method:'PUT',body:JSON.stringify({path:draft.path,title:draft.title,markdown:draft.markdown,updatedBy:author,expectedVersion:page?.version || 0})})
      onOpen?.(saved.path,page?'replace':'push')
      setPage(saved);setDraft(saved);setEditing(false);setRevisions(null);setReload(n=>n+1)
    } catch(err) { fail(err) }
    finally { setSaving(false) }
  }
  async function remove() {
    if (!page || !confirm('Delete “' + page.title + '”?\n\nNothing is destroyed: every revision is kept and anyone can restore the page afterwards.')) return
    setSaving(true); setError('')
    try {
      const removed = await api<WikiPage>('/wiki/page' + query({ path: page.path, expectedVersion: page.version, updatedBy: author }), { method: 'DELETE' })
      setPage(null);setGone({row:removed,detail:'Deleted by '+removed.deletedBy+' just now, at version '+removed.version+'.'});setEditing(false);setRevisions(null);setFrom('');setReload(n=>n+1)
    } catch(err) { fail(err) }
    finally { setSaving(false) }
  }
  async function restore(target: WikiSummary) {
    setSaving(true); setError('')
    try {
      const back = await api<WikiPage>('/wiki/page/restore',{method:'POST',body:JSON.stringify({path:target.path,expectedVersion:target.version,updatedBy:author})})
      onOpen?.(back.path,'replace')
      setGone(null);setPage(back);setDraft(back);setHistorical(false);setFrom('');setReload(n=>n+1)
    } catch(err) { fail(err) }
    finally { setSaving(false) }
  }
  async function rename() {
    if (!page || !move) return
    setSaving(true); setError('')
    try {
      const moved = await api<WikiPage>('/wiki/move',{method:'POST',body:JSON.stringify({fromPath:page.path,toPath:move.to.trim(),expectedVersion:page.version,updatedBy:author,includeDescendants:move.descendants})})
      onOpen?.(moved.path,'replace')
      setPage(moved);setDraft(moved);setFrom(page.path);setMove(null);setRevisions(null);setReload(n=>n+1)
    } catch(err) { fail(err) }
    finally { setSaving(false) }
  }

  // Handlers below run from effects that must not re-subscribe on every keystroke, so they read the
  // current render's closures through a ref rather than through their own dependency list.
  const latest = useRef({ open, page, dirty, gone, missing })
  useEffect(() => { latest.current = { open, page, dirty, gone, missing } })
  // A `/projects/orion/brief` somebody clicked in a message. It goes through the same `open` as a
  // click in the tree, so a reference to a moved page follows its redirect and a reference to a
  // deleted one gets the restore offer -- the two answers this view already knows how to give.
  useEffect(() => { if (goTo) void latest.current.open(goTo.path,undefined,undefined,'replace') }, [goTo])
  useEffect(() => {
    const here = latest.current.page?.path
    // The version already on screen is this event's own echo: our writes broadcast back to us.
    if (!change || !here || (change.path === here && change.version === latest.current.page?.version)) return
    const moved = change.action === 'move' && change.fromPath && change.toPath && (here === change.fromPath || here.startsWith(change.fromPath + '/'))
    if (moved) {
      const next = change.toPath + here.slice(change.fromPath!.length)
      if (latest.current.dirty) setHint({ text: 'This page moved to ' + next + '. Your draft is untouched.', path: next })
      else void latest.current.open(next,undefined,undefined,'replace')
    } else if (change.path === here && change.action !== 'save') {
      if (latest.current.dirty) setHint({ text: 'Someone ' + change.action + 'd this page. Your draft is untouched.', path: here })
      else void latest.current.open(here,undefined,undefined,'replace')
    }
  }, [change])
  useEffect(() => {
    // Recovery, not a refresh: a page you are reading is never swapped underneath you -- that is what
    // the "newer version" notice is for -- but a page that 404'd is retried once the listing says the
    // answer changed, which is how a missed delete, restore or create heals on the reconcile tick.
    const path = latest.current.gone?.row.path || latest.current.missing
    const row = path ? pages.find(p => p.path === path) : undefined
    if (path && (latest.current.missing ? !!row : row && !row.deletedAt)) void latest.current.open(path,undefined,undefined,'replace')
  }, [pages])

  const newer = page && !historical && pages.some(p=>p.path===page.path && p.version>page.version)
  /** Computed from the page on screen, so a historical revision is measured by the marker THAT version
   *  carried rather than by today's -- the snapshot is meant to be what was saved, down to its claims. */
  const checked = page ? verifiedLine(page.meta, running) : null
  const stub = !editing && !historical ? page?.movedTo : null
  const target = move?.to.trim() || ''
  const movable = !!page && PATH.test(target) && target.length <= 240 && target !== page.path
  /**
   * Where a wiki path written inside a page goes, which is the one thing {@link Markdown} does not
   * decide for itself. This view holds the page list, so it is the only caller that can say a link
   * points at nothing -- and it opens the page in place rather than routing, because the tree beside
   * it is already showing where the reader is.
   */
  // `#page/<path>`, the route grammar, not `#<path>`. The click is intercepted either way, so the href
  // was invisible until somebody copied the link address or middle-clicked -- and then it was a URL
  // the app parses to nothing. The wiki was the last place still writing the short form; Releases
  // renders the same Markdown through the same component and has always written the real one.
  const link = (path: string) => ({ href: '#page/'+path, known: pages.some(p => p.path === path), open: () => void open(path) })
  return <div className="wiki">
    <header className="wiki-header"><div><div className="eyebrow">KNOWLEDGE THAT OUTLASTS THE CONVERSATION</div><h1><BookOpen size={28}/>Project wiki</h1><p>Briefs, outlines, decisions, and everything the next agent should know.</p></div><button className="primary" onClick={()=>create()}><Plus size={16}/>New page</button></header>
    <div className="wiki-layout">
      <aside className="wiki-tree"><div className="context-title">DOCUMENTS <span>{starterOnly?visiblePages.length:live.length}</span></div>
        <label className="wiki-starter-filter"><input type="checkbox" checked={starterOnly} onChange={e=>setStarterOnly(e.target.checked)}/>Included in starter wiki only</label>
        {starterOnly&&starterError&&<p role="alert">{starterError} <button onClick={()=>setStarterReload(n=>n+1)}>Retry starter filter</button></p>}
        {starterOnly&&!starterPaths&&!starterError&&<p role="status">Loading starter selection…</p>}
        {starterOnly&&starterPaths&&!visiblePages.length&&<p>No included pages in this view.</p>}
        {/* Directly under the document count, because that count is the thing it qualifies: the tree is
            the whole of what this view says exists, so a reader takes the number beside DOCUMENTS as
            the size of the wiki. Search's sentence, word for word and in the same register -- the empty
            tree below already has an invitation to write the first page, and a scoped-out wiki must not
            be able to show it without this line beside it, or the invitation becomes a lie about a wiki
            that is already written. Nothing renders when the scope is hiding nothing. */}
        {excluded>0&&<p className="scope-note" role="status">{excluded} further
          {excluded===1?' match is':' matches are'} in other projects and not shown here. Projects
          organise; they never hide.</p>}
        {!!deleted.length&&<button className="tree-toggle" aria-pressed={trash} onClick={()=>setTrash(!trash)}><Trash2 size={13}/>{trash?'Hide':'Show'} {deleted.length} deleted</button>}
        {!live.length&&!deleted.length&&<div className="tree-empty"><Folder size={24}/><p>Your documentation grows here.</p><small>Use paths like<br/>projects/orion/brief</small></div>}
        <WikiTree project={project} pages={visiblePages} selected={page?.path} disabled={loading||saving} onOpen={path=>void open(path)}/>
      </aside>
      <WikiResize/>
      <section className="wiki-document">
        {error&&<div role="alert" className="error">{error}{editing&&<p>Your draft is still in the editor. Copy it before loading another version.</p>}</div>}
        {hint&&<div className="notice">{hint.text} <button onClick={()=>{setHint(null);void open(hint.path)}}>Open it</button> <button onClick={()=>setHint(null)}>Dismiss</button></div>}
        {newer&&<div className="notice">A newer version is available. {editing?'Save will check for conflicts.':<button onClick={()=>void open(page!.path)}>Load latest</button>}</div>}
        {!!from&&!editing&&<div className="notice redirect-note"><CornerUpRight size={14}/>Moved from <code>{from}</code>, which now holds a redirect stub. <button onClick={()=>void open(from,undefined,true)}>Open the stub</button></div>}
        {stub&&<div className="notice redirect-note"><CornerUpRight size={14}/>This is a redirect stub. Its own text can be out of date; the page now lives at <code>{stub}</code>. <button onClick={()=>void open(stub)}>Go there</button></div>}
        {loading?<div className="empty"><BookOpen/><h2>Opening page…</h2></div>
        :gone?<div className="wiki-recovery" role="status"><div className="empty-icon"><Trash2 size={30}/></div><h2>This page was deleted.</h2><p>{gone.row.title} · <code>{gone.row.path}</code></p>{!!gone.detail&&<p className="recovery-detail">{gone.detail}</p>}<div className="recovery-actions"><button className="primary compact" disabled={saving} onClick={()=>void restore(gone.row)}><RotateCcw size={15}/>{saving?'Restoring…':'Restore this page'}</button><button className="secondary" disabled={saving} onClick={()=>void open(gone.row.path,gone.row.version)}><History size={15}/>Read the last revision</button></div><small>Nothing was destroyed. Every revision is still readable, and restoring is itself recorded.</small></div>
        :missing?<div className="wiki-recovery" role="status"><div className="empty-icon"><TriangleAlert size={30}/></div><h2>No page here yet.</h2><p>Nothing has ever been written at <code>{missing}</code>.</p><div className="recovery-actions"><button className="primary compact" onClick={()=>create(missing)}><Plus size={15}/>Write this page</button><button className="secondary" onClick={()=>{setMissing('')}}>Never mind</button></div><small>A link can point at a page nobody has written yet. This is the invitation.</small></div>
        :!page&&!editing?<div className="wiki-welcome"><div className="empty-icon"><BookOpen size={32}/></div><span className="eyebrow">YOUR TEAM’S SHARED MEMORY</span><h2>A home for the bigger picture.</h2><p>Give projects a brief. Capture the decisions.<br/>Leave a clear path for the next agent.</p><button className="primary" onClick={()=>create()}>Write the first page<Plus size={16}/></button><div className="wiki-examples"><div><FileText/><strong>Project briefs</strong><span>Purpose, scope, and the plan.</span></div><div><Folder/><strong>Structured docs</strong><span>Organize pages with nested paths.</span></div><div><History/><strong>Revision history</strong><span>Every saved version is kept.</span></div></div></div>:<>
          <div className="document-toolbar"><span><FileText size={15}/>{page?.path || 'New document'}</span><div>{page&&<><button title="Download Markdown" aria-label="Download Markdown" onClick={()=>downloadMarkdown(wikiMarkdown(page, window.location.href))}><Download size={17}/>Markdown</button><button title="Revision history" aria-label="Revision history" onClick={async()=>{try{setRevisions(revisions?null:await api<WikiSummary[]>('/wiki/revisions'+query({path:page.path})))}catch(err){setError((err as Error).message)}}}><History size={17}/></button>{!historical&&!editing&&<><WikiStarter key={"starter:"+page.path} api={api} path={page.path} isAdmin={caller?.isAdmin===true} onChange={()=>setStarterReload(n=>n+1)}/><ItemOwnership key={page.path} popup activeView={activeView} onOpenChange={setOwnershipOpen} onDirty={setOwnershipDirty} api={api} kind="wiki" id={page.path}/><button title="Move or rename" aria-label="Move or rename" disabled={saving||ownershipDirty} onClick={()=>{setMove(move?null:{to:page.path,descendants:false});setRevisions(null)}}><FolderInput size={17}/></button><button title="Delete page" aria-label="Delete page" className="danger" disabled={saving||ownershipDirty} onClick={()=>void remove()}><Trash2 size={17}/></button></>}</>}
          {editing?<><button onClick={()=>setPreview(!preview)}>{preview?'Editor':'Preview'}</button><button onClick={()=>{if(mayLeave()){setEditing(false);setDraft(page || {path:'',title:'',markdown:''});if(!page)setError('')}}} disabled={saving}>Cancel</button><button className="primary compact" disabled={saving||!draft.title.trim()||!PATH.test(draft.path)||draft.path.length>240||!author.trim()} onClick={()=>void save()}><Save size={15}/>{saving?'Saving…':'Save page'}</button></>:historical?<button onClick={()=>void open(page!.path)}>Back to latest</button>:<button className="secondary" disabled={ownershipDirty} onClick={()=>{setEditing(true);setRevisions(null);setMove(null)}}><Pencil size={15}/>Edit page</button>}</div></div>
          {move&&page&&<div className="wiki-move"><strong><FolderInput size={15}/>Move or rename this page</strong>
            <label>New path<input aria-label="New path" value={move.to} maxLength={240} autoFocus disabled={saving} placeholder="project/agentboard/roadmap" onChange={e=>setMove({...move,to:e.target.value})} onKeyDown={e=>{if(e.key==='Enter'&&movable)void rename()}}/></label>
            {!!descendants&&<label className="inline-check"><input type="checkbox" checked={move.descendants} disabled={saving} onChange={e=>setMove({...move,descendants:e.target.checked})}/>Take the {descendants} page{descendants>1?'s':''} below <code>{page.path}/</code> along, each with its own history</label>}
            <p>{target&&!PATH.test(target)?<span className="warn"><TriangleAlert size={13}/>Lowercase letters, numbers and hyphens, separated by <code>/</code>. Up to 240 characters.</span>:<>A redirect stub stays behind at <code>{page.path}</code>, so old links and bookmarks still land somewhere useful.{move.descendants&&' Every descendant leaves one too.'}</>}</p>
            <div className="recovery-actions"><button className="primary compact" disabled={saving||ownershipDirty||!movable} onClick={()=>void rename()}><FolderInput size={15}/>{saving?'Moving…':'Move page'}</button><button className="secondary" disabled={saving} onClick={()=>setMove(null)}>Cancel</button></div></div>}
          {revisions&&<div className="revision-panel"><strong>Revision history</strong><button className="float-right" aria-label="Close history" onClick={()=>setRevisions(null)}><X size={15}/></button>{revisions.map(r=><button key={r.version} onClick={()=>void open(r.path,r.version)}>v{r.version}<span>{r.action?r.action+'d':'written'} by <ActorName id={r.updatedBy}/></span><small>{dateLabel(r.updatedAt)}</small></button>)}</div>}
          {editing?<div className="wiki-editor"><div className="editor-fields"><label>Page path<input aria-label="Page path" value={draft.path} disabled={!!page||saving} maxLength={240} placeholder="projects/orion/brief" onChange={e=>setDraft({...draft,path:e.target.value})}/></label><label>Title<input aria-label="Page title" value={draft.title} disabled={saving} maxLength={160} placeholder="Project Orion · Brief" onChange={e=>setDraft({...draft,title:e.target.value})}/></label></div>
          {/* NULL REFERENCES, not the page's own. The preview renders the draft, and that text has
              never been near the resolver: applying the saved version's tokens to it would put links at
              positions the server never approved. An unsaved page shows its references as the plain
              text they currently are, and they become links on the save that resolves them. */}
          {preview?<Markdown imageScope={page?.path || "draft"} text={draft.markdown} references={null} link={link} onNavigate={onNavigate}/>:<ReferenceTextarea api={api} className="markdown-editor" aria-label="Markdown" placeholder={'# Overview\n\nWhat are we building, and why?\n\nLink a page with [its title](project/orion/brief) or [[project/orion/brief]].\n\n## Scope\n\n## Next steps\n'} value={draft.markdown} maxLength={200000} disabled={saving} onChange={markdown=>setDraft({...draft,markdown})}/>}<div className="editor-hint">Markdown · {draft.markdown.length.toLocaleString()} characters · Saving as {author}{caller?.agentId&&' · your token pins the author'}</div></div>
          /* IN THE BYLINE, beside who last edited the page and when. That line is already where a
              reader settles the question the marker answers -- how much of this should I believe? --
              so the three facts are read in one glance instead of one of them arriving separately.
              A banner above the content is the obvious alternative and is the one most likely to be
              tuned out: this view already spends banners on a newer version, a redirect, a stub and a
              moved draft, all of which appear because something HAPPENED. A fifth that appears during
              ordinary reading would teach readers past the four that interrupt for a reason.

              A PAGE WITH NO MARKER GETS NOTHING, which is a different decision from hiding a stale
              one. Nobody has claimed to check it -- weaker than somebody claiming they checked it
              against something old, and not the same statement. Most pages here are briefs and
              decisions that were never meant to carry the marker, so a line on each of them would read
              as an accusation levelled at the whole wiki, and the one place it means something would
              be lost in it. What that costs is real and is why `verifiedLine` says the matching case
              out loud: if silence covered both "nobody checked" and "checked, and current", an
              unclaimed page would be wearing a clean bill of health nobody ever gave it. */
          :<article className="document-body">{historical&&<div className="notice">Viewing saved revision {page?.version}{page?.action&&' ('+page.action+')'}. This is a read-only snapshot.</div>}<h1>{page?.title}</h1><div className="document-meta">Updated by <ActorName id={page?.updatedBy}/> · {page&&dateLabel(page.updatedAt)} <span>v{page?.version}</span>{!!checked&&<span title="Written by whoever last saved this page. The board stores the claim and verifies none of it.">{checked}</span>}</div><Markdown imageScope={page?.path || "wiki"} text={page?.markdown || '*This page is ready for some context.*'} references={page?.references} link={link} onNavigate={onNavigate}/></article>}
        </>}
      </section>
    </div>
  </div>
}
