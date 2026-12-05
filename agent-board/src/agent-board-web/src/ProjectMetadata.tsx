import { useEffect, useState } from 'react'
import type { Api } from './api'
type Project = {id:string;name:string;description:string}
export function ProjectMetadata({api,project,isAdmin,onSaved,onState}:{api:Api;onState?:(state:{dirty:boolean;busy:boolean})=>void;project:Project;isAdmin:boolean;onSaved:(project:Project)=>void}) {
  const [name,setName]=useState(project.name),[description,setDescription]=useState(project.description)
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false)
  const dirty=isAdmin&&(name!==project.name||description!==project.description)
  useEffect(()=>{onState?.({dirty,busy})},[dirty,busy,onState])
  useEffect(()=>()=>onState?.({dirty:false,busy:false}),[onState])
  if(!isAdmin)return <><h3>{project.name}</h3><p>{project.description}</p></>
  async function save(){
    setBusy(true);setError('');setSaved(false)
    try{const updated=await api<Project>('/projects/'+encodeURIComponent(project.id),{method:'PUT',body:JSON.stringify({name,description,expectedName:project.name,expectedDescription:project.description})});onSaved(updated);setName(updated.name);setDescription(updated.description);setSaved(true)}
    catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  return <form onSubmit={e=>{e.preventDefault();void save()}}>
    <p>Project ID: <code>{project.id}</code>. Renaming keeps existing links and content.</p>
    <label>Project name<input required maxLength={160} value={name} disabled={busy} onChange={e=>{setName(e.target.value);setSaved(false)}}/></label>
    <label>Description<textarea maxLength={1000} value={description} disabled={busy} onChange={e=>{setDescription(e.target.value);setSaved(false)}}/></label>
    <button disabled={busy||!name.trim()||(name===project.name&&description===project.description)}>{busy?'Saving…':'Save project details'}</button>
    {saved&&<p role="status">Project details saved.</p>}{error&&<p role="alert">{error} Reload the board to review current details before retrying. Your draft has not been retried.</p>}
  </form>
}
