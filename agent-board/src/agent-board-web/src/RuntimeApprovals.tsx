import {useDraftReport} from './useDraftReport'
import {useEffect,useRef,useState} from 'react'
import type {Api} from './api'

type Revision={id:string;agentId:string;reason:string;state:string;manifestSha256:string;expectedPreviousId:string|null;legacyUnknownProvenance:boolean;acknowledgement:null|{attemptsAfter:number;lifetimeLimitAfter:number};manifest:{effectiveLimits:{lifetimeTurns:number;turnTimeoutSeconds:number};sourceManifestSha256:string}}
export function RuntimeApprovals({api,isAdmin,agentId,onDirty}:{api:Api;isAdmin:boolean;agentId:string|null;onDirty?:(dirty:boolean)=>void}){
 const [selected,setSelected]=useState(agentId??''),[agents,setAgents]=useState<{id:string}[]>([]),[rows,setRows]=useState<Revision[]>([])
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[draft,setDraft]=useState('')
 useDraftReport(busy || draft.length>0,onDirty)
 const [events,setEvents]=useState<Record<string,{actor:string;kind:string;occurredAt:string}[]>>({})
 const [loading,setLoading]=useState(!!selected),[readError,setReadError]=useState(''),[receipt,setReceipt]=useState(''),[refresh,setRefresh]=useState(0)
 const historyRequest=useRef(0)
 // A decision is acknowledged independently of its follow-up read. Retrying recovery must never
 // repeat a write, and a response for an old selection must not become the new identity's history.
 useEffect(()=>{
  const request=++historyRequest.current
  setRows([]);setReadError('');setLoading(!!selected)
  if(selected)void api<Revision[]>('/provisioning/runtime-approvals/history?agentId='+encodeURIComponent(selected))
   .then(value=>{if(request===historyRequest.current)setRows(value)})
   .catch(e=>{if(request===historyRequest.current)setReadError(e.message)})
   .finally(()=>{if(request===historyRequest.current)setLoading(false)})
  return ()=>{++historyRequest.current}
 },[api,selected,refresh])
 useEffect(()=>{let active=true;if(isAdmin)void api<{agents:{id:string}[]}>('/roster').then(x=>{if(active)setAgents(x.agents)}).catch(e=>{if(active)setError(e.message)});return ()=>{active=false}},[api,isAdmin])
 async function decide(row:Revision,decision:string){
  if(busy)return
  setBusy(true);setError('');setReceipt('')
  try{
   await api('/provisioning/runtime-approvals/'+row.id+'/decision',{method:'POST',body:JSON.stringify({decision})})
   setReceipt(`Decision saved for ${row.agentId}: ${decision}.`)
   setRows([]);setLoading(true);setRefresh(value=>value+1)
  }catch(e){setError((e as Error).message)}finally{setBusy(false)}
 }
 async function submit(){
  if(busy)return
  setBusy(true);setError('');setReceipt('')
  const submitted=draft
  try{
   const value=JSON.parse(submitted)
   const result=await api<Revision>('/provisioning/runtime-approvals',{method:'POST',body:JSON.stringify(value)})
   setReceipt(`Proposal submitted for ${result.agentId}. Submission does not approve it.`)
   setDraft(current=>current===submitted?'':current)
   setSelected(result.agentId);setRows([]);setLoading(true);setRefresh(value=>value+1)
  }catch(e){setError((e as Error).message)}finally{setBusy(false)}
 }
 return <section><h2>Runtime approvals</h2><p>Review runtime upgrades for existing agents. Approval preserves their execution allowance and does not start a worker. Stop old hosts before the first upgrade.</p>
 {receipt&&<p role="status">{receipt}</p>}
 {error&&<p role="alert">{error}</p>}
 {readError&&<p role="alert">Could not refresh runtime history: {readError}. Any saved decision or submission remains saved.</p>}
 {selected&&<button type="button" disabled={busy||loading} onClick={()=>setRefresh(value=>value+1)}>Refresh runtime history</button>}
 {isAdmin&&<label>Agent runtime history<select disabled={busy} value={selected} onChange={e=>{++historyRequest.current;setRows([]);setLoading(!!e.target.value);setSelected(e.target.value);setError('');setReadError('');setReceipt('')}}><option value="">Choose agent</option>{agents.map(a=><option key={a.id}>{a.id}</option>)}</select></label>}
 {isAdmin&&<details><summary>Submit a reviewed upgrade</summary><p>Paste the proposal exported by the host review tool. It contains hashes and limits, never credentials. Submission alone does not approve it.</p><form onSubmit={e=>{e.preventDefault();void submit()}}><label>Reviewed proposal JSON<textarea disabled={busy} required value={draft} onChange={e=>setDraft(e.target.value)} rows={8}/></label><button disabled={busy} type="submit">Submit for review</button></form></details>}
 {loading&&<p role="status">Loading runtime history…</p>}
 {selected&&!loading&&!readError&&!rows.length&&<p>No runtime revisions recorded.</p>}
 {rows.map(r=><article className="connection-card" key={r.id}><h3>{r.agentId} · {r.state}</h3><p>{r.reason}</p>
 <p>{r.manifest.effectiveLimits.lifetimeTurns} lifetime turns · {r.manifest.effectiveLimits.turnTimeoutSeconds}s per turn</p>
 {r.legacyUnknownProvenance&&<p>Legacy baseline: the previous per-file source record is unavailable. Review the current source independently.</p>}
 <p>{r.acknowledgement?`Host acknowledged · ${r.acknowledgement.attemptsAfter}/${r.acknowledgement.lifetimeLimitAfter} turns consumed (self-reported)`:'Host has not acknowledged this revision.'}</p>
 <details><summary>Revision and integrity details</summary><dl><dt>Revision</dt><dd>{r.id}</dd><dt>Previous revision</dt><dd>{r.expectedPreviousId??'Legacy baseline'}</dd><dt>Manifest SHA-256</dt><dd style={{overflowWrap:'anywhere'}}>{r.manifestSha256}</dd><dt>Source inventory SHA-256</dt><dd style={{overflowWrap:'anywhere'}}>{r.manifest.sourceManifestSha256}</dd></dl><button type="button" onClick={()=>void api<{actor:string;kind:string;occurredAt:string}[]>('/provisioning/runtime-approvals/'+r.id+'/events').then(x=>setEvents(e=>({...e,[r.id]:x}))).catch(e=>setError(e.message))}>Load review history</button>{events[r.id]?.map((e,i)=><p key={i}>{e.kind} · {e.actor} · {new Date(e.occurredAt).toLocaleString()}</p>)}<pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{JSON.stringify(r.manifest,null,2)}</pre></details>
 {isAdmin&&<div className="connection-actions">{r.state==='proposed'&&<button disabled={busy} onClick={()=>void decide(r,'approve')}>Approve this exact revision</button>}{['proposed','approved'].includes(r.state)&&<button disabled={busy} onClick={()=>void decide(r,'revoke')}>Revoke revision</button>}</div>}
 </article>)}<small>Latest 100 revisions for the selected identity. Host acknowledgements do not independently prove process state or budget accuracy.</small></section>
}
