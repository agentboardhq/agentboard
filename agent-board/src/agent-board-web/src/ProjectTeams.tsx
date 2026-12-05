import './SettingsForm.css'
import {useEffect,useRef,useState} from 'react'
import type {Api} from './api'
import './ProjectResponsibilities.css'

type Team={id:string;name:string;archivedAt:string|null;memberCount:number}
type Snapshot={version:number;teamIds:string[];teams:Team[]}
type Props={api:Api;project:string;isAdmin:boolean}
export function ProjectTeams(props:Props){return <Teams key={props.project} {...props}/>}
function Teams({api,project,isAdmin}:Props){
 const [data,setData]=useState<Snapshot|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),[selected,setSelected]=useState('')
 const [notice,setNotice]=useState('')
 const generation=useRef(0),locked=useRef(false)
 const base='/projects/'+encodeURIComponent(project)+'/teams'
 async function read(n:number){
  const [links,teams]=await Promise.all([api<{version:number;teamIds:string[]}>(base),api<Team[]>('/teams?includeArchived=true')])
  if(n===generation.current)setData({...links,teams})
 }
 useEffect(()=>{const n=++generation.current;locked.current=true;setBusy(true);setData(null);setError('');setNotice('')
  void read(n).catch(e=>{if(n===generation.current)setError(e.message)}).finally(()=>{if(n===generation.current){locked.current=false;setBusy(false)}})
  return()=>{generation.current++}
 },[api,project])
 async function refresh(){if(locked.current)return;const n=generation.current;locked.current=true;setBusy(true);setError('');setData(null)
  try{await read(n)}catch(e){if(n===generation.current)setError((e as Error).message)}finally{if(n===generation.current){locked.current=false;setBusy(false)}}
 }
 async function change(team:string,linked:boolean){
  if(locked.current||!data||!isAdmin)return
  const n=generation.current;locked.current=true;setBusy(true);setError('');setNotice('');let acknowledged=false
  try{await api(base+'/'+encodeURIComponent(team),{method:'PUT',body:JSON.stringify({expectedVersion:data.version,linked})})
   if(n!==generation.current)return
   acknowledged=true;setNotice('Project team change saved.');setData(null);setSelected('');await read(n)
  }catch(e){if(n===generation.current){setData(null);setError((acknowledged?'The change was saved, but current teams could not be loaded. Refresh teams. ':'Could not confirm project teams. Refresh before changing them again. ')+(e as Error).message)}}
  finally{if(n===generation.current){locked.current=false;setBusy(false)}}
 }
 return <section className="project-responsibilities settings-form" aria-label="Project teams">
  <header><h3>Teams</h3><button className="secondary" type="button" disabled={busy} onClick={()=>void refresh()}>Refresh teams</button></header>
  <p>Teams organize this project; they grant no access, work-giver or recruitment permissions. A team can belong to several projects. Member counts reflect current team membership when refreshed; no individual project roles are assigned.</p>
  {notice&&<p className="settings-feedback" role="status">{notice}</p>}
  {error&&<p className="settings-feedback" role="alert">{error}</p>}
  {!data?(!error&&<p role="status">Loading teams…</p>):<>
   {data.teamIds.length?<ul>{data.teamIds.map(id=>{const team=data.teams.find(t=>t.id===id);return <li key={id}>
    <span><strong>{team?.name??id}</strong> · {id}{team?.archivedAt?' · Archived':''} · {team?.memberCount??0} members</span>
    {isAdmin&&<button className="secondary danger" type="button" disabled={busy} onClick={()=>void change(id,false)}>Remove {team?.name??id} from project</button>}
   </li>})}</ul>:<p>No teams associated with this project.</p>}
   {isAdmin&&<form onSubmit={e=>{e.preventDefault();if(selected)void change(selected,true)}}>
    <label>Team<select value={selected} disabled={busy} onChange={e=>setSelected(e.target.value)}><option value="">Choose a team</option>{data.teams.filter(t=>!t.archivedAt&&!data.teamIds.includes(t.id)).map(t=><option key={t.id} value={t.id}>{t.name} ({t.id})</option>)}</select></label>
    <button className="primary" disabled={busy||!selected}>Add team to project</button>
   </form>}
  </>}
 </section>
}
