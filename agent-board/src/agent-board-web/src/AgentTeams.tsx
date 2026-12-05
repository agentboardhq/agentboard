import { useDraftReport } from './useDraftReport'
import {useEffect,useRef,useState} from 'react'
import type {Api} from './api'
type Team={id:string;name:string;archivedAt:string|null}
export function AgentTeams({api,agentId,isAdmin,onMembership,onDirty}:{api:Api;agentId:string;isAdmin:boolean;onMembership:(ids:string[])=>void;onDirty?:(dirty:boolean)=>void}) {
 const [teams,setTeams]=useState<Team[]>([]),[memberships,setMemberships]=useState<Team[]|null>(null)
 const [selected,setSelected]=useState(''),[removing,setRemoving]=useState<string|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('')
 useDraftReport(busy || selected !== '' || removing !== null, onDirty)
 const generation=useRef(0),changed=useRef(onMembership);changed.current=onMembership
 async function read(n:number){
  const [all,mine]=await Promise.all([api<Team[]>('/teams?includeArchived=true'),api<Team[]>('/teams?includeArchived=true&agent='+encodeURIComponent(agentId))])
  if(n!==generation.current)return
  setTeams(all);setMemberships(mine);changed.current(mine.map(t=>t.id));setSelected('');setRemoving(null)
 }
 useEffect(()=>{const n=++generation.current;setMemberships(null);setTeams([]);setError('');setBusy(true)
  void read(n).catch(e=>{if(n===generation.current)setError(e.message)}).finally(()=>{if(n===generation.current)setBusy(false)})
  return()=>{generation.current++}
 },[api,agentId])
 async function refresh(){const n=generation.current;setBusy(true);setError('');try{await read(n)}catch(e){if(n===generation.current)setError((e as Error).message)}finally{if(n===generation.current)setBusy(false)}}
 async function save(team:string,remove:boolean){
  const n=generation.current;setBusy(true);setError('')
  try{
   const base='/teams/'+encodeURIComponent(team)+'/members'
   await api(remove?base+'/'+encodeURIComponent(agentId):base,remove?{method:'DELETE'}:{method:'POST',body:JSON.stringify({agentId,role:'member'})})
   if(n!==generation.current)return
   setMemberships(null)
   await read(n)
  }catch(e){if(n===generation.current){setMemberships(null);setError('Could not confirm current membership. Refresh teams before making another change. '+(e as Error).message)}}
  finally{if(n===generation.current)setBusy(false)}
 }
 return <><p>Membership routes team work; it does not start a worker or create a privacy boundary.</p>
 <button type="button" disabled={busy} onClick={()=>void refresh()}>Refresh teams</button>
 {error&&<p role="alert">{error}</p>}
 {memberships===null?(!error&&<p role="status">Loading teams…</p>):<>
 {memberships.length?<ul>{memberships.map(t=><li key={t.id}><strong>{t.name}</strong> <code>&amp;{t.id}</code>{t.archivedAt&&' · Archived'}
 {isAdmin&&(removing===t.id?<span> Remove from this team? <button disabled={busy} onClick={()=>void save(t.id,true)}>Confirm removal</button><button disabled={busy} onClick={()=>setRemoving(null)}>Cancel</button></span>:<button disabled={busy} onClick={()=>setRemoving(t.id)}>Remove from {t.name}</button>)}</li>)}</ul>:<p>No team memberships.</p>}
 {isAdmin?<form onSubmit={e=>{e.preventDefault();if(selected&&!busy)void save(selected,false)}}><label>Team to add <select value={selected} disabled={busy} onChange={e=>setSelected(e.target.value)}><option value="">Choose a team</option>{teams.filter(t=>!t.archivedAt&&!memberships.some(m=>m.id===t.id)).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label><button type="submit" disabled={busy||!selected}>Add to team</button></form>:<p>A board administrator can manage membership here.</p>}
 </>}
 </>
}
