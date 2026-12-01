import { expect, test } from 'vitest'
import { buildTaskHierarchy, childSummary, visibleTaskRows } from './taskhierarchy'
import type { HierarchyTask } from './taskhierarchy'

const task = (id: number, parentId?: number): HierarchyTask => ({ id, parentId, title: `Task ${id}`, state: 'open' })

test('source sibling order survives expansion and collapsed descendants are excluded', () => {
  const { roots } = buildTaskHierarchy([task(4, 1), task(1), task(3, 1), task(2)])
  expect(visibleTaskRows(roots, new Set()).rows.map(r => r.node.task.id)).toEqual([1, 2])
  expect(visibleTaskRows(roots, new Set([1])).rows.map(r => r.node.task.id)).toEqual([1, 4, 3, 2])
  const bounded = visibleTaskRows(roots, new Set([1]), 2)
  expect(bounded.rows.map(r => r.node.task.id)).toEqual([1, 4])
  expect(bounded.hasMore).toBe(true)
  console.log('Verified: sibling order, collapsed descendants and bounded preorder rendering.')
})

test('missing parents, cycles and duplicate pages preserve every unique match', () => {
  const tasks = [task(9, 99), task(1, 2), task(2, 1), task(3, 3), task(4, 2), { ...task(4), title: 'Duplicate' }]
  const model = buildTaskHierarchy(tasks)
  const visible = visibleTaskRows(model.roots, new Set(tasks.map(t => t.id)))
  expect(visible.rows.map(r => r.node.task.id).sort()).toEqual([1, 2, 3, 4, 9])
  expect(model.roots.find(n => n.task.id === 9)?.context).toBe('missing-parent')
  expect(model.roots.filter(n => n.context === 'cycle')).toHaveLength(2)
  expect(model.duplicateIds).toEqual(new Set([4]))
  expect(visible.rows.find(r => r.node.task.id === 4)?.node.task.title).toBe('Task 4')
  console.log('Verified: orphan and cycle matches remain reachable; overlapping IDs retain their first summary.')
})

test('deep hierarchies do not depend on the JavaScript call stack', () => {
  const tasks = Array.from({ length: 20000 }, (_, i) => task(i, i === 0 ? undefined : i - 1))
  const { roots } = buildTaskHierarchy(tasks)
  const visible = visibleTaskRows(roots, new Set(tasks.map(t => t.id)), 20000)
  expect(visible.rows).toHaveLength(20000)
  expect(visible.rows.at(-1)?.depth).toBe(19999)
  expect(visible.hasMore).toBe(false)
  console.log('Verified: a 20,000-level hierarchy builds and traverses without recursive stack overflow.')
})

test('open child counts never imply total children or hide loaded completed children', () => {
  const { roots } = buildTaskHierarchy([{ ...task(1), openChildren: 0 }, { ...task(2, 1), state: 'done' }])
  expect(childSummary(roots[0])).toMatchObject({ expandable: true, label: '1 loaded; total unknown; 0 open' })
  expect(childSummary(roots[0], { hasMoreChildren: true }).incomplete).toBe(true)
  expect(childSummary({ task: { ...task(1), childCount: 3 }, children: [] }).incomplete).toBe(true)
  expect(childSummary({ task: { ...task(1), openChildren: 2 }, children: [] }).label).toBe('0 loaded; total unknown; 2 open')
  expect(childSummary({ task: task(1), children: [] }, { error: 'Unavailable' }).expandable).toBe(true)
  console.log('Verified: open counts remain lower bounds and completed child records remain expandable.')
})
