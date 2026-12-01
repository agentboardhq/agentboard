import {useEffect, useMemo, useState} from 'react'
import {ChevronRight, CornerUpRight, FileText, Folder, Trash2} from 'lucide-react'
import type {WikiSummary} from './api'
import './WikiTree.css'

type Node = {path:string; name:string; page?:WikiSummary; children:Map<string,Node>}
export function WikiTree({pages,project,selected,disabled,onOpen}:{pages:WikiSummary[];project?:string;selected?:string;disabled:boolean;onOpen:(path:string)=>void}) {
  const roots=useMemo(()=>{
    const roots=new Map<string,Node>()
    for(const page of pages){
      const prefix=project?'projects/'+project+'/':''
      const relative=!!prefix&&page.path.startsWith(prefix)
      // Only the displayed ancestors change; links and expansion keys keep canonical paths.
      let siblings=roots, path=relative?prefix.slice(0,-1):''
      const parts=(relative?page.path.slice(prefix.length):page.path).split('/')
      if(project&&page.path==='projects/'+project){
        roots.set(page.path,{path:page.path,name:project,page,children:new Map()})
        continue
      }
      parts.forEach((name,i)=>{
        path=path?path+'/'+name:name
        if(!siblings.has(path))siblings.set(path,{path,name,children:new Map()})
        const node=siblings.get(path)!
        if(i===parts.length-1)node.page=page
        siblings=node.children
      })
    }
    return roots
  },[pages,project])
  const [expanded,setExpanded]=useState<Set<string>>(new Set())
  // Following a reference reveals its ancestors without opening unrelated branches.
  // Listing refreshes must not undo a reader's deliberate collapse.
  useEffect(()=>{
    if(!selected)return
    const parts=selected.split('/')
    setExpanded(old=>new Set([...old,...parts.slice(0,-1).map((_,i)=>parts.slice(0,i+1).join('/'))]))
  },[selected])
  function toggle(path:string){setExpanded(old=>{const next=new Set(old);if(next.has(path))next.delete(path);else next.add(path);return next})}
  function all(nodes:Map<string,Node>):string[]{return [...nodes.values()].flatMap(n=>n.children.size?[n.path,...all(n.children)]:[])}
  function branch(nodes:Map<string,Node>){return <ul>{[...nodes.values()].sort((a,b)=>Number(!!a.children.size)-Number(!!b.children.size)||(a.page?.title??a.name).localeCompare(b.page?.title??b.name)||a.path.localeCompare(b.path)).map(n=>{
    const open=expanded.has(n.path), p=n.page, folder=!!n.children.size
    return <li key={n.path}><div className="wiki-node-row">
      {folder?<button className="wiki-folder-toggle" aria-label={(open?'Collapse ':'Expand ')+n.path} aria-expanded={open} onClick={()=>toggle(n.path)}><ChevronRight size={15} style={{transform:open?'rotate(90deg)':undefined}}/></button>:<span className="wiki-folder-spacer"/>}
      {p?<button disabled={disabled} title={p.path} aria-current={p.path===selected?'page':undefined} className={'page-link '+(p.path===selected?'selected ':'')+(p.deletedAt?'trashed ':'')+(p.movedTo?'stub':'')} onClick={()=>onOpen(p.path)}>
        {p.deletedAt?<Trash2 size={16}/>:p.movedTo?<CornerUpRight size={16}/>:<FileText size={16}/>}<span>{p.title}{p.movedTo&&<small>Moved to {p.movedTo}</small>}</span>
      </button>:<button className="wiki-folder-label" title={n.path} aria-expanded={open} onClick={()=>toggle(n.path)}><Folder size={16}/><span>{n.name}</span></button>}
      </div>{folder&&open&&branch(n.children)}</li>
  })}</ul>}
  return <nav className="wiki-path-tree" aria-label="Wiki documents"><div className="wiki-tree-actions"><button onClick={()=>setExpanded(new Set(all(roots)))}>Expand all</button><button onClick={()=>setExpanded(new Set())}>Collapse all</button></div>{branch(roots)}</nav>
}
