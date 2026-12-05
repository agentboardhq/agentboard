import { useEffect, useId, useRef, useState } from 'react'
import './taskparentpicker.css'

export type ParentCandidate = { id: number; title: string; parentId: number | null; state: string; depth: number }
export type ParentChange = { taskId: number; parentId: number | null; expectedVersion: number; reason: string }
export type TaskParentPickerProps = {
  active?: boolean
  task: { id: number; title: string; parentId: number | null; version: number }
  candidates: ParentCandidate[]
  loading?: boolean
  error?: string | null
  hasMore?: boolean
  loadMore: () => void
  onSearch: (query: string) => void
  onSubmit: (change: ParentChange) => void | Promise<void>
  onClose: () => void
  busy?: boolean
  submissionError?: string | null
}

export function TaskParentPicker(props: TaskParentPickerProps) {
  // A different target must never inherit a draft, version, or pending request from the old one.
  return <ParentDraft key={props.task.id} {...props}/>
}

function ParentDraft({ active=true, task, candidates, loading, error, hasMore, loadMore, onSearch, onSubmit, onClose, busy, submissionError }: TaskParentPickerProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const id = useId()
  const [version, setVersion] = useState(task.version)
  const [parent, setParent] = useState<{ id: number; title: string } | null | undefined>(undefined)
  const [reason, setReason] = useState(''), [query, setQuery] = useState('')
  const [pending, setPending] = useState(false), [failure, setFailure] = useState('')
  const sending = useRef(false)
  // Search pages are partial: retain previously observed edges so searching cannot hide a known cycle.
  const [history, setHistory] = useState(() => ({ page: candidates, known: new Map(candidates.map(candidate => [candidate.id, candidate])) }))
  let known = history.known
  if (history.page !== candidates) {
    known = new Map(history.known)
    for (const candidate of candidates) known.set(candidate.id, candidate)
    setHistory({ page: candidates, known })
  }
  const children = new Map<number, number[]>()
  for (const candidate of known.values()) {
    if (candidate.parentId !== null) {
      const siblings = children.get(candidate.parentId) ?? []
      siblings.push(candidate.id)
      children.set(candidate.parentId, siblings)
    }
  }
  const excluded = new Set([task.id]), queue = [task.id]
  // Each known id enters the queue once, bounding traversal even for malformed cyclic data.
  for (let at = 0; at < queue.length; at++) {
    for (const child of children.get(queue[at]) ?? []) {
      if (!excluded.has(child)) { excluded.add(child); queue.push(child) }
    }
  }
  const allowed = (candidate: { id: number }) => !excluded.has(candidate.id) && !['done', 'cancelled'].includes(known.get(candidate.id)?.state ?? '')
  const term = query.trim().replace(/^#/, '').toLocaleLowerCase()
  const options = [...new Map(candidates.map(candidate => [candidate.id, candidate])).values()].filter(candidate =>
    allowed(candidate) && (!term || String(candidate.id) === term || candidate.title.toLocaleLowerCase().includes(term)))
  const locked = !!busy || pending
  const valid = parent !== undefined && (parent === null || allowed(parent))
  const hasReason = reason.trim().length > 0
  const newerVersion = task.version > version
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const node=dialog.current
    if(!active)return
    node?.showModal()
    dialog.current?.querySelector('input')?.focus()
    return () => { node?.close(); if(previous?.isConnected)previous.focus() }
  }, [active])
  async function submit() {
    if (locked || sending.current || !valid || !hasReason) return
    sending.current = true; setPending(true); setFailure('')
    try {
      await onSubmit({ taskId: task.id, parentId: parent?.id ?? null, expectedVersion: version, reason })
    } catch (e) {
      setFailure(e instanceof Error ? e.message : 'Unable to save. Review the draft and try again.')
    } finally { sending.current = false; setPending(false) }
  }
  return <dialog ref={dialog} className="task-parent-picker" aria-labelledby={`${id}-title`} aria-describedby={`${id}-scope`}
    onCancel={e => { e.preventDefault(); if (!locked) onClose() }}>
    <form onSubmit={e => { e.preventDefault(); void submit() }} aria-busy={locked}>
      <h2 id={`${id}-title`}>Change parent of #{task.id}: {task.title}</h2>
      <p>Current parent: {task.parentId === null ? 'Top-level' : `#${task.parentId}`}</p>
      <p>Current task version: {task.version}. Draft expected version: {version}.</p>
      {newerVersion && <div className="task-parent-picker-preview">
        <p role="status">This task has changed. Review its current parent and version before updating the draft version. Your chosen parent and reason will be retained.</p>
        <button type="button" disabled={locked} onClick={() => {
          // Only explicit review rebases a failed draft; incoming updates must never retry a move.
          if (!locked && !sending.current) setVersion(task.version)
        }}>Review latest task version</button>
      </div>}
      <p id={`${id}-scope`}>Candidates may be a partial listing. Missing tasks may still be valid parents. Server validation is required before any move is applied.</p>
      <label htmlFor={`${id}-search`}>Search parent tasks</label>
      <input id={`${id}-search`} type="search" value={query} disabled={locked}
        onChange={e => { setQuery(e.target.value); onSearch(e.target.value) }}/>
      <fieldset disabled={locked}>
        <legend>Choose parent</legend>
        <label><input type="radio" name={`${id}-parent`} checked={parent === null} onChange={() => setParent(null)}/> Make top-level</label>
        <div className="task-parent-picker-options">
          {options.map(candidate => <label key={candidate.id}>
            <input type="radio" name={`${id}-parent`} checked={parent?.id === candidate.id} onChange={() => setParent(candidate)}/>
            <span>#{candidate.id} {candidate.title} <small>({candidate.state}, depth {candidate.depth})</small></span>
          </label>)}
        </div>
      </fieldset>
      {loading && <p role="status">Loading parent candidates…</p>}
      {error && <p role="alert">{error}</p>}
      {!loading && !options.length && <p>No eligible candidates in this page. Try another search.</p>}
      {hasMore && <p>Partial results: more candidates are available.</p>}
      {(hasMore || error) && <button type="button" disabled={loading || locked} onClick={loadMore}>{error ? 'Retry loading candidates' : 'Load more candidates'}</button>}
      <label htmlFor={`${id}-reason`}>Reason</label>
      <textarea id={`${id}-reason`} required value={reason} disabled={locked} onChange={e => setReason(e.target.value)}/>
      {!hasReason && <p>A nonblank reason is required to save this move.</p>}
      <div className="task-parent-picker-preview" aria-live="polite">
        <p>Chosen parent: {parent === undefined ? 'Choose an option' : parent === null ? 'Top-level' : `#${parent.id} ${parent.title}`}</p>
        <p>Reason: {reason || 'No reason entered'}</p>
        {parent && !valid && <p role="alert">The chosen parent is no longer eligible. Choose another option.</p>}
      </div>
      {(submissionError || failure) && <p role="alert">{submissionError || failure}</p>}
      <footer><button type="button" disabled={locked} onClick={onClose}>Cancel</button>
        <button type="submit" className="primary" disabled={locked || !valid || !hasReason}>{locked ? 'Saving…' : 'Save'}</button></footer>
    </form>
  </dialog>
}
