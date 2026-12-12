import { useDraftReport } from './useDraftReport'
import { useEffect, useState } from 'react'
import type { Api, BoardTask } from './api'
import { ActorName } from './HumanNames'
import './TaskParticipation.css'

type Actor = { id: string; name: string; kind: string }
type Team = { id: string; name: string; archivedAt: string | null }
export type Participation = {
  taskId: number; version: number; actorIds: string[]; teamIds: string[]; leadActorId: string | null; canEdit: boolean
  effectiveActors: { actorId: string; name: string; kind: string; active: boolean; explicit: boolean; teamIds: string[] }[]
}
type Draft = Pick<Participation, 'actorIds' | 'teamIds' | 'leadActorId' | 'version'> & { reason: string }

export function TaskParticipationSummary({ task }: { task: BoardTask }) {
  const actors = task.participantActorIds ?? [], teams = task.participantTeamIds ?? []
  if (!actors.length && !teams.length && !task.participationLeadActorId) return null
  return <span className="task-participation-summary">
    {task.participationLeadActorId && <span>Lead: <ActorName id={task.participationLeadActorId}/></span>}
    {!!actors.length && <span>Participants: {actors.slice(0, 3).map((id, index) => <span key={id}>{index > 0 && ', '}<ActorName id={id}/></span>)}{actors.length > 3 && ` +${actors.length - 3} more`}</span>}
    {!!teams.length && <span>Participating teams: {teams.map(id => '&' + id).join(', ')}</span>}
  </span>
}

export function TaskParticipation({ api, taskId, onDirty, onSaved }: { api: Api; taskId: number; onDirty: (dirty: boolean) => void; onSaved?: () => void }) {
  const [record, setRecord] = useState<Participation | null>(null)
  const [actors, setActors] = useState<Actor[]>([])
  const [teams, setTeams] = useState<Team[]>([])
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const path = `/tasks/${taskId}/participation`
  useEffect(() => {
    let active = true
    setRecord(null); setDraft(null); setReady(false); setError('')
    api<Participation>(path).then(value => { if (active) setRecord(value) }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [api, path])
  useDraftReport(draft !== null || busy, onDirty)
  useEffect(() => {
    if (!draft) return
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [draft !== null])
  async function edit() {
    setError(''); setBusy(true)
    try {
      const [latest, people, groups] = await Promise.all([api<Participation>(path), api<Actor[]>('/ownership/actors'), api<Team[]>('/teams?includeArchived=true')])
      setRecord(latest); setActors(people); setTeams(groups); setReady(true)
      if (latest.canEdit) setDraft({ actorIds: latest.actorIds, teamIds: latest.teamIds, leadActorId: latest.leadActorId, version: latest.version, reason: '' })
      else setError('You no longer have permission to edit participation.')
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  const actorName = (id: string) => actors.find(a => a.id === id)?.name ?? record?.effectiveActors.find(a => a.actorId === id)?.name ?? id
  const teamName = (id: string) => teams.find(t => t.id === id)?.name ?? id
  return <section className="task-participation" aria-label="Task participants">
    <h4>Participants · task #{taskId}</h4>
    {error && <p role="alert" className="error">{error}</p>}
    {!record && !error && <p>Loading participants…</p>}
    {record && <>
      <p>Lead: {record.leadActorId ? actorName(record.leadActorId) : 'Not selected'}</p>
      {!!record.teamIds.length && <p>Teams: {record.teamIds.map(teamName).join(', ')} · follows current membership</p>}
      {record.effectiveActors.length ? <ul>{record.effectiveActors.map(actor => <li key={actor.actorId}>
        <strong>{actor.name}</strong> · {actor.kind}{!actor.active && ' · inactive'}
        {actor.explicit && ' · explicitly selected'}{actor.teamIds.length > 0 && ` · via ${actor.teamIds.map(teamName).join(', ')}`}
      </li>)}</ul> : <p>No participants selected.</p>}
      {!draft && record.canEdit && <button type="button" className="secondary" disabled={busy} onClick={() => void edit()}>Edit participants</button>}
    </>}
    {draft && ready && <form onSubmit={async event => {
      event.preventDefault(); setBusy(true); setError('')
      try {
        const saved = await api<Participation>(path, { method: 'PUT', body: JSON.stringify({
          actorIds: draft.actorIds, teamIds: draft.teamIds, leadActorId: draft.leadActorId,
          expectedVersion: draft.version, reason: draft.reason,
        }) })
        setRecord(saved); setDraft(null); onSaved?.()
      } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
    }}>
      <fieldset disabled={busy}><legend>People and agents</legend>
        {Array.from(new Set([...actors.map(a => a.id), ...draft.actorIds])).map(id => <label key={id}>
          <input type="checkbox" checked={draft.actorIds.includes(id)} onChange={e => setDraft({ ...draft,
            actorIds: e.target.checked ? [...draft.actorIds, id] : draft.actorIds.filter(a => a !== id),
            leadActorId: !e.target.checked && draft.leadActorId === id ? null : draft.leadActorId })}/>
          {actorName(id)} · {id}{!actors.some(a => a.id === id) && ' · inactive'}
        </label>)}
      </fieldset>
      <fieldset disabled={busy}><legend>Whole teams</legend>
        {Array.from(new Set([...teams.filter(t => !t.archivedAt).map(t => t.id), ...draft.teamIds])).map(id => <label key={id}>
          <input type="checkbox" checked={draft.teamIds.includes(id)} onChange={e => setDraft({ ...draft,
            teamIds: e.target.checked ? [...draft.teamIds, id] : draft.teamIds.filter(t => t !== id) })}/>
          {teamName(id)} · {id}{teams.find(t => t.id === id)?.archivedAt && ' · archived'}
        </label>)}
      </fieldset>
      <label>Accountable lead<select disabled={busy} value={draft.leadActorId ?? ''} onChange={e => setDraft({ ...draft, leadActorId: e.target.value || null })}>
        <option value="">No lead</option>{draft.actorIds.map(id => <option key={id} value={id}>{actorName(id)}</option>)}
      </select></label>
      <label>Reason for participation change<input required maxLength={1000} disabled={busy} value={draft.reason} onChange={e => setDraft({ ...draft, reason: e.target.value })}/></label>
      <p className="muted">Teams follow current membership. Participation does not start a worker or change who holds the execution lease.</p>
      <div className="participation-actions"><button disabled={busy || !draft.reason.trim()}>Save participants</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => { setDraft(null); setError('') }}>Cancel</button></div>
    </form>}
  </section>
}
