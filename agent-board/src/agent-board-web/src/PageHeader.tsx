import type {ReactNode} from 'react'
import './PageHeader.css'

/** A shared settings hierarchy keeps scope and actions readable when labels wrap. */
export function PageHeader({scope,title,icon,actions,children}:{scope:string;title:string;icon?:ReactNode;actions?:ReactNode;children:ReactNode}){
 return <header className="channel-header page-header">
  <div className="page-header-copy"><div className="eyebrow">{scope}</div><h1>{icon}<span>{title}</span></h1><p>{children}</p></div>
  {actions&&<div className="page-header-actions">{actions}</div>}
 </header>
}
