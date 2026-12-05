import './SettingsForm.css'
import {useEffect,useRef,useState} from 'react'
import type {Api} from './api'
import './ProjectResponsibilities.css'

type Assignment={agentId:string;role:string;assignedBy:string;assignedAt:string}
type Definition={role:string;responsibility:string}
type Props={api:Api;project:string;caller:{isAdmin:boolean;agentId?:string|null}|null}
type Snapshot={items:Assignment[];roles:Definition[];agents:{id:string}[]}

export function ProjectResponsibilities(props:Props){
 return <Responsibilities key={props.project} {...props}/>
}
function Responsibilities({api,project,caller}:Props){
 const [data,setData]=useState<Snapshot|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('')
 const [agent,setAgent]=useState(''),[role,setRole]=useState(''),[removing,setRemoving]=useState<Assignment|null>(null)
 const [notice,setNotice]=useState('')
 const generation=useRef(0),locked=useRef(false)
 const base='/projects/'+encodeURIComponent(project)+'/roles'
 const mayEdit=(id:string)=>caller?.isAdmin===true||caller?.agentId===id
 async function read(n:number){
  const [assignments,vocabulary,roster]=await Promise.all([
   api<{items:Assignment[]}>(base),api<{roles:Definition[]}>('/roles'),api<{agents:{id:string}[]}>('/roster')])
  if(n===generation.current){setData({items:assignments.items,roles:vocabulary.roles,agents:roster.agents});setRemoving(null)}
 }
 useEffect(()=>{const n=++generation.current;setData(null);setError('');setNotice('');setBusy(true);locked.current=true
  void read(n).catch(e=>{if(n===generation.current)setError(e.message)}).finally(()=>{if(n===generation.current){setBusy(false);locked.current=false}})
  return()=>{generation.current++}
 },[api,project])
 async function refresh(){if(locked.current)return;const n=generation.current;locked.current=true;setBusy(true);setError('');setData(null)
  try{await read(n)}catch(e){if(n===generation.current)setError((e as Error).message)}finally{if(n===generation.current){locked.current=false;setBusy(false)}}
 }
 async function save(subject:string,value:string,remove:boolean){
  if(locked.current||!data||!mayEdit(subject))return
  const n=generation.current;locked.current=true;setBusy(true);setError('');setNotice('');let acknowledged=false
  try{
   await api(remove?base+'/'+encodeURIComponent(subject)+'/'+encodeURIComponent(value):base,
    remove?{method:'DELETE'}:{method:'POST',body:JSON.stringify({agentId:subject,role:value})})
   if(n!==generation.current)return
   acknowledged=true;setNotice(remove?'Responsibility removed.':'Responsibility assigned.');setData(null);setAgent('');setRole('');await read(n)
  }catch(e){
   // Preserve a confirmed write separately from its failed read-back. An unconfirmed write still needs a fresh read, never automatic replay.
   if(n===generation.current){setData(null);setError((acknowledged?'The change was saved, but current responsibilities could not be loaded. Refresh responsibilities. ':'Could not confirm current responsibilities. Refresh before changing them again. ')+(e as Error).message)}
  }finally{if(n===generation.current){locked.current=false;setBusy(false)}}
 }
 const available=data?.agents.filter(a=>mayEdit(a.id))??[]
 const duplicate=data?.items.some(a=>a.agentId===agent&&a.role===role)
 return <section className="project-responsibilities settings-form" aria-label="Project agent responsibilities">
  <header><h3>Agent responsibilities</h3><button className="secondary" type="button" disabled={busy} onClick={()=>void refresh()}>Refresh responsibilities</button></header>
  <p>Roles describe responsibility in this project. They grant no access or permissions, do not change team membership, and do not start work.</p>
  {notice&&<p className="settings-feedback" role="status">{notice}</p>}
  {error&&<p className="settings-feedback" role="alert">{error}</p>}
  {!data?(!error&&<p role="status">Loading responsibilities…</p>):<>
   {data.items.length?<ul>{data.items.map(a=><li key={a.agentId+'/'+a.role}>
    <div><strong>{a.agentId}</strong> · {a.role}<p>{data.roles.find(r=>r.role===a.role)?.responsibility}</p></div>
    {mayEdit(a.agentId)&&(removing?.agentId===a.agentId&&removing.role===a.role?<div>Remove this responsibility? <button className="secondary danger" type="button" disabled={busy} onClick={()=>void save(a.agentId,a.role,true)}>Confirm removal</button><button className="secondary" type="button" disabled={busy} onClick={()=>setRemoving(null)}>Cancel</button></div>:<button className="secondary danger" type="button" disabled={busy} onClick={()=>setRemoving(a)}>Remove {a.role} from {a.agentId}</button>)}
   </li>)}</ul>:<p>No agent responsibilities assigned.</p>}
   {available.length>0?<form onSubmit={e=>{e.preventDefault();if(agent&&role&&!duplicate)void save(agent,role,false)}}>
    <label>Agent<select value={agent} disabled={busy} onChange={e=>setAgent(e.target.value)}><option value="">Choose an agent</option>{available.map(a=><option key={a.id} value={a.id}>{a.id}</option>)}</select></label>
    <label>Responsibility<select value={role} disabled={busy} onChange={e=>setRole(e.target.value)}><option value="">Choose a responsibility</option>{data.roles.map(r=><option key={r.role} value={r.role}>{r.role}</option>)}</select></label>
    {role&&<p>{data.roles.find(r=>r.role===role)?.responsibility}</p>}
    {duplicate&&<p role="status">This agent already holds that responsibility.</p>}
    <button className="primary" type="submit" disabled={busy||!agent||!role||duplicate}>Assign responsibility</button>
   </form>:null}
   <p>Agents can manage their own responsibilities. A board administrator can assign or remove responsibilities for other agents.</p>
  </>}
 </section>
}
