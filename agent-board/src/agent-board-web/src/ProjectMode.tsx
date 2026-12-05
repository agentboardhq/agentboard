import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Settings2, X } from 'lucide-react'
import './ProjectMode.css'
import type { Api, ProjectList, ProjectMode } from './api'

type Preview = { current: ProjectMode; project: string | null; confirmation: string; notice: string;
  inventory: { id: string; channels: number; messages: number; tasks: number; pages: number; milestones?: number; issues?: number; connections: number }[] }

export function ProjectModeSettings({ api, projects, activeView=true, onState }: { api: Api; projects: ProjectList; activeView?:boolean; onState?:(state:{open:boolean;pending:boolean})=>void }) {
  const generation = useRef(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const projectName = (id: string) => projects.items.find(p => p.id === id)?.name ?? id
  function open() {
    generation.current++; setBusy(false)
    setTarget(projects.projectMode?.project ?? ''); setPreview(null); setAcknowledged(false); setError('')
    setOpened(true)
  }
  function close() { if (applying) return; generation.current++; setOpened(false) }
  const [opened,setOpened]=useState(false)
  const [target, setTarget] = useState(projects.projectMode?.project ?? '')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [applying, setApplying] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  useLayoutEffect(()=>{onState?.({open:opened,pending:applying})},[opened,applying,onState])
  useLayoutEffect(()=>()=>onState?.({open:false,pending:false}),[onState])
  useLayoutEffect(()=>{
    const node=dialog.current!
    // Retaining a review must not keep another destination inert. Visibility never cancels its request or discards its acknowledgement.
    if(activeView&&opened){if(!node.open)node.showModal()}
    else if(node.open){node.close();if(activeView)trigger.current?.focus()}
  },[activeView,opened])
  async function inspect() {
    const request = ++generation.current
    setBusy(true); setError(''); setPreview(null); setAcknowledged(false)
    try {
      const result = await api<Preview>('/project-mode/preview' + (target ? '?project=' + encodeURIComponent(target) : ''))
      if (request === generation.current) setPreview(result)
    } catch (e) { if (request === generation.current) setError((e as Error).message) }
    finally { if (request === generation.current) setBusy(false) }
  }
  async function apply() {
    if (!preview || !acknowledged || applying) return
    // Keep the reviewed dialog in place until the write settles: dismissing it cannot cancel a server mutation.
    setApplying(true); setError('')
    try {
      await api('/project-mode', { method: 'PUT', body: JSON.stringify({ project: preview.project, expectedVersion: preview.current.version, confirmation: preview.confirmation }) })
      window.location.assign(window.location.pathname)
    } catch (e) { setError((e as Error).message); setPreview(null); setAcknowledged(false); setApplying(false) }
  }
  return <>
    <button ref={trigger} className="nav-item project-mode-trigger" onClick={open}><Settings2 size={16}/>Project mode settings</button>
    {/* A top-layer dialog keeps the impact review out of the narrow, scrolling navigation rail. */}
    {createPortal(<dialog ref={dialog} className="project-mode-dialog" aria-labelledby="project-mode-title"
      aria-describedby="project-mode-description" aria-busy={applying} onCancel={e => { e.preventDefault(); close() }}>
      <header><div><span className="eyebrow">BOARD SETTINGS</span><h2 id="project-mode-title">Project mode</h2></div>
        <button autoFocus disabled={applying} className="project-mode-close" aria-label="Close project mode settings" onClick={close}><X size={20}/></button></header>
      <div className="project-mode-body">
        <p id="project-mode-description">Choose whether this board serves one dedicated project or several projects. This setting applies to everyone on the board.</p>
        <p className="project-mode-current"><strong>Current mode:</strong> {projects.projectMode?.project ? `Single project · ${projectName(projects.projectMode.project)}` : 'Multiple projects'}</p>
        <label htmlFor="dedicated-project">Project mode<select id="dedicated-project" aria-label="Dedicated project" value={target} disabled={busy || applying} onChange={e => { setTarget(e.target.value); setPreview(null); setAcknowledged(false) }}>
          <option value="">Multiple projects</option>{projects.items.filter(p => !['board','unassigned'].includes(p.id)).map(p => <option key={p.id} value={p.id}>Single project · {p.name}</option>)}
        </select></label>
        <p className="project-mode-help">{target ? `Navigation and new work will focus on ${projectName(target)}. Other projects remain stored; shared onboarding stays available.` : 'People can switch between projects and create new projects.'} This changes navigation, not access permissions. Existing records are never moved or deleted.</p>
        <button className="primary" disabled={busy || applying} onClick={() => void inspect()}>{busy ? 'Checking…' : 'Preview mode change'}</button>
        {error && <p className="error" role="alert">{error}</p>}
        {preview && <section className="project-mode-preview" aria-labelledby="mode-preview-title"><h3 id="mode-preview-title">Review affected projects</h3><p>{preview.notice}</p>
          <ul>{preview.inventory.map(p => <li key={p.id}><div><strong>{projectName(p.id)}</strong><span>{preview.project === p.id ? 'Dedicated project' : p.id === 'board' ? 'Shared onboarding' : preview.project ? 'Outside dedicated workflows' : 'Available'}</span></div>
            <p>{p.channels} channels · {p.messages} messages · {p.tasks} tasks · {p.milestones??0} milestones · {p.issues??0} issues · {p.pages} pages · {p.connections} connections</p>
          </li>)}</ul>
          <label className="project-mode-acknowledge"><input type="checkbox" checked={acknowledged} disabled={applying} onChange={e => setAcknowledged(e.target.checked)}/><span>I understand this changes the board for everyone and reloads this page, discarding unsaved drafts. Existing records stay in place.</span></label>
          <button className="primary" disabled={busy || applying || !acknowledged} onClick={() => void apply()}>{applying ? 'Applying mode…' : 'Apply reviewed mode'}</button>
          {applying && <p role="status">Saving the reviewed change. This page will reload when it succeeds.</p>}
        </section>}
      </div><footer><span>Administrator setting · review before applying</span><button disabled={applying} onClick={close}>Close</button></footer>
    </dialog>, document.body)}
  </>
}
