import { useEffect, useRef, useState } from 'react'
import { query, type Api, type BoardTask, type TaskPage } from '../api'
import { TaskParentPicker, type ParentChange } from './TaskParentPicker'

export function TaskParentEditor({ active=true, api, task, onClose, onSaved }: {
  active?: boolean; api: Api; task: BoardTask; onClose: () => void; onSaved: () => void
}) {
  const [current, setCurrent] = useState(task)
  const [candidates, setCandidates] = useState<BoardTask[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [hasMore, setHasMore] = useState(true)
  const cursor = useRef(0)
  const reading = useRef(false)
  const mounted = useRef(false)
  async function load() {
    if (reading.current) return
    reading.current = true; setLoading(true)
    try {
      // Parent candidates ignore task-list state filters but retain the task's channel and project.
      const page = await api<TaskPage>('/tasks' + query({ channel: task.channel, afterId: cursor.current, limit: 100 }))
      if (!mounted.current) return
      if (page.hasMore && page.nextCursor <= cursor.current) throw Error('Parent listing returned a non-advancing cursor.')
      setCandidates(old => [...new Map([...old, ...page.items].map(item => [item.id, item])).values()])
      cursor.current = page.nextCursor; setHasMore(page.hasMore); setError('')
    } catch (e) { if (mounted.current) setError((e as Error).message) }
    finally { reading.current = false; if (mounted.current) setLoading(false) }
  }
  useEffect(() => { mounted.current = true; void load(); return () => { mounted.current = false } }, [])
  useEffect(() => { setCurrent(previous => task.version > previous.version ? task : previous) }, [task])
  async function submit(change: ParentChange) {
    try {
      await api('/tasks/' + task.id + '/parent', { method: 'POST', body: JSON.stringify({
        expectedVersion: change.expectedVersion, parentId: change.parentId, reason: change.reason,
      }) })
    } catch (error) {
      // A rejected move never rebases or retries itself. Fetch current facts for explicit review.
      try {
        const fresh = await api<BoardTask>('/tasks/' + task.id)
        if (mounted.current) setCurrent(fresh)
      } catch { /* Preserve the original mutation error if its follow-up read also fails. */ }
      throw error
    }
    if (mounted.current) onSaved()
  }
  return <TaskParentPicker active={active} task={{ ...current, parentId: current.parentId ?? null }}
    candidates={candidates.map(candidate => ({ ...candidate, parentId: candidate.parentId ?? null, depth: candidate.depth ?? 0 }))}
    loading={loading} error={error} hasMore={hasMore} loadMore={() => void load()} onSearch={() => {}}
    onSubmit={submit} onClose={onClose}/>
}
