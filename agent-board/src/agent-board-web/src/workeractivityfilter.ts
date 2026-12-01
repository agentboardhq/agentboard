import { workerRunOutcome } from './workerrunoutcome'

export const workerActivityFilters = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'needs-attention', label: 'Needs attention' },
  { id: 'finished', label: 'Finished' },
  { id: 'cancelled', label: 'Cancelled' },
] as const

export type WorkerActivityFilter = typeof workerActivityFilters[number]['id']
export type WorkerActivityCategory = Exclude<WorkerActivityFilter, 'all'>
export type WorkerActivityRecord = { readonly status?: unknown; readonly answer?: unknown }
export type WorkerActivityCounts = Record<WorkerActivityFilter, number>

/** A reported activity category, not proof of live execution or task acceptance. */
export function classifyWorkerActivity(record: WorkerActivityRecord | null | undefined): {
  category: WorkerActivityCategory; outcomeLabel: string
} {
  const outcomeLabel = workerRunOutcome(
    typeof record?.status === 'string' ? record.status : '',
    typeof record?.answer === 'string' ? record.answer : '',
  )
  switch (outcomeLabel) {
    case 'Starting':
    case 'Working': return { category: 'active', outcomeLabel }
    case 'Finished': return { category: 'finished', outcomeLabel }
    case 'Cancelled': return { category: 'cancelled', outcomeLabel }
    // A turn ending, a stop, or an unreadable result cannot establish success.
    // Preserve the outcome label so grouping never calls clarification a failure.
    default: return { category: 'needs-attention', outcomeLabel }
  }
}

/** Counts always describe the supplied loaded records, including repeated records. */
export function filterWorkerActivity<T extends WorkerActivityRecord | null | undefined>(
  records: readonly T[], filter: WorkerActivityFilter = 'all',
): {
  basis: 'loaded-records'; counts: WorkerActivityCounts; items: T[]; visibleCount: number
} {
  const counts: WorkerActivityCounts = { all: 0, active: 0, 'needs-attention': 0, finished: 0, cancelled: 0 }
  const items: T[] = []
  for (const record of records) {
    const { category } = classifyWorkerActivity(record)
    counts.all++
    counts[category]++
    if (filter === 'all' || filter === category) items.push(record)
  }
  return { basis: 'loaded-records', counts, items, visibleCount: items.length }
}
