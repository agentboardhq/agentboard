import { routeHref } from './route'
import { useEffect, useRef, useState } from 'react'
import type { Api, TaskPage } from './api'
import { TaskParticipationSummary } from './TaskParticipation'

export function TaskParticipationTeamTasks({ api, teamId, project }: { api: Api; teamId: string; project?: string }) {
  const [page, setPage] = useState<TaskPage | null>(null)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const generation = useRef(0)
  async function load(afterId?: number) {
    const current = generation.current
    setBusy(true); setError('')
    const query = new URLSearchParams({ participantTeam: teamId, limit: '25' })
    if (afterId !== undefined) query.set('afterId', String(afterId))
    try {
      const next = await api<TaskPage>('/tasks?' + query)
      if (generation.current === current) setPage(old => ({ ...next, items: afterId === undefined ? next.items : [...(old?.items ?? []), ...next.items] }))
    } catch (e) { if (generation.current === current) setError((e as Error).message) }
    finally { if (generation.current === current) setBusy(false) }
  }
  useEffect(() => {
    generation.current++; setPage(null); void load()
    return () => { generation.current++ }
    // Each API identity represents its current project scope; old pages must never cross that boundary.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, teamId])
  return <section aria-label={'Tasks with team ' + teamId}>
    <p>Tasks selecting this whole team. Participation follows current membership; execution still uses one exclusive lease.</p>
    <button type="button" disabled={busy} onClick={() => void load()}>Refresh participating tasks</button>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">Loading participating tasks…</p>}
    {page && <>
      {!page.items.length && <p>No tasks select this team in the current project scope.</p>}
      <ul>{page.items.map(task => <li key={task.id}><a href={routeHref({kind:'task',target:String(task.id)},project)}>#{task.id} · {task.title}</a> · {task.state}<TaskParticipationSummary task={task}/></li>)}</ul>
      {page.hasMore && <button type="button" disabled={busy} onClick={() => void load(page.nextCursor)}>Load more participating tasks</button>}
    </>}
  </section>
}
