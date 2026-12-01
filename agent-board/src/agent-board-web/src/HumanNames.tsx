import { createContext, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { Api } from './api'
const Names = createContext<ReadonlyMap<string,string>>(new Map())
export function HumanNames({api,children}:{api:Api;children:ReactNode}) {
  const [names,setNames]=useState<ReadonlyMap<string,string>>(new Map())
  useEffect(()=>{let active=true;api<{id:string;name:string}[]>('/humans').then(rows=>{if(active)setNames(new Map(rows.map(row=>[row.id,row.name])))}).catch(()=>{});return()=>{active=false}},[api])
  return <Names.Provider value={names}>{children}</Names.Provider>
}
export function ActorName({id}:{id:string|null|undefined}) {
  const names=useContext(Names)
  return <span title={id??undefined}>{id ? names.get(id) ?? id : ''}</span>
}
