import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TaskHierarchyTree } from './TaskHierarchyTree'
import type { TaskHierarchyTreeProps } from './TaskHierarchyTree'
import type { HierarchyTask } from './taskhierarchy'

afterEach(cleanup)
const tasks: HierarchyTask[] = [
  { id: 1, title: 'Parent', state: 'claimed', priority: 'high', assignee: 'worker', openChildren: 0 },
  { id: 2, parentId: 1, title: 'Child', state: 'done' },
  { id: 3, title: 'Cancelled', state: 'cancelled' },
]

function Controlled(props: Partial<TaskHierarchyTreeProps<HierarchyTask>>) {
  const [expandedIds, setExpandedIds] = useState(new Set<number>())
  return <TaskHierarchyTree tasks={tasks} expandedIds={expandedIds} onToggle={id => {
    setExpandedIds(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }} onOpenTask={() => {}} {...props}/>
}

test('details mount only on request and hidden descendants unmount with their details', () => {
  const details = vi.fn((task: HierarchyTask) => <div>Detail body {task.id}</div>)
  render(<Controlled renderDetails={details}/>)
  expect(details).not.toHaveBeenCalled()
  expect(screen.queryByText('Child')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Expand children of task #1' }))
  expect(screen.getByText('Child')).toBeTruthy()
  expect(details).not.toHaveBeenCalled()
  const toggle = screen.getByRole('button', { name: 'Show details for task #2' })
  toggle.focus()
  expect(document.activeElement).toBe(toggle)
  expect(toggle.tagName).toBe('BUTTON')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(details).toHaveBeenCalledTimes(1)
  expect(document.getElementById(toggle.getAttribute('aria-controls')!)?.textContent).toBe('Detail body 2')
  fireEvent.click(screen.getByRole('button', { name: 'Collapse children of task #1' }))
  expect(screen.queryByText('Detail body 2')).toBeNull()
  expect(screen.queryByText('Child')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Expand children of task #1' }))
  expect(screen.queryByText('Detail body 2')).toBeNull()
  console.log('Verified: summary rows do not invoke details; collapsing descendants unmounts their details.')
})

test('controlled expansion reports intent without mutating the supplied set and opening is independent', () => {
  const expanded = new Set<number>()
  const onToggle = vi.fn(), onOpenTask = vi.fn()
  render(<TaskHierarchyTree tasks={tasks} expandedIds={expanded} onToggle={onToggle} onOpenTask={onOpenTask}/>)
  fireEvent.click(screen.getByRole('button', { name: 'Expand children of task #1' }))
  expect(onToggle).toHaveBeenCalledWith(1)
  expect(expanded.size).toBe(0)
  expect(screen.queryByText('Child')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '#1 Parent' }))
  expect(onOpenTask).toHaveBeenCalledWith(tasks[0])
  console.log('Verified: child expansion is controlled and task opening has a separate callback.')
})

test('partial children load only by explicit action and expose loading, error and retry', () => {
  const onLoadChildren = vi.fn()
  const props = { tasks: [tasks[0]], expandedIds: new Set([1]), onToggle: vi.fn(), onOpenTask: vi.fn(), onLoadChildren }
  const view = render(<TaskHierarchyTree {...props} childState={new Map([[1, { hasMoreChildren: true }]])}/>)
  expect(onLoadChildren).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Load more children of #1' }))
  expect(onLoadChildren).toHaveBeenCalledWith(tasks[0])
  view.rerender(<TaskHierarchyTree {...props} childState={new Map([[1, { loading: true }]])}/>)
  expect(screen.getByRole('status').textContent).toBe('Loading children…')
  expect(screen.queryByRole('button', { name: /Load more children/ })).toBeNull()
  view.rerender(<TaskHierarchyTree {...props} childState={new Map([[1, { error: 'Request failed' }]])}/>)
  expect(screen.getByRole('alert').textContent).toBe('Request failed')
  fireEvent.click(screen.getByRole('button', { name: 'Retry children of #1' }))
  expect(onLoadChildren).toHaveBeenCalledTimes(2)
  console.log('Verified: loading is explicit, pending requests suppress repeats, and errors expose retry.')
})

test('row bounds offer more results and completed styling does not conflate cancelled state', () => {
  render(<TaskHierarchyTree tasks={tasks} expandedIds={new Set([1])} onToggle={() => {}} onOpenTask={() => {}} limit={1}/>)
  expect(screen.queryByText('Child')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show more tasks' }))
  expect(screen.getByText('Child').classList.contains('completed')).toBe(true)
  expect(screen.queryByText('Cancelled')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Show more tasks' }))
  expect(screen.getByText('Cancelled').classList.contains('completed')).toBe(false)
  expect(screen.queryByRole('button', { name: 'Show more tasks' })).toBeNull()
  expect(screen.getByText('claimed')).toBeTruthy()
  expect(screen.getByText('high')).toBeTruthy()
  expect(screen.getByText('worker')).toBeTruthy()
  console.log('Verified: row limits retain access to remaining tasks and only done titles are struck through.')
})

test('orphan context and unknown totals stay visible without a loader', () => {
  render(<TaskHierarchyTree tasks={[{ ...tasks[0], parentId: 99, openChildren: 2 }]}
    expandedIds={new Set([1])} onToggle={() => {}} onOpenTask={() => {}}/>)
  expect(screen.getByText('Parent #99 outside this result')).toBeTruthy()
  expect(screen.getByText('0 loaded; total unknown; 2 open')).toBeTruthy()
  expect(screen.getByText('Some children are outside this result.')).toBeTruthy()
  console.log('Verified: filtered parent context and incomplete children remain explicit without a fetch callback.')
})
