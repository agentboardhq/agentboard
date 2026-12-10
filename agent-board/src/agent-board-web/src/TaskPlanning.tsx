import { useState } from 'react'
import type { Api, BoardTask } from './api'
import { Modal } from './Modal'
import './TaskPlanning.css'

export type PlanningDraft = { hours: string; start: string; deadline: string }
export const emptyPlanning: PlanningDraft = { hours: '', start: '', deadline: '' }

// datetime-local represents the viewer's wall clock; the API receives an unambiguous UTC instant.
function localInput(value?: string | null) {
  if (!value) return ''
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}
export function planningValues(draft: PlanningDraft) {
  return {
    estimatedWorkHours: draft.hours === '' ? null : Number(draft.hours),
    plannedStartAt: draft.start ? new Date(draft.start).toISOString() : null,
    dueAt: draft.deadline ? new Date(draft.deadline).toISOString() : null,
  }
}
export function PlanningFields({ value, onChange }: { value: PlanningDraft; onChange: (value: PlanningDraft) => void }) {
  return <fieldset className="task-planning-fields"><legend>Task planning</legend>
    <label>Estimated work hours<input aria-label="Estimated work hours" type="number" min="0" max="1000000" step="any"
      value={value.hours} onChange={e => onChange({ ...value, hours: e.target.value })}/></label>
    <label>Planned start<input aria-label="Planned start" type="datetime-local" step="1"
      value={value.start} onChange={e => onChange({ ...value, start: e.target.value })}/></label>
    <label>Deadline<input aria-label="Deadline" type="datetime-local" step="1"
      value={value.deadline} onChange={e => onChange({ ...value, deadline: e.target.value })}/></label>
    <p className="muted">Estimates are person-hours, not elapsed time. Dates use your local timezone ({Intl.DateTimeFormat().resolvedOptions().timeZone}). Blank values mean unset. Planning does not block claims or change worker limits.</p>
  </fieldset>
}

export function TaskPlanningSummary({ task }: { task: BoardTask }) {
  return <>
    {task.estimatedWorkHours != null && <span>Estimated effort: {task.estimatedWorkHours} work hours</span>}
    {task.plannedStartAt && <span>Planned start: <time dateTime={task.plannedStartAt}>{new Date(task.plannedStartAt).toLocaleString()}</time></span>}
  </>
}

export function TaskPlanningAudit({ note }: { note: string }) {
  try {
    const { previous, current } = JSON.parse(note)
    const date = (value: unknown) => value == null ? 'unset' : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : String(value)
    const hours = (value: unknown) => value == null ? 'unset' : `${value} work hours`
    if (!previous || !current) return <>{note}</>
    return <>Estimated effort: {hours(previous.estimatedWorkHours)} → {hours(current.estimatedWorkHours)}.
      {' '}Planned start: {date(previous.plannedStartAt)} → {date(current.plannedStartAt)}.
      {' '}Deadline: {date(previous.dueAt)} → {date(current.dueAt)}.</>
  } catch { return <>{note}</> }
}

export function TaskPlanningEditor({ task, api, identity, active, onSaved, onClose }: {
  task: BoardTask; api: Api; identity: string; active: boolean; onSaved: () => void; onClose: () => void
}) {
  const [original] = useState(task)
  const [initial] = useState(() => ({ hours: original.estimatedWorkHours?.toString() ?? '', start: localInput(original.plannedStartAt), deadline: localInput(original.dueAt) }))
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  function dismiss() {
    if (!busy && (JSON.stringify(draft) === JSON.stringify(initial) || window.confirm('Discard unsaved task planning?'))) onClose()
  }
  return <Modal label="Edit task planning" active={active} busy={busy} onClose={dismiss}><form className="task-planning-editor" onSubmit={async event => {
    event.preventDefault(); setBusy(true); setError('')
    try {
      const values = planningValues(draft)
      // Editing effort must not round dates to the control's display precision or change the offset
      // chosen during an ambiguous daylight-saving hour. Preserve untouched server instants exactly.
      if (draft.start === localInput(original.plannedStartAt)) values.plannedStartAt = original.plannedStartAt ?? null
      if (draft.deadline === localInput(original.dueAt)) values.dueAt = original.dueAt ?? null
      await api<BoardTask>(`/tasks/${task.id}/planning`, { method: 'PUT', body: JSON.stringify({ agent: identity, expectedVersion: original.version, ...values }) })
      onSaved()
    } catch (err) { setError((err as Error).message) }
    finally { setBusy(false) }
  }}>
    <PlanningFields value={draft} onChange={setDraft}/>
    {error && <p role="alert">{error} Your draft is preserved. Cancel and reopen after refreshing to review the latest values.</p>}
    <button className="primary" disabled={busy}>Save planning</button>
    <button className="secondary" type="button" disabled={busy} onClick={dismiss}>Cancel planning edit</button>
  </form></Modal>
}
