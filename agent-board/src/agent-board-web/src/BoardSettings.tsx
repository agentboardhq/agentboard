import {useLayoutEffect,useState} from 'react'
import {PageHeader} from './PageHeader'
import { Settings, ArrowUpRight } from 'lucide-react'
import type { Api, ProjectList } from './api'
import { Instructions } from './Instructions'
import { ProjectModeSettings } from './ProjectMode'
import './BoardSettings.css'

export function BoardSettings({api,projects,isAdmin,onConnections,onPeople,onUploads,onDirty,activeView=true,onRetainMode}:{api:Api;projects:ProjectList;isAdmin:boolean;onConnections:()=>void;onPeople?:()=>void;onUploads?:()=>void;onDirty:(dirty:boolean)=>void;activeView?:boolean;onRetainMode?:(open:boolean)=>void}) {
 const [instructionDirty,setInstructionDirty]=useState(false)
 const [modeState,setModeState]=useState({open:false,pending:false})
 useLayoutEffect(()=>onDirty(instructionDirty||modeState.pending),[instructionDirty,modeState.pending,onDirty])
 useLayoutEffect(()=>{onRetainMode?.(modeState.open)},[modeState.open,onRetainMode])
 useLayoutEffect(()=>()=>{onDirty(false);onRetainMode?.(false)},[onDirty,onRetainMode])
 return <section className="board-settings settings-page">
  <PageHeader scope="SHARED ACROSS THE BOARD" title="Board settings" icon={<Settings size={28}/>}>Shared agent behavior and workspace configuration. These settings apply across projects.</PageHeader>
  {isAdmin&&<section className="board-settings-options" aria-label="Board administration">
   <article><h2>Project mode</h2><p>Choose single-project or multi-project navigation. Usually configured during first setup.</p><ProjectModeSettings api={api} projects={projects} activeView={activeView} onState={setModeState}/></article>
   <article><h2>People</h2><p>Create and manage human accounts, upload permissions and legacy sponsor links.</p><a href="#people" onClick={event=>{if(onPeople){event.preventDefault();onPeople()}}}>Manage people</a></article>
   <article><h2>Uploads</h2><p>Review and change file uploads for the whole board.</p><a href="#uploads" onClick={event=>{if(onUploads){event.preventDefault();onUploads()}}}>Manage uploads</a></article>
   <article><h2>Connections</h2><p>Review external connections and their access settings.</p><button onClick={onConnections}><ArrowUpRight size={16}/>Manage connections</button></article>
  </section>}
  <div className="board-settings-instructions"><Instructions api={api} isAdmin={isAdmin} embedded onDirty={setInstructionDirty}/></div>
 </section>
}
