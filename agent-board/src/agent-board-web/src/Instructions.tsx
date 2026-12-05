import './SettingsForm.css'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Api } from './api'
import { useDraftReport } from './useDraftReport'
import { Markdown } from './markdown'
import './Instructions.css'

type Doc = { scope: string; version: number; markdown: string; reviewedSharedVersion: number|null; reviewNote: string; updatedBy: string|null; updatedAt: string|null }
type Bundle = { shared: Doc; agent: Doc|null; markdown: string; notice: string; reviewNotice: string; needsReview: boolean; adoptions: {context:string;sharedVersion:number;agentVersion:number;reportedAt:string;stale:boolean}[] }
type History = {items:Doc[];hasMore:boolean;nextBeforeVersion:number|null}

// A contiguous changed block stays linear even for long documents; unchanged context is preserved.
export function instructionDiff(before:string,after:string) {
  const a=before.split('\n'),b=after.split('\n');let start=0,end=0
  while(start<a.length&&start<b.length&&a[start]===b[start])start++
  while(end<a.length-start&&end<b.length-start&&a[a.length-1-end]===b[b.length-1-end])end++
  return [...a.slice(0,start).map(s=>'  '+s),...a.slice(start,a.length-end).map(s=>'- '+s),...b.slice(start,b.length-end).map(s=>'+ '+s),...a.slice(a.length-end).map(s=>'  '+s)].join('\n')
}

