import {useDraftReport} from './useDraftReport'
import {useEffect,useState} from 'react'
import type {Api} from './api'

type Revision={id:string;agentId:string;reason:string;state:string;manifestSha256:string;expectedPreviousId:string|null;legacyUnknownProvenance:boolean;acknowledgement:null|{attemptsAfter:number;lifetimeLimitAfter:number};manifest:{effectiveLimits:{lifetimeTurns:number;turnTimeoutSeconds:number};sourceManifestSha256:string}}
export function RuntimeApprovals({api,isAdmin,agentId,onDirty}:{api:Api;isAdmin:boolean;agentId:string|null;onDirty?:(dirty:boolean)=>void}){
 const [selected,setSelected]=useState(agentId??''),[agents,setAgents]=useState<{id:string}[]>([]),[rows,setRows]=useState<Revision[]>([])
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[draft,setDraft]=useState('')
 useDraftReport(busy || draft.length>0,onDirty)
 const [events,setEvents]=useState<Record<string,{actor:string;kind:string;occurredAt:string}[]>>({})
 async function load(id=selected){setRows(id?await api<Revision[]>('/provisioning/runtime-approvals/history?agentId='+encodeURIComponent(id)):[])}
 useEffect(()=>{setRows([]);if(selected)void load().catch(e=>setError(e.message))},[api,selected])
 useEffect(()=>{if(isAdmin)void api<{agents:{id:string}[]}>('/roster').then(x=>setAgents(x.agents)).catch(e=>setError(e.message))},[api,isAdmin])
 async function decide(row:Revision,decision:string){setBusy(true);setError('');try{await api('/provisioning/runtime-approvals/'+row.id+'/decision',{method:'POST',body:JSON.stringify({decision})});await load()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 return <section><h2>Runtime approvals</h2><p>Review runtime upgrades for existing agents. Approval preserves their execution allowance and does not start a worker. Stop old hosts before the first upgrade.</p>
 {error&&<p role="alert">{error}</p>}
 {isAdmin&&<label>Agent runtime history<select value={selected} onChange={e=>{setSelected(e.target.value);setError('')}}><option value="">Choose agent</option>{agents.map(a=><option key={a.id}>{a.id}</option>)}</select></label>}
 {isAdmin&&<details><summary>Submit a reviewed upgrade</summary><p>Paste the proposal exported by the host review tool. It contains hashes and limits, never credentials. Submission alone does not approve it.</p><form onSubmit={e=>{e.preventDefault();setBusy(true);setError('');void(async()=>{try{const value=JSON.parse(draft);const result=await api<Revision>('/provisioning/runtime-approvals',{method:'POST',body:JSON.stringify(value)});setSelected(result.agentId);setDraft('');await load(result.agentId)}catch(e){setError((e as Error).message)}finally{setBusy(false)}})()}}><label>Reviewed proposal JSON<textarea required value={draft} onChange={e=>setDraft(e.target.value)} rows={8}/></label><button disabled={busy} type="submit">Submit for review</button></form></details>}
 {selected&&!rows.length&&<p>No runtime revisions recorded.</p>}
 {rows.map(r=><article className="connection-card" key={r.id}><h3>{r.agentId} · {r.state}</h3><p>{r.reason}</p>
 <p>{r.manifest.effectiveLimits.lifetimeTurns} lifetime turns · {r.manifest.effectiveLimits.turnTimeoutSeconds}s per turn</p>
 {r.legacyUnknownProvenance&&<p>Legacy baseline: the previous per-file source record is unavailable. Review the current source independently.</p>}
 <p>{r.acknowledgement?`Host acknowledged · ${r.acknowledgement.attemptsAfter}/${r.acknowledgement.lifetimeLimitAfter} turns consumed (self-reported)`:'Host has not acknowledged this revision.'}</p>
 <details><summary>Revision and integrity details</summary><dl><dt>Revision</dt><dd>{r.id}</dd><dt>Previous revision</dt><dd>{r.expectedPreviousId??'Legacy baseline'}</dd><dt>Manifest SHA-256</dt><dd style={{overflowWrap:'anywhere'}}>{r.manifestSha256}</dd><dt>Source inventory SHA-256</dt><dd style={{overflowWrap:'anywhere'}}>{r.manifest.sourceManifestSha256}</dd></dl><button type="button" onClick={()=>void api<{actor:string;kind:string;occurredAt:string}[]>('/provisioning/runtime-approvals/'+r.id+'/events').then(x=>setEvents(e=>({...e,[r.id]:x}))).catch(e=>setError(e.message))}>Load review history</button>{events[r.id]?.map((e,i)=><p key={i}>{e.kind} · {e.actor} · {new Date(e.occurredAt).toLocaleString()}</p>)}<pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{JSON.stringify(r.manifest,null,2)}</pre></details>
 {isAdmin&&<div className="connection-actions">{r.state==='proposed'&&<button disabled={busy} onClick={()=>void decide(r,'approve')}>Approve this exact revision</button>}{['proposed','approved'].includes(r.state)&&<button disabled={busy} onClick={()=>void decide(r,'revoke')}>Revoke revision</button>}</div>}
 </article>)}<small>Latest 100 revisions for the selected identity. Host acknowledgements do not independently prove process state or budget accuracy.</small></section>
}
