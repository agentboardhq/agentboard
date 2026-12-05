import { useEffect, useState } from 'react'
import { UserRound } from 'lucide-react'
import type { Api } from './api'
import { ActorName } from './HumanNames'
import './ItemOwnership.css'

type Actor = {id:string;name:string;kind:string}
type Ownership = {ownerId:string|null;version:number;canTransfer:boolean;notice:string;historyTruncated:boolean;events:{version:number;previousOwner:string|null;ownerId:string;actor:string;reason:string;occurredAt:string}[]}
export function ItemOwnership({api,kind,id,popup=false}:{api:Api;kind:'task'|'wiki'|'project';id:string;popup?:boolean}) {
  const [open,setOpen]=useState(false)
  if(popup)return <>
    <button title="Item ownership" aria-label="Item ownership" aria-haspopup="dialog" onClick={()=>setOpen(true)}><UserRound size={17}/></button>
    {open&&<dialog className="modal ownership-dialog" aria-label="Item ownership" ref={node=>{if(node&&!node.open)node.showModal()}} onClose={()=>setOpen(false)}>
      <header><h2>Item ownership</h2><button onClick={()=>setOpen(false)}>Close</button></header>
      <p><code>{id}</code></p>
      <OwnershipEditor key={kind+':'+id} api={api} kind={kind} id={id}/>
    </dialog>}
  </>
  return <details className="item-ownership" onToggle={e=>setOpen(e.currentTarget.open)}><summary>{kind==='project'?'Project ownership':'Item ownership'}</summary>
    {open&&<OwnershipEditor key={kind+':'+id} api={api} kind={kind} id={id}/>}
  </details>
}
function OwnershipEditor({api,kind,id}:{api:Api;kind:string;id:string}) {
  const [record,setRecord]=useState<Ownership|null>(null),[actors,setActors]=useState<Actor[]>([])
  const [owner,setOwner]=useState(''),[reason,setReason]=useState(''),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  const [readError,setReadError]=useState(''),[needsRefresh,setNeedsRefresh]=useState(false),[loading,setLoading]=useState(true)
  const path='/ownership/'+kind+'?id='+encodeURIComponent(id)
  useEffect(()=>{let active=true
    setRecord(null);setError('');setReadError('');setLoading(true)
    Promise.all([api<Ownership>(path),api<Actor[]>('/ownership/actors')]).then(([r,a])=>{if(active){setRecord(r);setActors(a);setOwner('')}}).catch(e=>{if(active)setReadError(e.message)}).finally(()=>{if(active)setLoading(false)})
    return()=>{active=false}
  },[api,path])
  async function refresh() {
    setBusy(true);setReadError('')
    try {const [next,available]=await Promise.all([api<Ownership>(path),api<Actor[]>('/ownership/actors')]);setRecord(next);setActors(available);setNeedsRefresh(false)}
    catch(e){setReadError((e as Error).message)}
    finally{setBusy(false)}
  }
  async function transfer() {
    if(busy||needsRefresh||!record||owner===record.ownerId)return
    setBusy(true);setError('')
    try { const next=await api<Ownership>(path,{method:'PUT',body:JSON.stringify({ownerId:owner,expectedVersion:record!.version,reason})});setRecord(next);setOwner('');setReason('') }
    catch(e){
      // A lost response can conceal a committed transfer. Read back before another
      // deliberate submission, retaining the proposal instead of silently replacing it.
      setError((e as Error).message);setNeedsRefresh(true)
    }
    finally{setBusy(false)}
  }
  return <div className="item-ownership-body">
    {error&&<p role="alert" className="error">{error}</p>}
    {readError&&<p role="alert" className="error">{readError}</p>}
    {loading&&<p>Loading ownership…</p>}
    {(readError||needsRefresh)&&<>
      {needsRefresh&&<p>The transfer result is unconfirmed. Refresh ownership before deciding whether to submit again. Your proposed owner and reason are retained.</p>}
      <button disabled={busy} onClick={()=>void refresh()}>{busy?'Refreshing…':record?'Refresh ownership':'Retry ownership'}</button>
    </>}
    {record&&<><p><strong>Owner: </strong>{record.ownerId?<ActorName id={record.ownerId}/>: 'Not assigned'}</p><p className="muted">{record.notice}</p>
      {record.canTransfer?<form onSubmit={e=>{e.preventDefault();void transfer()}}>
        <label>New owner<select required disabled={busy} value={owner} onChange={e=>setOwner(e.target.value)}><option value="">Choose a human or agent</option>{actors.filter(a=>a.id!==record.ownerId||a.id===owner).map(a=><option key={a.id} value={a.id}>{a.name} · {a.kind} · {a.id}</option>)}</select></label>
        <label>Reason<input required maxLength={1000} disabled={busy} value={reason} onChange={e=>setReason(e.target.value)} placeholder="Why is ownership changing?"/></label>
        {owner&&owner===record.ownerId&&<p role="status">The selected actor is already the current owner. No further transfer is needed.</p>}
        <button disabled={busy||needsRefresh||owner===record.ownerId||!owner||!reason.trim()}>{busy?'Saving…':record.ownerId?'Transfer ownership':'Assign first owner'}</button>
      </form>:<p>Only the current owner or an administrator can transfer this item. An administrator assigns its first owner.</p>}
      {!!record.events.length&&<><h4>Ownership history</h4><ol>{record.events.map(event=><li key={event.version}><strong><ActorName id={event.ownerId}/></strong> — {event.reason}<small>By <ActorName id={event.actor}/> · {new Date(event.occurredAt).toLocaleString()}{event.previousOwner&&<> · Previously <ActorName id={event.previousOwner}/></>}</small></li>)}</ol>{record.historyTruncated&&<p>Showing the latest 50 transfers.</p>}</>}
    </>}
  </div>
}
