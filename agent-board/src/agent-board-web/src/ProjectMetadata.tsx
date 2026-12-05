import './SettingsForm.css'
import { useEffect, useState } from 'react'
import type { Api, ProjectList } from './api'
type Project = {id:string;name:string;description:string}
export function ProjectMetadata({api,project,isAdmin,onSaved,onState}:{api:Api;onState?:(state:{dirty:boolean;busy:boolean})=>void;project:Project;isAdmin:boolean;onSaved:(project:Project)=>void}) {
  const [name,setName]=useState(project.name),[description,setDescription]=useState(project.description)
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false)
  const dirty=isAdmin&&(name!==project.name||description!==project.description)
  useEffect(()=>{onState?.({dirty,busy})},[dirty,busy,onState])
  useEffect(()=>()=>onState?.({dirty:false,busy:false}),[onState])
  if(!isAdmin)return <><h3>{project.name}</h3><p>{project.description}</p></>
  async function save(){
    // A failed request may have landed. Only an explicit fresh read can establish the originals for another write.
    if(busy||error)return
    setBusy(true);setError('');setSaved(false)
    try{const updated=await api<Project>('/projects/'+encodeURIComponent(project.id),{method:'PUT',body:JSON.stringify({name,description,expectedName:project.name,expectedDescription:project.description})});onSaved(updated);setName(updated.name);setDescription(updated.description);setSaved(true)}
    catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  async function reload(){
    setBusy(true);setError('');setSaved(false)
    try{const latest=await api<ProjectList>('/projects');const updated=latest.items.find(item=>item.id===project.id);if(!updated)throw new Error('This project is no longer available.');onSaved(updated);setName(updated.name);setDescription(updated.description)}
    catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  return <form className="settings-form" onSubmit={e=>{e.preventDefault();void save()}}>
    <p>Project ID: <code>{project.id}</code>. Renaming keeps existing links and content.</p>
    <label>Project name<input required maxLength={160} value={name} disabled={busy} onChange={e=>{setName(e.target.value);setSaved(false)}}/></label>
    <label>Description<textarea maxLength={1000} value={description} disabled={busy} onChange={e=>{setDescription(e.target.value);setSaved(false)}}/></label>
    <button className="primary" disabled={busy||!!error||!name.trim()||(name===project.name&&description===project.description)}>{busy?'Saving…':'Save project details'}</button>
    {saved&&<p className="settings-feedback" role="status">Project details saved.</p>}{error&&<div className="settings-feedback" role="alert"><p>{error} Your draft is retained. Reload current project details before retrying.</p><button className="secondary" type="button" disabled={busy} onClick={()=>void reload()}>Discard draft and reload project details</button></div>}
  </form>
}
