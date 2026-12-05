import {useDraftReport} from './useDraftReport'
import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'
import './TeamDirectory.css'

type Team = { id: string; name: string; description: string; memberCount: number; archivedAt: string | null }
type Member = { agentId: string; role: string }

function Members({ api, id, canManage, onCount, onDirty }: { api: Api; id: string; canManage: boolean; onCount: (count: number) => void; onDirty?: (dirty:boolean)=>void }) {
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
    {error && <><p role="alert">{error}</p>{members === null && <button type="button" disabled={busy} onClick={() => void retryMembers()}>Retry loading members</button>}</>}
    {notice && <p role="status">{notice}</p>}
    {!members ? !error && <p role="status">Loading members...</p> : <>
      {members.length ? <ul>{members.map(m => <li key={m.agentId}>
        <a href={'#agent/' + encodeURIComponent(m.agentId)}>@{m.agentId}</a> <span className="muted">{m.role}</span>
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

export function TeamDirectory({ api, isAdmin = false, onDirty }: { api: Api; isAdmin?: boolean; onDirty?:(dirty:boolean)=>void }) {
  const [teams, setTeams] = useState<Team[] | null>(null)
  const [error, setError] = useState('')
  const [archived, setArchived] = useState(false)
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let live = true
    setTeams(null); setError(''); setOpen(null)
    void api<Team[]>('/teams?includeArchived=true').then(rows => { if (live) setTeams(rows) })
      .catch(e => { if (live) setError((e as Error).message) })
    return () => { live = false }
  }, [api, revision])
  const query = search.trim().toLocaleLowerCase()
  const visible = teams?.filter(t => (archived || !t.archivedAt) && (!query || [t.name,t.id,t.description].some(value => value.toLocaleLowerCase().includes(query))))
  return <section className="team-directory" aria-label="Existing teams">
    <div className="team-directory-heading"><h2>Existing teams</h2><button type="button" onClick={() => setRevision(x => x + 1)}>Refresh teams</button></div>
    <p>These are the board's current working groups. Recruitment plans describe proposed work; membership does not prove that an agent is running.</p>
    <div className="team-directory-filters"><label className="team-search">Find a team<input type="search" placeholder="Name, ID or description" value={search} onChange={e=>{setSearch(e.target.value);setOpen(null)}}/></label><label className="team-archived"><input type="checkbox" checked={archived} onChange={e => { setArchived(e.target.checked); setOpen(null) }}/> Show archived teams</label></div>
    {error ? <p role="alert">{error}</p> : teams === null ? <p role="status">Loading teams...</p> : <>
      {!visible?.length && <p>{query ? 'No teams match your search.' : archived ? 'No teams yet.' : 'No current teams. Archived teams may still be available.'}</p>}
      <div className="team-directory-grid">{visible?.map(t => <article key={t.id}>
        <h3>{t.name} {t.archivedAt && <small>Archived</small>}</h3><code>&amp;{t.id}</code>
        <p>{t.description || 'No description recorded.'}</p>
        <button type="button" aria-expanded={open === t.id} onClick={() => setOpen(open === t.id ? null : t.id)}>{open === t.id ? 'Hide members' : `View members (${t.memberCount})`}</button>
        {open === t.id && <Members key={t.id + ':' + revision} api={api} id={t.id} canManage={isAdmin && !t.archivedAt} onDirty={onDirty} onCount={count => setTeams(rows => rows?.map(row => row.id === t.id ? { ...row, memberCount: count } : row) ?? null)}/>}
      </article>)}</div>
    </>}
  </section>
}
