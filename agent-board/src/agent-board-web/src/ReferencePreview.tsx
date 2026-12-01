import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'
import type { ReactNode, FocusEvent } from 'react'
import { X } from 'lucide-react'
import { createPortal } from 'react-dom'
import type { Api, BoardReference, BoardTask, Message, WikiPage } from './api'

export const ReferencePreviewApi = createContext<Api | null>(null)
type Preview = { title: string; detail: string }
// Scope the cache to the authenticated API instance, so sign-out drops access to cached data.
const caches = new WeakMap<Api, Map<string, { until: number; value: Promise<Preview> }>>()
function load(api: Api, r: BoardReference): Promise<Preview> {
  let cache = caches.get(api)
  if (!cache) { cache = new Map(); caches.set(api, cache) }
  const key = r.kind + '/' + r.target + '/' + r.exists, hit = cache.get(key)
  if (hit && hit.until > Date.now()) return hit.value
  const target = encodeURIComponent(r.target)
  const value = (async () => {
    if (!r.exists) return { title: r.token, detail: 'Broken reference: target does not exist.' }
    if (r.kind === 'task') {
      const t = await api<BoardTask>('/tasks/' + target, { signal: AbortSignal.timeout(5000) })
      return { title: t.title, detail: t.state + ' · Assignee: ' + (t.assignee || 'unassigned') + '\n' + t.body.slice(0, 700) }
    }
    if (r.kind === 'message') {
      const m = await api<Message>('/messages/' + target, { signal: AbortSignal.timeout(5000) })
      return { title: '^' + m.id + ' · ' + m.sender, detail: (m.rendered || m.body).slice(0, 700) }
    }
    if (r.kind === 'page') {
      const p = await api<WikiPage>('/wiki/page?path=' + target, { signal: AbortSignal.timeout(5000) })
      return { title: p.title, detail: p.markdown.slice(0, 700) }
    }
    return { title: r.label || r.token, detail: r.kind + ' · resolved board reference. Detailed preview unavailable.' }
  })()
  if (cache.size >= 100) cache.delete(cache.keys().next().value!)
  cache.set(key, { until: Date.now() + 15000, value })
  return value
}

export function ReferencePreview({ reference, children, task }: { reference: BoardReference; children: ReactNode; task?: BoardTask }) {
  const api = useContext(ReferencePreviewApi), id = useId(), anchor = useRef<HTMLSpanElement>(null)
  const panel = useRef<HTMLDivElement>(null), [open, setOpen] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelClose = () => { if (closeTimer.current !== null) clearTimeout(closeTimer.current); closeTimer.current = null }
  const leave = () => {
    // A short grace period bridges the gap without making a hovered preview a persistent dialog.
    if (closeTimer.current === null) closeTimer.current = setTimeout(() => { closeTimer.current = null; setOpen(false) }, 300)
  }
  const enter = () => { cancelClose(); setOpen(true) }
  const blur = (e: FocusEvent) => {
    const next = e.relatedTarget as Node | null
    if (!next || (!anchor.current?.contains(next) && !panel.current?.contains(next))) leave()
  }
  const [preview, setPreview] = useState<Preview | null>(null)
  const [position, setPosition] = useState({ left: 8, top: 8 })
  useEffect(() => {
    if (!open || !api) return
    let current = true
    const rect = anchor.current!.getBoundingClientRect()
    setPosition({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 376)),
      top: Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 328)) })
    setPreview(null)
    const reading = task ? Promise.resolve({ title: task.title, detail: task.state + ' · Assignee: ' + (task.assignee || 'unassigned') + '\n' + task.body.slice(0, 700) }) : load(api, reference)
    reading.then(p => { if (current) setPreview(p) }, () => {
      if (current) setPreview({ title: reference.token, detail: 'Preview unavailable. Open the reference to retry.' })
    })
    const dismiss = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return
      if (e.type === 'pointerdown' && (anchor.current?.contains(e.target as Node) || panel.current?.contains(e.target as Node))) return
      // Captured scroll events include the preview's own reading area; dismissing those
      // makes its scrollbar unusable. Only movement of the surrounding page invalidates placement.
      if (e.type === 'scroll' && e.target instanceof Node && panel.current?.contains(e.target)) return
      setOpen(false)
    }
    const move = (e: MouseEvent) => {
      const near = (node: HTMLElement | null) => {
        if (!node) return false
        const r = node.getBoundingClientRect()
        return e.clientX >= r.left - 12 && e.clientX <= r.right + 12 && e.clientY >= r.top - 12 && e.clientY <= r.bottom + 12
      }
      if (near(anchor.current) || near(panel.current)) cancelClose(); else leave()
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('keydown', dismiss)
    document.addEventListener('pointerdown', dismiss)
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', dismiss, true)
    return () => { current = false; cancelClose(); document.removeEventListener('mousemove', move); document.removeEventListener('keydown', dismiss); document.removeEventListener('pointerdown', dismiss); window.removeEventListener('resize', dismiss); window.removeEventListener('scroll', dismiss, true) }
  }, [open, api, reference.kind, reference.target, reference.exists, reference.label, reference.token, task])
  if (!api) return children
  return <span ref={anchor} className="reference-with-preview" onMouseEnter={enter} onMouseLeave={leave}
    onFocus={enter} onBlur={blur}>
    {children}<button type="button" className="reference-details" aria-label={'Preview ' + reference.token}
      aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(true)}>ⓘ</button>
    {open && createPortal(<div ref={panel} id={id} role="dialog" aria-label={'Preview ' + reference.token}
      className="reference-preview" style={position} onMouseEnter={enter} onMouseLeave={leave} onFocus={enter} onBlur={blur}>
      <div className="reference-preview-heading"><div><span className="reference-preview-kind">{reference.kind} · {reference.token}</span>
        <strong>{preview?.title || 'Loading preview…'}</strong></div>
        <button type="button" aria-label="Close preview" onClick={() => setOpen(false)}><X size={16}/></button></div>
      <div className="reference-preview-content" tabIndex={0} role="region" aria-label="Reference details"><p>{preview?.detail || 'Reading board reference.'}</p></div>
      <small className="reference-preview-footer">Preview snapshot · cached for up to 15 seconds</small>
    </div>, document.body)}
  </span>
}
