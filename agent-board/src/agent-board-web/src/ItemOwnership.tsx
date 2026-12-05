import { useEffect, useLayoutEffect, useState } from 'react'
import { UserRound } from 'lucide-react'
import type { Api } from './api'
import { ActorName } from './HumanNames'
import './ItemOwnership.css'
import { Modal } from './Modal'
import { useDraftReport } from './useDraftReport'

type Actor = {id:string;name:string;kind:string}
type Ownership = {ownerId:string|null;version:number;canTransfer:boolean;notice:string;historyTruncated:boolean;events:{version:number;previousOwner:string|null;ownerId:string;actor:string;reason:string;occurredAt:string}[]}
type EditorState = {dirty:boolean;busy:boolean}
export function ItemOwnership({api,kind,id,popup=false,activeView=true,onDirty,onOpenChange}:{api:Api;kind:'task'|'wiki'|'project';id:string;popup?:boolean;activeView?:boolean;onDirty?:(dirty:boolean)=>void;onOpenChange?:(open:boolean)=>void}) {
  const [open,setOpen]=useState(false)
  const [state,setState]=useState<EditorState>({dirty:false,busy:false})
  useDraftReport(state.dirty||state.busy,onDirty)
  useDraftReport(open,onOpenChange)
  function mayClose(){return !state.busy&&(!state.dirty||window.confirm('Discard the proposed owner and reason?'))}
  function close(){if(mayClose())setOpen(false)}
  const editor=<OwnershipEditor key={kind+':'+id} api={api} kind={kind} id={id} onState={setState}/>
  if(popup)return <>
    <button title="Item ownership" aria-label="Item ownership" aria-haspopup="dialog" onClick={()=>setOpen(true)}><UserRound size={17}/></button>
    {open&&<Modal className="ownership-dialog" label="Item ownership" active={activeView} busy={state.busy} onClose={close}>
      <header><h2>Item ownership</h2><button disabled={state.busy} onClick={close}>Close</button></header>
      <p><code>{id}</code></p>{editor}
    </Modal>}
  </>
  return <details className="item-ownership" onToggle={e=>{
    // Native details toggles before notifying React. Undo a rejected close before
    // unmounting the editor, or its pending request and proposal become unreachable.
    if(!e.currentTarget.open&&!mayClose()){e.currentTarget.open=true;return}
    setOpen(e.currentTarget.open)
  }}><summary>{kind==='project'?'Project ownership':'Item ownership'}</summary>{open&&editor}</details>
}
function OwnershipEditor({api,kind,id,onState}:{api:Api;kind:string;id:string;onState:(state:EditorState)=>void}) {
  const [record,setRecord]=useState<Ownership|null>(null),[actors,setActors]=useState<Actor[]>([])
  const [owner,setOwner]=useState(''),[reason,setReason]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  useLayoutEffect(()=>{onState({dirty:!!owner||!!reason,busy})},[owner,reason,busy,onState])
  useLayoutEffect(()=>()=>onState({dirty:false,busy:false}),[onState])
  const path='/ownership/'+kind+'?id='+encodeURIComponent(id)
  useEffect(()=>{let active=true
    setRecord(null);setError('')
    Promise.all([api<Ownership>(path),api<Actor[]>('/ownership/actors')]).then(([r,a])=>{if(active){setRecord(r);setActors(a);setOwner('')}}).catch(e=>{if(active)setError(e.message)})
    return()=>{active=false}
  },[api,path])
  async function transfer() {
    setBusy(true);setError('')
    try { const next=await api<Ownership>(path,{method:'PUT',body:JSON.stringify({ownerId:owner,expectedVersion:record!.version,reason})});setRecord(next);setOwner('');setReason('') }
    catch(e){setError((e as Error).message);try{setRecord(await api<Ownership>(path));setOwner('')}catch{/* Preserve the original transfer failure. */}}
    finally{setBusy(false)}
  }
  return <div className="item-ownership-body">
    {error&&<p role="alert" className="error">{error}</p>}
    {!record&&!error&&<p>Loading ownership…</p>}
    {record&&<><p><strong>Owner: </strong>{record.ownerId?<ActorName id={record.ownerId}/>: 'Not assigned'}</p><p className="muted">{record.notice}</p>
      {record.canTransfer?<form onSubmit={e=>{e.preventDefault();void transfer()}}>
        <label>New owner<select required disabled={busy} value={owner} onChange={e=>setOwner(e.target.value)}><option value="">Choose a human or agent</option>{actors.filter(a=>a.id!==record.ownerId).map(a=><option key={a.id} value={a.id}>{a.name} · {a.kind} · {a.id}</option>)}</select></label>
        <label>Reason<input required maxLength={1000} disabled={busy} value={reason} onChange={e=>setReason(e.target.value)} placeholder="Why is ownership changing?"/></label>
        <button disabled={busy||!owner||!reason.trim()}>{busy?'Saving…':record.ownerId?'Transfer ownership':'Assign first owner'}</button>
      </form>:<p>Only the current owner or an administrator can transfer this item. An administrator assigns its first owner.</p>}
      {!!record.events.length&&<><h4>Ownership history</h4><ol>{record.events.map(event=><li key={event.version}><strong><ActorName id={event.ownerId}/></strong> — {event.reason}<small>By <ActorName id={event.actor}/> · {new Date(event.occurredAt).toLocaleString()}{event.previousOwner&&<> · Previously <ActorName id={event.previousOwner}/></>}</small></li>)}</ol>{record.historyTruncated&&<p>Showing the latest 50 transfers.</p>}</>}
    </>}
  </div>
}
