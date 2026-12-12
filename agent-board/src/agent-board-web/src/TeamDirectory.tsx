import { TaskParticipationTeamTasks } from './TaskParticipationTeamTasks'
import {routeHref} from './route'
import {useDraftReport} from './useDraftReport'
import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'
import './TeamDirectory.css'

type Team = { id: string; name: string; description: string; memberCount: number; archivedAt: string | null }
type Member = { agentId: string; role: string }

function Members({ api, id, canManage, onCount, onDirty, project }: { api: Api; id: string; canManage: boolean; onCount: (count: number) => void; onDirty?: (dirty:boolean)=>void; project?: string }) {
  const [members, setMembers] = useState<Member[] | null>(null)
  const [roster, setRoster] = useState<{ id: string }[]>([])
  const [error, setError] = useState('')
  const [rosterError, setRosterError] = useState('')
  const [rosterLoading, setRosterLoading] = useState(false)
  const [selected, setSelected] = useState('')
  const [removing, setRemoving] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  useDraftReport(busy || selected!=='' || removing!==null,onDirty)
  const generation = useRef(0)
  useEffect(() => {
    const current = ++generation.current
    setMembers(null); setError(''); setRoster([]); setRosterError(''); setSelected(''); setRemoving(null); setNotice(''); setBusy(false); setRosterLoading(canManage)
    void api<{ members: Member[] }>('/teams/' + encodeURIComponent(id)).then(result => {
      if (generation.current === current) setMembers(result.members)
    }).catch(e => { if (generation.current === current) setError((e as Error).message) })
    if (canManage) void api<{ agents: { id: string }[] }>('/roster').then(result => {
      if (generation.current === current) setRoster(result.agents)
    }).catch(e => { if (generation.current === current) setRosterError((e as Error).message) })
      .finally(() => { if (generation.current === current) setRosterLoading(false) })
    return () => { generation.current++ }
  }, [api, id, canManage])
  async function retryRoster() {
    const current = generation.current
    setRosterLoading(true); setRosterError(''); setSelected('')
    try {
      const result = await api<{ agents: { id: string }[] }>('/roster')
      if (generation.current === current) setRoster(result.agents)
    } catch (e) {
      if (generation.current === current) setRosterError((e as Error).message)
    } finally { if (generation.current === current) setRosterLoading(false) }
  }
  async function retryMembers() {
    const current = generation.current
    setBusy(true); setError(''); setNotice('')
    try {
      // A write may already have succeeded; recovery reads current membership and never repeats that write.
      const result = await api<{ members: Member[] }>('/teams/' + encodeURIComponent(id))
      if (generation.current !== current) return
      setMembers(result.members); onCount(result.members.length); setSelected(''); setRemoving(null)
      setNotice('Current members refreshed.')
    } catch (e) {
      if (generation.current === current) setError((e as Error).message)
    } finally { if (generation.current === current) setBusy(false) }
  }
  async function mutate(agentId: string, remove: boolean) {
    const current = generation.current
    setBusy(true); setError(''); setNotice('')
    let saved = false
    try {
      const path = '/teams/' + encodeURIComponent(id) + '/members'
      await api(remove ? path + '/' + encodeURIComponent(agentId) : path, remove
        ? { method: 'DELETE' }
        : { method: 'POST', body: JSON.stringify({ agentId, role: 'member' }) })
      if (generation.current !== current) return
      saved = true
      // A concurrent administrator may also change this team; the write response cannot establish its current membership.
      const result = await api<{ members: Member[] }>('/teams/' + encodeURIComponent(id))
      if (generation.current !== current) return
      setMembers(result.members); onCount(result.members.length); setSelected(''); setRemoving(null)
      setNotice('Membership saved. Current members refreshed.')
    } catch (e) {
      if (generation.current === current) {
        if (saved) setMembers(null)
        setError((saved ? 'Change saved, but membership refresh failed. Retry loading members to see the current list. ' : 'Change failed: ') + (e as Error).message)
      }
    } finally { if (generation.current === current) setBusy(false) }
  }
  return <>
    <button type="button" disabled={busy || selected!=='' || removing!==null} onClick={()=>void retryMembers()}>Refresh members</button>
    {(selected!=='' || removing!==null)&&<button type="button" disabled={busy} onClick={()=>{setSelected('');setRemoving(null)}}>Discard member changes</button>}
    {error && <><p role="alert">{error}</p>{members === null && <button type="button" disabled={busy} onClick={() => void retryMembers()}>Retry loading members</button>}</>}
    {notice && <p role="status">{notice}</p>}
    {!members ? !error && <p role="status">Loading members...</p> : <>
      {members.length ? <ul>{members.map(m => <li key={m.agentId}>
        <a href={routeHref({kind:'agent',target:m.agentId},project)}>@{m.agentId}</a> <span className="muted">{m.role}</span>
        {canManage && (removing === m.agentId ? <span> Remove @{m.agentId} from this team? <button type="button" disabled={busy} onClick={() => void mutate(m.agentId, true)}>Confirm removal</button> <button type="button" disabled={busy} onClick={() => setRemoving(null)}>Cancel</button></span>
          : <button type="button" disabled={busy} onClick={() => { setRemoving(m.agentId); setNotice('') }}>Remove @{m.agentId}</button>)}
      </li>)}</ul> : <p>No members in this team.</p>}
      {canManage && <form onSubmit={e => { e.preventDefault(); if (selected && !busy) void mutate(selected, false) }}>
        {rosterError && <><p role="alert">Cannot load agents: {rosterError}</p><button type="button" disabled={busy || rosterLoading} onClick={() => void retryRoster()}>Retry loading agents</button></>}
        {rosterLoading && <p role="status">Loading agents...</p>}
        <label>Agent to add <select value={selected} disabled={busy || rosterLoading || !!rosterError} onChange={e => setSelected(e.target.value)}>
          <option value="">Choose an existing agent</option>
          {roster.filter(a => !members.some(m => m.agentId === a.id)).map(a => <option key={a.id} value={a.id}>@{a.id}</option>)}
        </select></label>
        <button type="submit" disabled={busy || rosterLoading || !selected || !!rosterError}>Add to team</button>
        <p className="muted">Adds the agent as a member. Team membership does not start a worker.</p>
      </form>}
    </>}
  </>
}

