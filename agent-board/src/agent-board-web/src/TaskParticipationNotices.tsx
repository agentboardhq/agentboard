import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'
import './TaskParticipation.css'

type Notice = { id: number; taskId: number; taskTitle: string; reason: string; occurredAt: string }
type NoticePage = { items: Notice[]; hasMore: boolean; nextCursor: number }

export function TaskParticipationNotices({ api, onOpenTask }: { api: Api; onOpenTask?: (id: number, title: string) => void }) {
  const [open, setOpen] = useState(false), [page, setPage] = useState<NoticePage | null>(null)
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState<number | null>(null), [error, setError] = useState('')
  const generation = useRef(0)
  async function load(afterId = 0) {
    const current = ++generation.current
    setLoading(true); setError('')
    try {
      const next = await api<NoticePage>(`/tasks/participation-notices?unreadOnly=true&limit=25&afterId=${afterId}`)
      if (current === generation.current) setPage(previous => ({ ...next, items: afterId && previous ? [...previous.items, ...next.items] : next.items }))
    } catch (e) { if (current === generation.current) setError((e as Error).message) }
    finally { if (current === generation.current) setLoading(false) }
  }
  useEffect(() => {
    setPage(null); setBusy(null); setError('')
    if (open) void load()
    return () => { generation.current++ }
  }, [api, open])
  async function acknowledge(id: number) {
    const current = generation.current
    setBusy(id); setError('')
    try {
      await api(`/tasks/participation-notices/${id}/acknowledge`, { method: 'POST', body: '{}' })
      if (current === generation.current) setPage(previous => previous && ({ ...previous, items: previous.items.filter(n => n.id !== id) }))
    } catch (e) { if (current === generation.current) setError((e as Error).message) }
    finally { if (current === generation.current) setBusy(null) }
  }
  return <section className="task-participation-notices" aria-label="Participation notices">
    <button type="button" className="secondary" aria-expanded={open} onClick={() => setOpen(value => !value)}>Participation notices</button>
    {open && <div className="task-participation">
      <h3>Your participation notices</h3>
      <p>Changes involving you or your current teams. Marking a notice seen does not accept or start work.</p>
      <button type="button" className="secondary" disabled={loading || busy !== null} onClick={() => void load()}>Refresh notices</button>
      {error && <p role="alert" className="error">{error}</p>}
      {loading && <p role="status">Loading notices…</p>}
      {page && !page.items.length && !loading && !page.hasMore && <p>No unseen participation notices.</p>}
      <ul>{page?.items.map(notice => <li key={notice.id}>
        {onOpenTask ? <button type="button" className="secondary" onClick={() => onOpenTask(notice.taskId, notice.taskTitle)}>#{notice.taskId} · {notice.taskTitle}</button>
          : <strong>#{notice.taskId} · {notice.taskTitle}</strong>}
        <p>{notice.reason} · <time dateTime={notice.occurredAt}>{new Date(notice.occurredAt).toLocaleString()}</time></p>
        <button type="button" disabled={busy !== null || loading} aria-label={`Mark notice ${notice.id} seen`} onClick={() => void acknowledge(notice.id)}>Mark seen</button>
      </li>)}</ul>
      {page?.hasMore && <button type="button" className="secondary" disabled={loading || busy !== null} onClick={() => void load(page.nextCursor)}>Load more notices</button>}
    </div>}
  </section>
}
