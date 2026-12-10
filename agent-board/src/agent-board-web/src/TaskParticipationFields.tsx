export type ParticipantSelection = { actorIds: string[]; teamIds: string[]; leadActorId: string | null }
export const emptyParticipants: ParticipantSelection = { actorIds: [], teamIds: [], leadActorId: null }

export function TaskParticipationFields({ value, onChange, actors, teams, disabled }: {
  value: ParticipantSelection; onChange: (value: ParticipantSelection) => void
  actors: { id: string; name: string; kind: string }[]; teams: { id: string; name: string }[]; disabled?: boolean
}) {
  return <fieldset className="task-participation task-participation-fields" disabled={disabled}>
    <legend>Participants (optional)</legend>
    <fieldset><legend>People and agents</legend>{actors.map(actor => <label key={actor.id}>
      <input type="checkbox" aria-label={'Participant: '+actor.name} checked={value.actorIds.includes(actor.id)} onChange={e => onChange({ ...value,
        actorIds: e.target.checked ? [...value.actorIds, actor.id] : value.actorIds.filter(id => id !== actor.id),
        leadActorId: !e.target.checked && value.leadActorId === actor.id ? null : value.leadActorId })}/>
      {actor.name} · {actor.kind}
    </label>)}</fieldset>
    <fieldset><legend>Whole teams</legend>{teams.map(team => <label key={team.id}>
      <input type="checkbox" aria-label={'Participating team: '+team.name} checked={value.teamIds.includes(team.id)} onChange={e => onChange({ ...value,
        teamIds: e.target.checked ? [...value.teamIds, team.id] : value.teamIds.filter(id => id !== team.id) })}/>
      {team.name}
    </label>)}</fieldset>
    <label>Initial accountable lead<select value={value.leadActorId ?? ''} onChange={e => onChange({ ...value, leadActorId: e.target.value || null })}>
      <option value="">No lead</option>{value.actorIds.map(id => <option key={id} value={id}>{actors.find(a => a.id === id)?.name ?? id}</option>)}
    </select></label>
    <p className="muted">Teams follow current membership. Participants are saved with the task; only one worker can hold its execution lease.</p>
  </fieldset>
}