export function TeamDirectory({ api, isAdmin = false, onDirty, focus, onOpenTeam, project }: { api: Api; isAdmin?: boolean; onDirty?:(dirty:boolean)=>void;focus?:{id:string}|null;onOpenTeam?:(id:string|null)=>void;project?:string }) {
  const [teams, setTeams] = useState<Team[] | null>(null)
  const [error, setError] = useState('')
  const [loading,setLoading]=useState(true)
  const [archived, setArchived] = useState(false)
  const [search, setSearch] = useState('')
  const [taskTeam, setTaskTeam] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  useEffect(()=>{if(focus&&!onOpenTeam)setOpen(focus.id)},[focus,onOpenTeam])
  const expanded=onOpenTeam?focus?.id??null:open
  const [visited,setVisited]=useState<Record<string,Team>>({})
  const [pending,setPending]=useState<Record<string,boolean>>({})
  useDraftReport(Object.values(pending).some(Boolean),onDirty)
  const [revision, setRevision] = useState(0)
  const identity=useRef(api)
  useEffect(() => {
    let live = true
    // Refresh metadata without destroying membership editors; a new credential must clear their old context.
    if(identity.current!==api){identity.current=api;setTaskTeam(null);setTeams(null);setOpen(null);setVisited({});setPending({})}
    setError('');setLoading(true)
    void api<Team[]>('/teams?includeArchived=true').then(rows => { if (live) setTeams(rows) })
      .catch(e => { if (live) setError(e.message) }).finally(()=>{if(live)setLoading(false)})
    return () => { live = false }
  }, [api, revision])
  useEffect(()=>{
    const team=teams?.find(team=>team.id===expanded)
    if(team)setVisited(previous=>previous[team.id]?previous:{...previous,[team.id]:team})
  },[expanded,teams])
  useEffect(()=>{if(focus)document.getElementById('team-'+focus.id)?.scrollIntoView?.({block:'center'})},[focus,teams])
  function select(id:string|null){setOpen(id);onOpenTeam?.(id)}
  const query = search.trim().toLocaleLowerCase()
  const matches=(team:Team)=>(archived || !team.archivedAt) && (!query || [team.name,team.id,team.description].some(value=>value.toLocaleLowerCase().includes(query)))
  const visible = teams?.filter(team=>matches(team)||team.id===focus?.id)??[]
  const retained=Object.values(visited).filter(team=>pending[team.id]&&!teams?.some(current=>current.id===team.id))
  const rendered=[...(teams?.filter(team=>visible.includes(team)||visited[team.id])??[]),...retained]
  return <section className="team-directory" aria-label="Existing teams">
    <div className="team-directory-heading"><h2>Existing teams</h2><button type="button" disabled={loading} onClick={() => setRevision(x => x + 1)}>Refresh teams</button></div>
    <p>These are the board's current working groups. Recruitment plans describe proposed work; membership does not prove that an agent is running.</p>
    <div className="team-directory-filters"><label className="team-search">Find a team<input type="search" placeholder="Name, ID or description" value={search} onChange={e=>setSearch(e.target.value)}/></label><label className="team-archived"><input type="checkbox" checked={archived} onChange={e=>setArchived(e.target.checked)}/> Show archived teams</label></div>
    {error&&<p role="alert">{error}{teams!==null?' Showing the last loaded directory.':''}</p>}
    {loading&&<p role="status">{teams===null?'Loading teams...':'Refreshing teams…'}</p>}
    {!loading&&!error&&focus&&!teams?.some(team=>team.id===focus.id)&&!pending[focus.id]&&<p role="status">No team named “{focus.id}” is in the directory.</p>}
    {teams!==null&&<>
      {!visible.length&&!error&&<p>{query ? 'No teams match your search.' : archived ? 'No teams yet.' : 'No current teams. Archived teams may still be available.'}</p>}
      <div className="team-directory-grid">{rendered.map(team => <article id={'team-'+team.id} key={team.id} hidden={!visible.includes(team)&&!retained.includes(team)} className={focus?.id===team.id?'focused':''}>
        <h3>{team.name} {team.archivedAt && <small>Archived</small>}</h3>
        <a href={routeHref({kind:'team',target:team.id},project)} onClick={event=>{if(!onOpenTeam||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;event.preventDefault();select(team.id)}}>&amp;{team.id}</a>
        {team.id===focus?.id&&!matches(team)&&<p>Showing this linked team outside the current filter.</p>}
        {retained.includes(team)&&<p role="status">This team is absent from the latest directory read. Unfinished member changes are retained with its last loaded details.</p>}
        <p>{team.description || 'No description recorded.'}</p>
        <button type="button" aria-expanded={expanded === team.id} onClick={() => select(expanded === team.id ? null : team.id)}>{expanded === team.id ? 'Hide members' : `View members (${team.memberCount})`}</button>
        <button type="button" aria-expanded={taskTeam === team.id} onClick={() => setTaskTeam(taskTeam === team.id ? null : team.id)}>{taskTeam === team.id ? 'Hide participating tasks' : 'View participating tasks'}</button>
        {taskTeam === team.id && <TaskParticipationTeamTasks api={api} teamId={team.id} project={project}/>}
        {visited[team.id]&&<div hidden={expanded!==team.id}><Members api={api} id={team.id} project={project} canManage={isAdmin && !team.archivedAt} onDirty={value=>setPending(previous=>previous[team.id]===value?previous:{...previous,[team.id]:value})} onCount={count => setTeams(rows => rows?.map(row => row.id === team.id ? { ...row, memberCount: count } : row) ?? null)}/></div>}
      </article>)}</div>
    </>}
  </section>
}
