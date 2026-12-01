export interface HierarchyTask {
  id: number
  parentId?: number | null
  title: string
  state: string
  priority?: string | null
  assignee?: string | null
  openChildren?: number
  childCount?: number
}

export interface HierarchyNode<T extends HierarchyTask> {
  task: T
  children: HierarchyNode<T>[]
  context?: 'missing-parent' | 'cycle'
}

export interface HierarchyRow<T extends HierarchyTask> {
  node: HierarchyNode<T>
  depth: number
}

/** First occurrence wins when pages overlap; sibling order stays the source's order. */
export function buildTaskHierarchy<T extends HierarchyTask>(tasks: readonly T[]) {
  const nodes = new Map<number, HierarchyNode<T>>()
  const duplicateIds = new Set<number>()
  for (const task of tasks) {
    if (nodes.has(task.id)) duplicateIds.add(task.id)
    else nodes.set(task.id, { task, children: [] })
  }
  const parents = new Map<number, number>()
  for (const [id, node] of nodes) {
    const parent = node.task.parentId
    if (parent == null) continue
    if (nodes.has(parent)) parents.set(id, parent)
    else node.context = 'missing-parent'
  }
  // Cut one edge per cycle before building children. Iteration also tolerates very deep imports.
  const settled = new Set<number>()
  for (const start of nodes.keys()) {
    const path = new Set<number>()
    let id: number | undefined = start
    while (id !== undefined && !settled.has(id)) {
      if (path.has(id)) {
        parents.delete(id)
        nodes.get(id)!.context = 'cycle'
        break
      }
      path.add(id)
      id = parents.get(id)
    }
    for (const visited of path) settled.add(visited)
  }
  const roots: HierarchyNode<T>[] = []
  for (const [id, node] of nodes) {
    const parent = parents.get(id)
    if (parent === undefined) roots.push(node)
    else nodes.get(parent)!.children.push(node)
  }
  return { roots, duplicateIds }
}

/** A bounded preorder walk never visits collapsed descendants. */
export function visibleTaskRows<T extends HierarchyTask>(
  roots: readonly HierarchyNode<T>[], expandedIds: ReadonlySet<number>, limit = 100,
): { rows: HierarchyRow<T>[]; hasMore: boolean } {
  const bound = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 100
  const stack = roots.map(node => ({ node, depth: 0 })).reverse()
  const rows: HierarchyRow<T>[] = []
  while (stack.length && rows.length < bound) {
    const row = stack.pop()!
    rows.push(row)
    if (expandedIds.has(row.node.task.id)) {
      for (let i = row.node.children.length - 1; i >= 0; i--) {
        stack.push({ node: row.node.children[i], depth: row.depth + 1 })
      }
    }
  }
  return { rows, hasMore: stack.length > 0 }
}

export interface ChildLoadState {
  hasMoreChildren?: boolean
  loading?: boolean
  error?: string | null
}

export function childSummary<T extends HierarchyTask>(node: HierarchyNode<T>, load: ChildLoadState = {}) {
  const { task, children } = node
  const loaded = children.length
  const total = task.childCount
  // Open children is only a lower bound, never a total (closed children may be absent).
  const incomplete = load.hasMoreChildren === true || (total !== undefined && total > loaded)
    || (task.openChildren !== undefined && task.openChildren > loaded)
  const expandable = loaded > 0 || incomplete || !!load.loading || !!load.error
  const label = `${loaded} loaded${total === undefined ? '; total unknown' : ` / ${total} total`}`
    + (task.openChildren === undefined ? '' : `; ${task.openChildren} open`)
  return { loaded, incomplete, expandable, label }
}
