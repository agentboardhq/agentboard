import { useId, useMemo, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { buildTaskHierarchy, childSummary, visibleTaskRows } from './taskhierarchy'
import type { ChildLoadState, HierarchyRow, HierarchyTask } from './taskhierarchy'
import './taskhierarchy.css'

export interface TaskHierarchyTreeProps<T extends HierarchyTask> {
  tasks: readonly T[]
  expandedIds: ReadonlySet<number>
  onToggle: (id: number) => void
  onOpenTask: (task: T) => void
  renderDetails?: (task: T) => ReactNode
  childState?: ReadonlyMap<number, ChildLoadState>
  /** Explicit user action only; the caller owns fetching, errors and merging returned summaries. */
  onLoadChildren?: (task: T) => void
  /** Initial row bound and subsequent local "Show more" page size. Defaults to 100. */
  limit?: number
  label?: string
}

function TaskRow<T extends HierarchyTask>({ row, expandedIds, onToggle, onOpenTask, renderDetails,
  childState, onLoadChildren }: Omit<TaskHierarchyTreeProps<T>, 'tasks'> & { row: HierarchyRow<T> }) {
  const [details, setDetails] = useState(false)
  const detailsId = useId()
  const { node, depth } = row
  const task = node.task
  const load = childState?.get(task.id)
  const summary = childSummary(node, load)
  const expanded = expandedIds.has(task.id)
  return <li className="task-hierarchy-item" style={{ '--task-depth': Math.min(depth, 12) } as CSSProperties}>
    <div className="task-hierarchy-row">
      {summary.expandable ? <button type="button" className="task-hierarchy-chevron"
        aria-label={`${expanded ? 'Collapse' : 'Expand'} children of task #${task.id}`}
        aria-expanded={expanded} onClick={() => onToggle(task.id)}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button> : <span className="task-hierarchy-spacer"/>}
      <button type="button" className="task-hierarchy-open" onClick={() => onOpenTask(task)}>
        <span className="task-hierarchy-id">#{task.id}</span>{' '}
        <span className={task.state === 'done' ? 'task-hierarchy-title completed' : 'task-hierarchy-title'}>{task.title}</span>
      </button>
      <span className="task-hierarchy-state">{task.state}</span>
      <span>{task.priority ?? 'normal'}</span>
      <span>{task.assignee ?? 'Unassigned'}</span>
      <span className="task-hierarchy-count">{summary.label}</span>
      {renderDetails && <button type="button" aria-expanded={details} aria-controls={detailsId}
        aria-label={`${details ? 'Hide' : 'Show'} details for task #${task.id}`}
        onClick={() => setDetails(value => !value)}>Details</button>}
    </div>
    {node.context && <p className="task-hierarchy-context">{node.context === 'missing-parent'
      ? `Parent #${task.parentId} outside this result` : `Cycle involving parent #${task.parentId}; shown as root`}</p>}
    {depth > 0 && <span className="task-hierarchy-sr">Level {depth + 1}, parent #{task.parentId}</span>}
    {expanded && summary.expandable && <div className="task-hierarchy-children-status" aria-busy={!!load?.loading}>
      {load?.loading && <span role="status">Loading children…</span>}
      {load?.error && <span role="alert">{load.error}</span>}
      {!load?.loading && (summary.incomplete || load?.error) && (onLoadChildren
        ? <button type="button" onClick={() => onLoadChildren(task)}>{load?.error ? 'Retry' : 'Load more'} children of #{task.id}</button>
        : <span>Some children are outside this result.</span>)}
    </div>}
    {details && renderDetails && <div id={detailsId} className="task-hierarchy-details">{renderDetails(task)}</div>}
  </li>
}

/** Native disclosure buttons retain Tab/Enter/Space behavior without promising ARIA tree navigation. */
export function TaskHierarchyTree<T extends HierarchyTask>(props: TaskHierarchyTreeProps<T>) {
  const { tasks, expandedIds, limit = 100, label = 'Task hierarchy' } = props
  const pageSize = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 100
  const [pages, setPages] = useState(1)
  const model = useMemo(() => buildTaskHierarchy(tasks), [tasks])
  const visible = visibleTaskRows(model.roots, expandedIds, pageSize * pages)
  return <section className="task-hierarchy" aria-label={label}>
    {model.duplicateIds.size > 0 && <p className="task-hierarchy-context">Overlapping task IDs shown once (first summary retained).</p>}
    {visible.rows.length === 0 ? <p>No tasks in this result.</p> : <ul className="task-hierarchy-list">
      {visible.rows.map(row => <TaskRow key={row.node.task.id} {...props} row={row}/>)}</ul>}
    {visible.hasMore && <button type="button" onClick={() => setPages(value => value + 1)}>Show more tasks</button>}
  </section>
}
