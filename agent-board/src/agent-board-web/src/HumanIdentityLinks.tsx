import './SettingsForm.css'
import { useCallback, useEffect, useRef, useState } from 'react'
import './HumanIdentityLinks.css'
import type { Api } from './api'
type Legacy={id:string;name:string;humanId:string|null;version:number;agentCount:number}
type InboxLink={inboxId:string;linked:boolean;version:number;name:string;nativeInboxUsed:boolean}
export function HumanIdentityLinks({api,isAdmin,isLocal,onLogout,scope,onDirty,onBusy}:{scope?:'personal'|'administration';onBusy?:(busy:boolean)=>void;onDirty?:(dirty:boolean)=>void;api:Api;isAdmin:boolean;isLocal:boolean;onLogout:()=>void}) {
 const [legacy,setLegacy]=useState<Legacy[]>([]),[accounts,setAccounts]=useState<{id:string;name:string;enabled:boolean}[]>([]),[link,setLink]=useState<InboxLink|null>(null)
 const [user,setUser]=useState(''),[human,setHuman]=useState(''),[reason,setReason]=useState(''),[secret,setSecret]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false)
 const [readError,setReadError]=useState(''),[loading,setLoading]=useState(false)
 const request=useRef(0)
 const manageSponsors=isAdmin&&scope!=='personal',ownInbox=!isLocal&&scope!=='administration'
 useEffect(()=>{onBusy?.(busy);return()=>onBusy?.(false)},[busy,onBusy])
 const dirty=!!(user||human||reason||secret||busy)
 useEffect(()=>{onDirty?.(dirty)},[dirty,onDirty]);useEffect(()=>()=>onDirty?.(false),[onDirty])
 const refresh=useCallback(async()=>{
  const current=++request.current
  setLoading(true);setReadError('')
  try{
   const [sponsors,own]=await Promise.all([
    manageSponsors?Promise.all([api<Legacy[]>('/auth/legacy-users'),api<typeof accounts>('/auth/accounts')]):null,
    ownInbox?api<InboxLink>('/auth/inbox-link'):null,
   ])
   if(current!==request.current)return
   if(sponsors){setLegacy(sponsors[0]);setAccounts(sponsors[1])}
   if(own)setLink(own)
  }catch(e){if(current===request.current)setReadError((e as Error).message)}
  finally{if(current===request.current)setLoading(false)}
 },[api,manageSponsors,ownInbox])
 useEffect(()=>{void refresh();return()=>{request.current++}},[refresh])
 async function run(fn:()=>Promise<void>){if(busy||loading||readError)return;setBusy(true);setError('');setNotice('');try{await fn()}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 const selected=legacy.find(x=>x.id===user)
 return <section className="human-identity-links settings-form"><h3>Identity links</h3>{error&&<p role="alert" className="settings-feedback">{error}</p>}{notice&&<p className="settings-feedback" role="status">{notice}</p>}
 {(manageSponsors||ownInbox)&&<button className="secondary" type="button" disabled={busy||loading} onClick={()=>void refresh()}>Reload identity links</button>}
 {loading&&<p role="status">Loading identity links…</p>}
 {readError&&<div className="settings-feedback" role="alert"><p>{readError}</p><p>Current identity links could not be verified. Reload before saving; displayed records may be out of date.</p></div>}
 {manageSponsors&&<form onSubmit={e=>{e.preventDefault();if(!selected)return;void run(async()=>{await api('/auth/legacy-users/'+encodeURIComponent(user),{method:'PUT',body:JSON.stringify({humanId:human||null,expectedVersion:selected.version,reason})});setUser('');setHuman('');setReason('');setNotice('Sponsorship mapping saved. Original agent ownership records are unchanged.');await refresh()})}}>
 <h4>Legacy agent sponsors</h4><p>Link a historical sponsor label to a verified account. This preserves agent owner IDs and grants no additional permissions or inbox access.</p>
 <label>Legacy sponsor<select required disabled={busy||loading} value={user} onChange={e=>{setUser(e.target.value);setHuman(legacy.find(x=>x.id===e.target.value)?.humanId??'')}}><option value="">Choose a legacy record</option>{legacy.map(x=><option key={x.id} value={x.id}>{x.name} · {x.id} · {x.agentCount} agents</option>)}</select></label>
 <label>Verified account<select disabled={busy||loading} value={human} onChange={e=>setHuman(e.target.value)}><option value="">No link / remove existing link</option>{accounts.filter(x=>x.enabled).map(x=><option key={x.id} value={x.id}>{x.name} · {x.id}</option>)}</select></label>
 <label>Reason<input required maxLength={1000} value={reason} disabled={busy||loading} onChange={e=>setReason(e.target.value)}/></label><button className="secondary" disabled={busy||loading||!!readError||!selected||!reason.trim()}>Save sponsorship mapping</button></form>}
 {ownInbox&&link&&<><h4>Your private inbox</h4><p>{link.linked?'Linked legacy inbox':'Account inbox'}: {link.name} · {link.inboxId}</p>
 {link.linked?<><p>Unlinking restores your original account inbox. Legacy messages stay with the legacy identity; its old token remains revoked. You will be signed out.</p><button className="secondary" disabled={busy||loading||!!readError} onClick={()=>void run(async()=>{await api('/auth/inbox-link',{method:'DELETE',body:JSON.stringify({expectedVersion:link.version})});onLogout()})}>Unlink legacy inbox and sign out</button></>
 :link.nativeInboxUsed?<p>Your account inbox already contains conversations. Linking is unavailable so those conversations cannot be displaced.</p>
 :<form onSubmit={e=>{e.preventDefault();void run(async()=>{try{await api('/auth/inbox-link',{method:'POST',body:JSON.stringify({token:secret,expectedVersion:link.version})});onLogout()}finally{setSecret('')}})}}>
 <p>Prove ownership with your existing personal PM token. Messages and participants stay unchanged. Linking revokes that token and all your account sessions; sign in again with email/password to access the inbox.</p>
 <label>Legacy personal PM token<input type="password" autoComplete="off" required maxLength={100} value={secret} disabled={busy||loading} onChange={e=>setSecret(e.target.value)}/></label><button className="secondary" disabled={busy||loading||!!readError||!secret}>Link this inbox and sign out</button></form>}
 </>}
 </section>
}
