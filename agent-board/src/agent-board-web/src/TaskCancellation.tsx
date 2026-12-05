import {useEffect,useState} from 'react'
import {Modal} from './Modal'
import {query} from './api'
import type {Api,BoardTask,TaskPage} from './api'

export function TaskCancellation({api,task,active,onClose,onConfirm}:{api:Api;task:BoardTask;active:boolean;onClose:()=>void;onConfirm:()=>Promise<string|null>}){
 const [root,setRoot]=useState(task)
 const [rows,setRows]=useState<BoardTask[]>([]),[loading,setLoading]=useState(true),[error,setError]=useState(''),[revision,setRevision]=useState(0),[saving,setSaving]=useState(false)
 useEffect(()=>{
  let current=true
  setLoading(true);setError('');setRows([])
  void(async()=>{
   const latest=await api<BoardTask>('/tasks/'+task.id)
   if(!current)return
   if(latest.id!==task.id)throw Error('The task could not be verified. Refresh the preview.')
   setRoot(latest)
   if(!['open','claimed'].includes(latest.storedState))throw Error('Task #'+latest.id+' is now '+latest.state+' and cannot be cancelled.')
   const pending=[task.id],seen=new Set([task.id]),found:BoardTask[]=[]
   let requests=0
   // A bounded traversal prevents a large or changing hierarchy from turning a confirmation into
   // an unbounded crawl. Incomplete evidence must never be presented as a complete impact list.
   while(pending.length){
    const parent=pending.shift()!;let afterId=0
    for(;;){
     if(!current)return
     if(++requests>200)throw Error('The preview reached its read limit. The full affected subtree is not available.')
     const page=await api<TaskPage>('/tasks'+query({parent,afterId,limit:100}))
     if(!current)return
     if(page.scope?.excludedMatches)throw Error('Some descendant tasks are outside this scope. The full affected subtree is not available.')
     for(const child of page.items){
      if(child.parentId!==parent||seen.has(child.id))throw Error('The hierarchy changed or contains inconsistent links. Refresh the preview.')
      seen.add(child.id);found.push(child);pending.push(child.id)
      if(found.length>200)throw Error('The preview exceeds 200 descendants. The full affected subtree is not available.')
     }
     if(!page.hasMore)break
     if(page.nextCursor<=afterId||!page.items.length)throw Error('The descendant listing was incomplete. Refresh the preview.')
     afterId=page.nextCursor
    }
   }
   if(current)setRows(found)
  })().catch(e=>{if(current)setError((e as Error).message)}).finally(()=>{if(current)setLoading(false)})
  return ()=>{current=false}
 },[api,task.id,revision])
 const affected=rows.filter(row=>row.storedState==='open'||row.storedState==='claimed')
 async function confirm(){setSaving(true);setError('');try{const failure=await onConfirm();if(failure)setError(failure);else onClose()}catch(e){setError((e as Error).message)}finally{setSaving(false)}}
 return <Modal label="Review task cancellation" active={active} busy={saving} onClose={onClose}>
  <h2>Cancel task #{task.id}?</h2><p>{root.title}</p>
  <p>This cancels the selected task and its active descendants. Completed and already cancelled work is kept.</p>
  {loading?<p role="status">Reading descendant impact…</p>:error?<div role="alert"><p>{error}</p><p>Refresh this preview before trying again. If a cancellation request failed, it may still have reached the server; the refresh checks the current task state.</p></div>:<>
   <p>{affected.length} active descendant{affected.length===1?'':'s'} will also be cancelled.</p>
   <ul>{affected.map(row=><li key={row.id}>#{row.id} — {row.title} ({row.state}){row.assignee?' · assigned to '+row.assignee:''}</li>)}</ul>
   {!!(rows.length-affected.length)&&<p>{rows.length-affected.length} completed or already cancelled descendants will be kept.</p>}
  </>}
  <p>This preview is a snapshot. The server applies cancellation to the current hierarchy when you confirm; newly added descendants may also be affected.</p>
  <div className="modal-actions"><button type="button" className="secondary" disabled={saving} onClick={onClose}>Keep task</button><button type="button" className="secondary" disabled={saving||loading} onClick={()=>setRevision(value=>value+1)}>Refresh preview</button><button type="button" className="primary" disabled={saving||loading||!!error} onClick={()=>void confirm()}>{saving?'Cancelling…':'Cancel task and active descendants'}</button></div>
 </Modal>
}