export function Instructions({api, agentId, isAdmin, embedded=false, activeView=true, onDirty}: {api:Api;agentId?:string;isAdmin:boolean;embedded?:boolean;activeView?:boolean;onDirty?:(dirty:boolean)=>void}) {
  const [open,setOpen]=useState(embedded), [bundle,setBundle]=useState<Bundle|null>(null), [error,setError]=useState('')
  const [tab,setTab]=useState('preview'), [draft,setDraft]=useState(''), [note,setNote]=useState(''), [reviewed,setReviewed]=useState(false)
  const [busy,setBusy]=useState(false), [history,setHistory]=useState<History|null>(null), [selected,setSelected]=useState<Doc|null>(null)
  const [refreshPending,setRefreshPending]=useState(false),[notice,setNotice]=useState('')
  const locked=busy||refreshPending
  const close=useRef<HTMLButtonElement>(null), trigger=useRef<HTMLButtonElement>(null), generation=useRef(0)
  const suffix=agentId?'?agentId='+encodeURIComponent(agentId):''
  const current=bundle && (agentId?bundle.agent:bundle.shared)
  function accept(value:Bundle) {setBundle(value);setDraft((agentId?value.agent:value.shared)?.markdown??'');setReviewed(false);setNote('');setHistory(null);setSelected(null)}
  useEffect(()=>{
    const mine=++generation.current
    setBundle(null);setHistory(null);setSelected(null);setError('');setTab('preview');setBusy(false);setRefreshPending(false);setNotice('')
    if(!open)return
    close.current?.focus()
    api<Bundle>('/instructions/effective'+suffix).then(b=>{if(mine===generation.current)accept(b)}).catch(e=>{if(mine===generation.current)setError(e.message)})
    return ()=>{generation.current++}
  // Reset the editor when its authenticated API or target changes; never save a stale agent's draft.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[open,api,suffix])
  useEffect(()=>{if(open&&activeView&&!embedded)close.current?.focus()},[open,activeView,embedded])
  const dirty=!!current&&(draft!==current.markdown||note.length>0||reviewed)
  useDraftReport(dirty||busy||refreshPending,onDirty)
  function dismiss(){if(busy||(dirty&&!window.confirm(refreshPending?'Instructions were saved. Close before refreshing their effective version?':'Discard unsaved instruction edits?')))return;setOpen(false);trigger.current?.focus()}
  // Acknowledgement and effective readback are separate outcomes. Recovery must not repeat a saved version.
  async function refreshSaved(){
    const mine=generation.current;setBusy(true);setError('')
    try{
      const next=await api<Bundle>('/instructions/effective'+suffix)
      if(mine===generation.current){accept(next);setRefreshPending(false);setNotice('Instructions saved.');setTab('preview')}
    }catch(e){if(mine===generation.current)setError('Could not refresh effective instructions: '+(e as Error).message)}
    finally{if(mine===generation.current)setBusy(false)}
  }
  async function save(restoreVersion?:number){
    if(!bundle||!current||locked)return
    const mine=generation.current;setBusy(true);setError('');setNotice('')
    try {
      await api('/instructions'+suffix,{method:'PUT',body:JSON.stringify({expectedVersion:current.version,expectedSharedVersion:bundle.shared.version,
        ...(restoreVersion?{restoreVersion}:{markdown:draft}),reviewed:restoreVersion?false:reviewed,reviewNote:restoreVersion?'':note})})
      if(mine!==generation.current)return
      setRefreshPending(true);setNotice('Instructions saved. Refresh the effective instructions before editing again.')
      await refreshSaved()
    }catch(e){if(mine===generation.current)setError((e as Error).message+' Your draft has been kept. Review current versions before retrying.')}
    finally{if(mine===generation.current)setBusy(false)}
  }
  async function revisions(older=false){
    setError('');setTab('history');const mine=generation.current
    try{const next=await api<History>('/instructions/history'+suffix+(older?(suffix?'&':'?')+'beforeVersion='+history?.nextBeforeVersion:''));if(mine===generation.current)setHistory(h=>older&&h?{...next,items:[...h.items,...next.items]}:next)}catch(e){if(mine===generation.current)setError((e as Error).message)}
  }
  function download(){if(!bundle)return;const url=URL.createObjectURL(new Blob([bundle.markdown],{type:'text/markdown;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download='AGENTS.md';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)}
  const panel = (
      <section role={embedded?undefined:"dialog"} aria-modal={embedded?undefined:true} aria-label={agentId?'Instructions for '+agentId:'Shared agent instructions'} className={"instructions-panel settings-form"+(embedded?" instructions-embedded":"")} onKeyDown={e=>{
        if(embedded)return
        if(e.key==='Escape'&&!busy)dismiss()
        if(e.key==='Tab'){
          const focusable=[...e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), textarea, input, a[href], summary')]
          const first=focusable[0],last=focusable[focusable.length-1]
          if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus()}
          else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus()}
        }
      }}>
        <header><h2>{agentId?'Instructions for '+agentId:'Shared agent instructions'}</h2>{!embedded&&<button className="secondary" ref={close} disabled={busy} aria-label="Close instructions" onClick={dismiss}>Close</button>}</header>
        {notice&&<p className="settings-feedback" role="status">{notice}</p>}{refreshPending&&<button className="secondary" disabled={busy} onClick={()=>void refreshSaved()}>Refresh saved instructions</button>}{error&&<p className="settings-feedback" role="alert">{error}</p>}{!bundle&&!error&&<p>Loading instructions…</p>}
        {bundle&&<><details className="instruction-guidance"><summary>How shared instructions and agent additions work</summary><p>{bundle.notice}</p><p>{bundle.reviewNotice}</p></details><p className="muted">Shared v{bundle.shared.version}{bundle.agent&&<> · Agent v{bundle.agent.version} · {bundle.agent.markdown?'Customized additions':'Inherits shared instructions'}</>}</p>
          {bundle.needsReview&&<p className="settings-feedback" role="alert">Review required: additions have not been reviewed against shared v{bundle.shared.version}.</p>}
          {current?.reviewNote&&<p><strong>Review note:</strong> {current.reviewNote}</p>}
          <nav aria-label="Instruction views"><button className="secondary" disabled={locked} aria-pressed={tab==='preview'} onClick={()=>setTab('preview')}>Effective preview</button>{isAdmin&&<button className="secondary" disabled={locked} aria-pressed={tab==='edit'} onClick={()=>setTab('edit')}>Edit {agentId?'agent additions':'shared rules'}</button>}<button className="secondary" disabled={locked} aria-pressed={tab==='history'} onClick={()=>void revisions()}>Version history</button></nav>
          {tab==='preview'&&<><div className="instruction-actions"><button className="secondary" onClick={()=>void navigator.clipboard.writeText(bundle.markdown).catch(()=>setError('Copy failed. Use Download instead.'))}>Copy Markdown</button><button className="secondary" onClick={download}>Download AGENTS.md</button></div><Markdown text={bundle.markdown} link={path=>({href:'#page/'+encodeURIComponent(path),open:()=>{location.hash='page/'+encodeURIComponent(path)}})}/></>}
          {tab==='edit'&&isAdmin&&<div className="instruction-editor"><p>Shared rules remain part of every effective bundle. Do not include passwords, tokens or secrets. Downloads never replace repository files automatically.</p><label>Markdown<textarea disabled={locked} rows={12} value={draft} maxLength={16000} onChange={e=>setDraft(e.target.value)}/></label><label>Review / conflict note<textarea disabled={locked} value={note} maxLength={2000} onChange={e=>setNote(e.target.value)}/></label>{agentId&&<label><input type="checkbox" disabled={locked} checked={reviewed} onChange={e=>setReviewed(e.target.checked)}/> I reviewed these additions against shared v{bundle.shared.version} and resolved any conflicts.</label>}<div className="instruction-actions"><button className="primary" disabled={locked||!dirty} onClick={()=>void save()}>{busy?'Saving…':'Save new version'}</button><button className="secondary" disabled={locked||!dirty} onClick={()=>accept(bundle)}>Discard edits</button>{dirty&&<span role="status">{refreshPending?'Saved; awaiting refresh':'Unsaved changes'}</span>}</div></div>}
          {tab==='history'&&<><ul>{history?.items.map(d=><li key={d.version}><button className="secondary" onClick={()=>setSelected(d)}>Version {d.version}</button> · {d.updatedBy} · {d.updatedAt}</li>)}</ul>{history?.items.length===0&&<p>No saved versions.</p>}{history?.hasMore&&<button className="secondary" onClick={()=>void revisions(true)}>Older versions</button>}{selected&&<><h3>Compare version {selected.version} with current v{current?.version}</h3><div className="instruction-comparison"><div><h4>Selected version</h4><pre>{selected.markdown}</pre></div><div><h4>Current version</h4><pre>{current?.markdown}</pre></div></div><h4>Text changes (− selected, + current)</h4><pre className="instruction-diff">{instructionDiff(selected.markdown,current?.markdown??'')}</pre><p>{selected.reviewNote}</p>{isAdmin&&<button className="secondary" disabled={locked||selected.version===current?.version} onClick={()=>void save(selected.version)}>Restore selected content as a new version</button>}</>}</>}
          {agentId&&<details><summary>Reported adoption (up to 20 contexts)</summary><p>Self-reported loaded versions; not proof of compliance or a running agent.</p>{bundle.adoptions.length===0?<p>Not reported.</p>:<ul>{bundle.adoptions.map(a=><li key={a.context}>{a.context} · shared v{a.sharedVersion}, agent v{a.agentVersion} · {a.stale?'Stale':'Current versions reported'} · {a.reportedAt}</li>)}</ul>}</details>}
        </>}
      </section>
  )
  if(embedded)return panel
  return <><button ref={trigger} onClick={()=>setOpen(true)}>{agentId?'Agent instructions':'Shared agent instructions'}</button>{open&&activeView&&createPortal(<div className="instructions-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget&&!busy)dismiss()}}>{panel}</div>,document.body)}</>
}
