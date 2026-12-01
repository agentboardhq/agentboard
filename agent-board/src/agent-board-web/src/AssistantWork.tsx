import { useEffect, useId, useRef, useState } from 'react'
import type { Api, BoardTask, TaskPage } from './api'
import { routeHref } from './route'

type Current = { taskId?: number; prompt: string; state: {status: string; items: {kind: string; text: string}[]} }
type Props = {
  api: Api; agentId: string; current?: Current; loaded: boolean; online: boolean; onChat: () => void; onTask?: (id: number) => void
}
export function AssistantWork(props: Props) {
  // A new account API must discard cached tasks/search before rendering, not one effect later.
  const [scope,setScope] = useState({api:props.api,generation:0})
  if(scope.api!==props.api) {setScope({api:props.api,generation:scope.generation+1});return null}
  return <WorkerTasks key={JSON.stringify([props.agentId,scope.generation])} {...props}/>
}
const taskStates = ['claimed', 'open', 'blocked', 'orphaned'] as const
type TaskState = typeof taskStates[number]
type LoadedPage = TaskPage & { loading?: boolean; error?: string }
type Pages = Record<TaskState, LoadedPage>

function WorkerTasks({ api, agentId, current, loaded, online, onChat, onTask }: Props) {
  const [pages, setPages] = useState<Pages | null>(null)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [ready, setReady] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [query,setQuery] = useState(''), searchId=useId(), searchInput=useRef<HTMLInputElement>(null)
  const controls = useRef<{ abort: () => void; more: (state: TaskState) => void } | null>(null)
  useEffect(() => {
    const abort = new AbortController()
    let pending = false
    let browsing = false
    let known: Pages | null = null
    const busy = new Set<TaskState>()
    const own = (items: BoardTask[]) => items.filter(t => t.assignee === agentId && !['done', 'cancelled'].includes(t.state))
    const path = (state: TaskState) => '/tasks?assignee=' + encodeURIComponent(agentId) + '&state=' + state + '&limit=25'
    setReady(false)
    const load = async () => {
      if (pending || busy.size || browsing) return
      pending = true
      try {
        // Commit a whole refresh together so a failed state cannot silently erase known work.
        const results = await Promise.all(taskStates.map(state => api<TaskPage>(path(state), { signal: abort.signal })))
        if (abort.signal.aborted) return
        known = Object.fromEntries(taskStates.map((state, i) => [state, { ...results[i], items: own(results[i].items) }])) as Pages
        setPages(known)
        setExpanded(false)
        setReady(true)
        setError('')
      } catch {
        if (!abort.signal.aborted) setError('Could not refresh board tasks. Any displayed tasks are from the previous read.')
      } finally { pending = false }
    }
    const more = async (state: TaskState) => {
      const previous = known?.[state]
      if (abort.signal.aborted || pending || busy.size || !previous?.hasMore) return
      // Lock synchronously: two clicks before React renders must still make only one request.
      busy.add(state)
      browsing = true
      setExpanded(true)
      known = { ...known!, [state]: { ...previous, loading: true, error: undefined } }
      setPages(known)
      try {
        const next = await api<TaskPage>(path(state) + '&afterId=' + previous.nextCursor, { signal: abort.signal })
        if (abort.signal.aborted) return
        if (next.hasMore && (!Number.isFinite(next.nextCursor) || next.nextCursor <= previous.nextCursor)) throw new Error('Non-advancing cursor')
        const incoming = own(next.items)
        const incomingIds = new Set(incoming.map(t => t.id))
        // A task may change effective state between reads; the newer page replaces its old category.
        known = Object.fromEntries(taskStates.map(key => [key, key === state
          ? { ...next, items: [...new Map([...previous.items, ...incoming].map(t => [t.id, t])).values()] }
          : { ...known![key], items: known![key].items.filter(t => !incomingIds.has(t.id)) }])) as Pages
        setPages(known)
      } catch {
        if (!abort.signal.aborted) {
          known = { ...known!, [state]: { ...previous, error: 'Could not load more ' + state + ' tasks. Retry to keep browsing.' } }
          setPages(known)
        }
      } finally { busy.delete(state) }
    }
    controls.current = { abort: () => abort.abort(), more: state => { void more(state) } }
    void load()
    const timer = setInterval(() => { if (!document.hidden) void load() }, 15000)
    return () => { abort.abort(); clearInterval(timer) }
  }, [api, agentId, refresh])
  const tasks = pages ? [...new Map(taskStates.flatMap(state => pages[state].items).map(t => [t.id, t])).values()] : null
  const claims = tasks?.filter(t=>t.state==='claimed') ?? []
  const expired = tasks?.filter(t=>t.state==='orphaned'||(t.storedState==='claimed'&&t.state!=='claimed')) ?? []
  const waiting = tasks?.filter(t=>t.state!=='claimed'&&!expired.includes(t)) ?? []
  const search=query.trim().toLocaleLowerCase()
  const matches = (task:BoardTask) => !search || (search.startsWith('#')
    ? String(task.id)===search.slice(1)
    : String(task.id).includes(search) || task.title.toLocaleLowerCase().includes(search) || (task.channel ?? '').toLocaleLowerCase().includes(search))
  const matchingCount=tasks?.filter(matches).length ?? 0
  const group = (title:string,rows:BoardTask[],empty:string) => {
    const filtered=rows.filter(matches)
    return <><h3>{title} <span>{search?`${filtered.length} of ${rows.length} loaded`:rows.length}</span></h3>
      {filtered.length?cards(filtered):<p>{rows.length?'No matches in these loaded tasks.':empty}</p>}</>
  }
  const activity = current?.state.items.filter(i=>i.kind==='activity').at(-1)?.text
  const cards = (rows: BoardTask[]) => <ul className="assistant-task-list">{rows.map(t=><li key={t.id}>
    <a href={routeHref({kind:'task',target:String(t.id)},'')}>#{t.id} · {t.title}</a>
    <small>{t.channel}{t.priority ? ' · '+t.priority+' priority' : ''}</small>
    <small>{current?.taskId === t.id
      ? online ? 'Linked to current chat request' : 'Linked to last known chat request'
      : t.state === 'claimed' ? 'Claimed · no current chat execution confirmed'
      : t.state === 'blocked' ? 'Blocked' : expired.includes(t) ? 'Expired ownership · needs review' : 'Awaiting dispatch'}</small>
    {t.blockedReason && <p>{t.blockedReason}</p>}
    {t.leaseExpiresAt && <small>{t.state==='claimed'?'Claim expires':'Claim expired'}: {new Date(t.leaseExpiresAt).toLocaleString()}</small>}
    {onTask && <button className="secondary" onClick={()=>onTask(t.id)}>Prepare chat request for #{t.id}</button>}
  </li>)}</ul>
  return <section className="assistant-work" aria-label="Assistant work and tasks">
    <div className="assistant-work-title"><div><h2>Work &amp; tasks</h2><p>{agentId}</p></div><button className="secondary" onClick={() => { controls.current?.abort(); setReady(false); setRefresh(v => v + 1) }}>Refresh tasks</button></div>
    <section className="assistant-work-current"><h3>Current chat request</h3>
      {!loaded ? <p>Loading conversation…</p> : current ? <>
        <span className="assistant-work-state">{!online?'Host offline · last known state':({queued:'Waiting to start',running:'Working',waiting:'Waiting for you'} as Record<string,string>)[current.state.status]}</span>
        <p className="assistant-work-prompt">{current.prompt}</p>
        {current.taskId && <p><a href={routeHref({kind:'task',target:String(current.taskId)},'')}>Open current task #{current.taskId}</a></p>}
        {activity && <pre>{activity.slice(0,1000)}</pre>}
        <button onClick={onChat}>Open conversation</button>
      </> : <p>{online?'No active chat request.':'Host offline. No active chat request recorded.'}</p>}
    </section>
    <p className="assistant-muted">Board claims are separate from chat requests. A claim records ownership, not proof of a running process. Updates every 15 seconds until you load more. Refresh tasks resets the loaded pages.</p>
    <div className="assistant-task-search">
      <label htmlFor={searchId}>Search loaded tasks</label>
      <div><input ref={searchInput} id={searchId} type="search" value={query} onChange={event=>setQuery(event.target.value)} aria-describedby={searchId+'-scope'}/>
        <button type="button" disabled={!query} onClick={()=>{setQuery('');searchInput.current?.focus()}}>Clear search</button></div>
      <small id={searchId+'-scope'}>Search by #ID, title or channel in loaded tasks only. Load more tasks to search further.</small>
      {tasks!==null && <p role="status" aria-live="polite">{search?`${matchingCount} of ${tasks.length} loaded tasks match.`:`${tasks.length} tasks loaded.`}</p>}
    </div>
    {error && <p role="alert" className="assistant-error">{error}</p>}
    {tasks === null && !error && <p>Loading board tasks…</p>}
    {tasks !== null && <>
      <section>{group('Active board claims',claims,'No active board claims.')}</section>
      <section>{group('Waiting or blocked',waiting,'No waiting tasks assigned to this assistant.')}</section>
      <section className="assistant-expired">{group('Expired claims / needs review',expired,'No expired claims.')}</section>
      <section aria-label="Task pages">
        <h3>Loaded task pages</h3>
        {expanded && <p>Automatic refresh is paused while browsing additional pages.</p>}
        {taskStates.map(state => <div key={state}>
          <p>{state}: {new Set(pages![state].items.map(t => t.id)).size} loaded - {pages![state].hasMore ? 'More tasks available' : 'All tasks loaded'}</p>
          {pages![state].error && <p role="alert" className="assistant-error">{pages![state].error}</p>}
          {pages![state].hasMore && <button className="secondary" disabled={!ready || taskStates.some(key => pages![key].loading)}
            onClick={() => controls.current?.more(state)}>{pages![state].loading ? 'Loading ' + state + ' tasks...' : 'Load more ' + state + ' tasks'}</button>}
        </div>)}
      </section>
    </>}
    <a href={routeHref({kind:'tasks'},'')}>Open task board →</a>
  </section>
}
