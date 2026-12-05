import type {Api,WhoAmI} from './api'
import {ProjectMetadata} from './ProjectMetadata'
import {ItemOwnership} from './ItemOwnership'
import {ProjectResponsibilities} from './ProjectResponsibilities'
import {ProjectTeams} from './ProjectTeams'
import {routeHref} from './route'
import './BoardSettings.css'

type Section='general'|'teams'|'responsibilities'
export function ProjectSettings({api,project,caller,section,onSection,onSaved,onState,onOwnershipDirty}:{api:Api;project:{id:string;name:string;description:string};caller:WhoAmI|null;section:Section;onSection:(section:Section)=>void;onSaved:(project:{id:string;name:string;description:string})=>void;onOwnershipDirty:(dirty:boolean)=>void;onState:(state:{dirty:boolean;busy:boolean})=>void}){
 return <section className="board-settings project-settings-page"><header className="channel-header"><div><div className="eyebrow">SELECTED PROJECT</div><h1>Project settings</h1><p>{project.name} · Changes here apply to this project.</p></div></header>
 <nav className="project-settings-sections" aria-label="Project settings sections">{(['general','teams','responsibilities'] as const).map(item=><a key={item} href={routeHref({kind:'project-settings',target:item},project.id)} aria-current={section===item?'page':undefined} onClick={event=>{event.preventDefault();onSection(item)}}>{item==='general'?'General':item==='teams'?'Teams':'Responsibilities'}</a>)}</nav>
 <div hidden={section!=='general'}><ProjectMetadata api={api} project={project} isAdmin={caller?.isAdmin===true} onSaved={onSaved} onState={onState}/><ItemOwnership onDirty={onOwnershipDirty} api={api} kind="project" id={project.id}/></div>
 <div hidden={section!=='teams'}><ProjectTeams api={api} project={project.id} isAdmin={caller?.isAdmin===true}/></div>
 <div hidden={section!=='responsibilities'}><ProjectResponsibilities api={api} project={project.id} caller={caller}/></div>
 </section>
}
