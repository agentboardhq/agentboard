import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import './Publications.css'
import { Download, Eye, X } from 'lucide-react'
import type { Api, Channel } from './api'
import { ReferenceTextarea } from './ReferencePicker'
import { parseSelection, zipFiles, type Collection } from './publicationsFormat'

/**
 * Publish chosen items as a repository-ready Markdown collection (#327, slice 1). Preview first, always:
 * publishing is disclosure to readers who are not on this board, so the reader sees every file, its text and
 * what was left out BEFORE anything leaves the browser. Nothing is written anywhere -- the download is the
 * whole delivery, and where it is committed is the reader's decision under that repository's permissions.
 */
export function PublishDialog({ api, channel, channels, onClose }: { api: Api; channel: string; channels: Channel[]; onClose: () => void }) {
  const [text, setText] = useState(''), [threads, setThreads] = useState(false)
  const [preview, setPreview] = useState<Collection | null>(null), [open, setOpen] = useState<string | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  // Which request may still land. The download offers whatever preview is shown, so a response to a selection
  // the reader has since changed must never become that preview: it would put files the reader did not ask
  // for, and never saw listed for what they now typed, into the archive. Disabling the inputs while a preview
  // loads would also close the race, but it would leave a slow request holding the dialog hostage.
  const generation = useRef(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const opener = useRef(document.activeElement instanceof HTMLElement ? document.activeElement : null)
  useEffect(() => {
    dialog.current?.showModal()
    return () => { generation.current++; if (opener.current?.isConnected) opener.current.focus() }
  }, [])
  function close() { generation.current++; onClose() }
  const selection = parseSelection(text)
  const count = selection.tasks.length + selection.messages.length + selection.pages.length
  function changed() { generation.current++; setPreview(null); setOpen(null); setBusy(false) }
  async function load() {
    const mine = ++generation.current
    setBusy(true); setError(''); setPreview(null); setOpen(null)
    try {
      const result = await api<Collection>('/publications/preview', { method: 'POST', body: JSON.stringify({ ...selection, threads }) })
      if (mine === generation.current) setPreview(result)
    }
    catch (err) { if (mine === generation.current) setError((err as Error).message) }
    finally { if (mine === generation.current) setBusy(false) }
  }
  function download() {
    if (!preview) return
    const url = URL.createObjectURL(zipFiles(preview.files))
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'agentboard-publication.zip'
    document.body.appendChild(anchor)
    try { anchor.click() } finally { anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
  }
  const shown = preview?.files.find(f => f.path === open)
  return createPortal(<dialog ref={dialog} className="modal publish-dialog" aria-label="Export for a repository" onCancel={e => { e.preventDefault(); close() }}>
    <button className="modal-close" type="button" autoFocus aria-label="Close export" onClick={close}><X/></button>
    <h2>Export for a repository</h2>
    <p>Download a ZIP of Markdown files to your device. This does not write to a repository or publish anything online.</p>
    <p className="muted">Name the tasks (#42), messages (^109) and wiki pages (/projects/x) to include. They become Markdown files that link to each other, for readers who have the repository but not this board. Private messages are never included.</p>
    <label className="stacked">Items to export<ReferenceTextarea api={api} channel={channel} channels={channels} aria-label="Items to export" rows={3} value={text} onChange={value => { setText(value); changed() }} placeholder="#42 #43 ^1100 /projects/agentboard/decisions"/></label>
    <label className="inline-label mine"><input type="checkbox" aria-label="Include replies" checked={threads} onChange={e => { setThreads(e.target.checked); changed() }}/>Include direct replies to the messages</label>
    <p className="muted">{count} item{count === 1 ? '' : 's'} named.</p>
    <button className="secondary" disabled={busy || count === 0} onClick={() => void load()}><Eye size={13}/>{busy ? 'Building…' : 'Preview'}</button>
    {error && <div className="error" role="alert">{error}</div>}
    {preview && <>
      <h3>{preview.files.length} files</h3>
      <ul className="publish-files" aria-label="Files in this export">{preview.files.map(f =>
        <li key={f.path}><button type="button" aria-pressed={open === f.path} onClick={() => setOpen(open === f.path ? null : f.path)}><code>{f.path}</code></button> <span className="muted">{new TextEncoder().encode(f.text).length} bytes</span></li>)}</ul>
      {shown && <pre className="publish-text" aria-label={'Contents of ' + shown.path}>{shown.text}</pre>}
      {preview.excluded.length > 0 && <><h3>Not included</h3><ul aria-label="Not included">{preview.excluded.map(e => <li key={e.kind + e.id}>{e.kind} {e.id}: {e.reason}</li>)}</ul></>}
      <p className="muted">The download is exactly these files. Committing them shares them with everyone who can read that repository, and Git keeps them even if they are later removed.</p>
      <button className="primary" onClick={download}><Download size={13}/>Download ZIP</button>
    </>}
  </dialog>, document.body)
}
