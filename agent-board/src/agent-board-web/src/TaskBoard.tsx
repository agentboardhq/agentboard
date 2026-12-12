import type { BoardTask } from './api'
import { TaskPlanningSummary } from './TaskPlanning'
import { TaskParticipationSummary } from './TaskParticipation'

const columns = [
  ['open', 'Open'], ['claimed', 'Claimed'], ['blocked', 'Blocked or deferred'],
  ['orphaned', 'Orphaned'], ['done', 'Done'], ['cancelled', 'Cancelled'],
] as const

/** The API's effective state already accounts for expired leases and blockers. Keeping that state
 * avoids turning a planning view into a second workflow that can disagree with claim checks. */
export function TaskBoard({ tasks, selectedId, onSelect }: {
  tasks: BoardTask[]; selectedId: number | null; onSelect: (id: number) => void
}) {
  return <section className="task-board" aria-label="Task board">
    <p className="task-board-help">{tasks.length} loaded tasks matching the current project and filters. Open a card to use its task actions. Columns follow task state; claiming, assigning and completing work use the existing permission and lease checks.</p>
    <div className="task-board-columns">
      {columns.map(([state, label]) => {
        const items = tasks.filter(t => t.state === state)
        return <section className={'task-board-column '+state} key={state} aria-label={label+' tasks'}>
          <h2>{label}<span aria-label={items.length+' loaded tasks'}>{items.length}</span></h2>
          {!items.length && <p className="task-board-empty">No loaded tasks</p>}
          {items.map(t => <button type="button" className={'task-board-card'+(selectedId===t.id?' selected':'')} key={t.id}
            aria-label={'Open task #'+t.id+': '+t.title} aria-pressed={selectedId===t.id} onClick={()=>onSelect(t.id)}>
            <span className="task-board-card-meta"><span>#{t.id} · {t.channel}</span><span className={'priority-pill '+(t.priority??'normal')}>{t.priority??'normal'}</span></span>
            <strong>{t.title}</strong>
            <TaskPlanningSummary task={t}/>
            <TaskParticipationSummary task={t}/>
            {t.state==='claimed'&&<span>Held by {t.assignee}{t.accepted===false?' · assigned, not picked up yet':''}</span>}
            {t.storedState==='claimed'&&t.state==='open'&&<span>Lease lapsed · previously {t.assignee}</span>}
            {t.notYetStarted&&t.notBefore&&<span>Deferred until {new Date(t.notBefore).toLocaleString()}</span>}
            {!!t.blockedBy?.length&&<span>Waiting on {t.blockedBy.map(id=>'#'+id).join(', ')}</span>}
            {t.blockedReason&&<span>{t.blockedReason}</span>}
            {!!t.pathConflicts?.length&&<span>{t.pathConflicts.length} path reservation conflict(s)</span>}
            {t.parentId&&<span>Subtask of #{t.parentId}</span>}
            {!!t.openChildren&&<span>{t.openChildren} open subtask(s)</span>}
            {t.dueAt&&<span>{t.overdue?'Overdue · ':'Due '}{new Date(t.dueAt).toLocaleString()}</span>}
          </button>)}
        </section>
      })}
    </div>
  </section>
}
