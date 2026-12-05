import {useDraftReport} from './useDraftReport'
import {useEffect,useRef,useState} from 'react'

import type {Api} from './api'



type Grant={id:string;agentId:string;additionalTurns:number;additionalTeamTurns:number;expectedVersion:number;expiresAt:string;reason:string;runtimeRevisionId:string}

type Ledger={ledgerVersion:number;originalTeamTurns:number;originalCommittedTurns:number;originalMembers:{agentId:string;originalTurns:number}[];baseline:{members:{agentId:string;consumedFloor:number;unknownHistory:boolean}[]};grants:{grant:Grant;state:string;allocatedSlack:number;everApproved:boolean;chargedTurns:number;remainingTurns:number}[];events:{subjectId:string;actor:string;kind:string;createdAt:string}[]}

const root='/provisioning/execution-allowances'

export function ExecutionAllowances({api,isAdmin,onDirty}:{api:Api;isAdmin:boolean;onDirty?:(dirty:boolean)=>void}){

 const [plan,setPlan]=useState(''),[ledger,setLedger]=useState<Ledger|null>(null),[draft,setDraft]=useState(''),[kind,setKind]=useState('grants')

 const [loadedPlan,setLoadedPlan]=useState(''),[readError,setReadError]=useState(''),[receipt,setReceipt]=useState(''),[loading,setLoading]=useState(false)
 const request=useRef(0)
 useEffect(()=>()=>{++request.current},[api])
 const [error,setError]=useState(''),[busy,setBusy]=useState(false)

 useDraftReport(busy || draft.length>0 || plan!==loadedPlan || kind!=='grants',onDirty)
 // Reads and writes have different recovery contracts: a failed read must not turn an acknowledged
 // grant into a failed write or invite replaying it. Clearing the old ledger also removes stale actions.
 async function load(id=plan){
  const current=++request.current;setLedger(null);setReadError('');setLoading(true)
  try{const value=await api<Ledger>(root+'/plans/'+encodeURIComponent(id));if(current===request.current){setLedger(value);setLoadedPlan(id)}}
  catch(e){if(current===request.current)setReadError((e as Error).message)}
  finally{if(current===request.current)setLoading(false)}
 }
 async function action(run:()=>Promise<void>){if(busy)return;setBusy(true);setError('');try{await run()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 async function submit(){
  const submitted=draft,recordKind=kind
  await action(async()=>{
   setReceipt('')
   const value=JSON.parse(submitted)
   await api(root+'/'+recordKind,{method:'POST',body:JSON.stringify(value)})
   setReceipt(recordKind==='grants'?'Allowance proposal submitted. Approval is separate.':'Reviewed baseline recorded.')
   setPlan(value.planId);setDraft(current=>current===submitted?'':current);setKind('grants')
   await load(value.planId)
  })
 }
 async function decide(id:string,decision:string){
  await action(async()=>{
   setReceipt('')
   await api(root+'/grants/'+id+'/decision',{method:'POST',body:JSON.stringify({decision})})
   setReceipt(`Decision saved for allowance ${id}: ${decision}.`)
   await load()
  })
 }

 return <section><h2>Execution allowances</h2><p>Additional turns are reviewed separately from runtime upgrades. Historical usage stays charged. Approval does not start a worker.</p>

 {receipt&&<p role="status">{receipt}</p>}
 {error&&<p role="alert">{error}</p>}
 {readError&&<p role="alert">Could not load allowance ledger: {readError}. Any acknowledged submission or decision remains saved. Use Load allowance ledger to retry the read.</p>}
 {loading&&<p role="status">Loading allowance ledger…</p>}

 <form onSubmit={e=>{e.preventDefault();setLedger(null);void action(()=>load())}}><label>Original enrollment plan ID<input disabled={busy} required value={plan} onChange={e=>{++request.current;setPlan(e.target.value);setLedger(null);setReadError('');setReceipt('')}}/></label><button disabled={busy||!plan}>Load allowance ledger</button></form>

 {isAdmin&&<details><summary>Submit reviewed allowance evidence</summary><p>Record the complete original roster and its reviewed consumption before proposing additional turns. Unknown history cannot receive a grant. No credentials belong here.</p>

 <form onSubmit={e=>{e.preventDefault();void submit()}}>

 <label>Record type<select disabled={busy} value={kind} onChange={e=>setKind(e.target.value)}><option value="grants">Additional-turn proposal</option><option value="baselines">Immutable accounting baseline</option></select></label>

 <label>Reviewed allowance JSON<textarea disabled={busy} required rows={8} value={draft} onChange={e=>setDraft(e.target.value)}/></label>

 <button disabled={busy}>{kind==='grants'?'Submit allowance for review':'Record reviewed baseline'}</button></form></details>}

 {ledger&&<><p>Plan: {loadedPlan}</p><h3>Ledger version {ledger.ledgerVersion}</h3>

 <p>Original team ceiling: {ledger.originalTeamTurns} · Original member commitments: {ledger.originalCommittedTurns}</p>

 <p>Previously approved member additions: {ledger.grants.filter(g=>g.everApproved).reduce((n,g)=>n+g.grant.additionalTurns,0)} · Previously approved team additions: {ledger.grants.filter(g=>g.everApproved).reduce((n,g)=>n+g.grant.additionalTeamTurns,0)} · Extra turns charged: {ledger.grants.reduce((n,g)=>n+g.chargedTurns,0)}</p>

 <p>Original commitments reserve each member’s full original allocation, including any higher known consumption. Only unassigned team capacity can supplement an explicit team addition.</p>

 {ledger.baseline.members.map(m=><p key={m.agentId}>{m.agentId}: original allocation {ledger.originalMembers.find(x=>x.agentId===m.agentId)?.originalTurns??'unknown'} · {m.consumedFloor} historical turns charged{m.unknownHistory?' · Unknown history — execution blocked':' · Reviewed host evidence'}</p>)}

 {ledger.grants.map(({grant:g,state,allocatedSlack,chargedTurns,remainingTurns})=><article className="connection-card" key={g.id}>

 <h3>{g.agentId} · {state}</h3><p>{g.reason}</p><p>Member addition: {g.additionalTurns} · Team addition: {g.additionalTeamTurns} · Existing team capacity allocated: {allocatedSlack}</p>

 <p>{chargedTurns} turns charged · {remainingTurns} unspent turns in this grant</p><p>Expires {new Date(g.expiresAt).toLocaleString()}. Runtime and enrollment checks still apply before dispatch.</p>

 {state==='proposed'&&<p>Approval would allocate {g.additionalTurns} member turns, using {g.additionalTeamTurns} new team turns and {g.additionalTurns-g.additionalTeamTurns} unassigned original team turns. Requires ledger version {g.expectedVersion}.</p>}

 <details><summary>Exact proposal</summary><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{JSON.stringify(g,null,2)}</pre></details>

 {isAdmin&&<div className="connection-actions">{state==='proposed'&&<button disabled={busy} onClick={()=>void decide(g.id,'approve')}>Approve this exact allowance</button>}

 {state!=='revoked'&&<button disabled={busy} onClick={()=>void decide(g.id,'revoke')}>Revoke unspent allowance</button>}</div>}

 </article>)}

 <details><summary>Accounting history (latest 200 events)</summary>{ledger.events.map((e,i)=><p key={i}>{e.kind} · {e.actor} · {new Date(e.createdAt).toLocaleString()}</p>)}</details>

 <p>Revocation and expiry never erase charged turns or automatically recycle allocated team capacity. An uncertain dispatch stays charged.</p></>}

 </section>

}
