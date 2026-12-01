import { Settings, ArrowUpRight } from 'lucide-react'
import type { Api, ProjectList } from './api'
import { Instructions } from './Instructions'
import { ProjectModeSettings } from './ProjectMode'
import './BoardSettings.css'

export function BoardSettings({api,projects,isAdmin,onConnections,onDirty}:{api:Api;projects:ProjectList;isAdmin:boolean;onConnections:()=>void;onDirty:(dirty:boolean)=>void}) {
 return <section className="board-settings">
  <header className="channel-header"><div><div className="eyebrow">SHARED ACROSS THE BOARD</div><h1><Settings size={30}/>Board settings</h1><p>Shared agent behavior and workspace configuration. These settings apply across projects.</p></div></header>
  {isAdmin&&<section className="board-settings-options" aria-label="Board administration">
   <article><h2>Project mode</h2><p>Choose single-project or multi-project navigation. Usually configured during first setup.</p><ProjectModeSettings api={api} projects={projects}/></article>
   <article><h2>Connections</h2><p>Review external connections and their access settings.</p><button onClick={onConnections}><ArrowUpRight size={16}/>Manage connections</button></article>
  </section>}
  <div className="board-settings-instructions"><Instructions api={api} isAdmin={isAdmin} embedded onDirty={onDirty}/></div>
 </section>
}
