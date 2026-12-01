import { useEffect, useState } from 'react'
import type { Api } from './api'
import type { Navigate } from './references'
import { routeHref } from './route'

type LinkedIssue = {id:number;title:string;status:string;severity:string;project:string}
type Page = {items:LinkedIssue[];hasMore:boolean;nextCursor:number}

/** Read the relation itself, so closing a task cannot silently make its reported problem disappear. */
type Props = {api:Api;taskId?:number;milestoneId?:number;onNavigate?:Navigate;onReport?:()=>void}
export function RelatedIssues(props:Props) {return <RelatedIssuesScope key={`${props.taskId??""}:${props.milestoneId??""}`} {...props}/>}
function RelatedIssuesScope({api,taskId,milestoneId,onNavigate,onReport}:{api:Api;taskId?:number;milestoneId?:number;onNavigate?:Navigate;onReport?:()=>void}) {
  const [page,setPage]=useState<Page>({items:[],hasMore:false,nextCursor:0})
  const [error,setError]=useState(''),[loading,setLoading]=useState(true),[after,setAfter]=useState(0),[retry,setRetry]=useState(0)
  useEffect(()=>{setAfter(0);setPage({items:[],hasMore:false,nextCursor:0})},[api,taskId,milestoneId])
  useEffect(()=>{
    let active=true;setLoading(true);setError('')
    const query=new URLSearchParams({limit:'50',afterId:String(after)})
    if(taskId)query.set('taskId',String(taskId));if(milestoneId)query.set('milestoneId',String(milestoneId))
    Promise.resolve().then(()=>api<Page>('/issues?'+query)).then(next=>{
      if(active)setPage(old=>({...next,items:after?[...old.items,...next.items]:next.items}))
    }).catch(e=>{if(active)setError((e as Error).message)}).finally(()=>{if(active)setLoading(false)})
    return()=>{active=false}
  },[api,taskId,milestoneId,after,retry])
  return <section aria-label="Linked issues"><h3>Linked issues</h3>
    {loading&&<p role="status">Loading linked issues…</p>}
    {error&&<p role="alert">Could not load linked issues: {error} <button onClick={()=>setRetry(x=>x+1)}>Retry linked issues</button></p>}
    {!loading&&!error&&!page.items.length&&<p>No issues linked yet.</p>}
    <ul>{page.items.map(issue=><li key={issue.id}><a href={routeHref({kind:'issue',target:String(issue.id)},issue.project)} onClick={e=>{if(onNavigate){e.preventDefault();onNavigate({kind:'issue',target:String(issue.id),token:'issue:'+issue.id,exists:true,label:issue.title})}}}>{issue.title}</a> · {issue.severity} · {issue.status}</li>)}</ul>
    {page.hasMore&&<button disabled={loading} onClick={()=>setAfter(page.nextCursor)}>More linked issues</button>}
    {onReport&&<button onClick={onReport}>Report or link an issue</button>}
  </section>
}
