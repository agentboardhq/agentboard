import './SettingsForm.css'
import { PageHeader } from './PageHeader'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Flag, Plus } from 'lucide-react'
import { newId, type Api, type TaskPage, type WhoAmI } from './api'
import { LinkedTaskReference, Referenced, type Navigate } from './references'
import { ReferencePreviewApi } from './ReferencePreview'
import { ReferenceTextarea } from './ReferencePicker'
import type { BoardReference } from './api'
import './Milestones.css'
import { RelatedIssues } from './RelatedIssues'

export type Milestone = {
  references?: BoardReference[];
  id:number; project:string; title:string; acceptanceCriteria:string; ownerId:string|null; targetDate:string|null
  status:'open'|'achieved'|'cancelled'; acceptanceNote:string|null; achievedAt:string|null; createdBy:string; version:number
  taskIds:number[]; taskCounts:{open:number;claimed:number;done:number;cancelled:number;total:number;blocked?:number;orphaned?:number}; canEdit:boolean
  events?:{version:number; actor:string; kind?:string; occurredAt:string;detail?:Record<string,unknown>}[]
}
type Props = {api:Api;project:string|undefined;projects:{id:string;name:string}[];caller:WhoAmI|null;onOpenTasks:(id:number,taskIds:number[])=>void;onNavigate?:Navigate;focus?:{id:number};onDirty?:(dirty:boolean)=>void;onReportIssue?:(id:number)=>void}
type Page = {items:Milestone[];hasMore:boolean;nextCursor:number|null}
type Actor = {id:string;name:string;kind:string}

// A scope change unmounts all pending editors and reads; an old project must never replace the new view.
export function Milestones(props:Props) {return <MilestonesScope key={props.project??'*'} {...props}/>}
function MilestonesScope({api,project,projects,caller,onOpenTasks,onNavigate,focus,onDirty,onReportIssue}:Props) {
  const [page,setPage]=useState<Page>({items:[],hasMore:false,nextCursor:null}),[error,setError]=useState(''),[loading,setLoading]=useState(false)
  const focusedId=focus?.id
  const [selected,setSelected]=useState<number|null>(focusedId??null),[creating,setCreating]=useState(false),[revision,setRevision]=useState(0)
  const [dirty,setDirty]=useState(false)
  const dirtyRef=useRef(false)
  const reportDirty=useCallback((value:boolean)=>{dirtyRef.current=value;setDirty(value);onDirty?.(value)},[onDirty])
  const alive=useRef(true), request=useRef(0)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  async function load(after?:number) {
    const current=++request.current;setLoading(true);setError('')
    const query=new URLSearchParams({limit:'50'});if(project)query.set('project',project);if(after!==undefined)query.set('afterId',String(after))
    try{const next=await api<Page>('/milestones?'+query);if(alive.current&&current===request.current)setPage(old=>({...next,items:after===undefined?next.items:[...old.items,...next.items]}))}
    catch(e){if(alive.current&&current===request.current)setError((e as Error).message)}
    finally{if(alive.current&&current===request.current)setLoading(false)}
  }
  useEffect(()=>{void load()},[api,project,revision]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(()=>{if(!dirtyRef.current){setSelected(focusedId??null);setCreating(false)}},[focusedId])
  function openMilestone(id:number) {setSelected(id);setCreating(false);onNavigate?.({kind:'milestone',target:String(id),token:'milestone/'+id,exists:true,label:null})}
  return <section className="milestones settings-form">
    <PageHeader scope="OUTCOMES WITH EXPLICIT ACCEPTANCE" title="Milestones" icon={<Flag size={30}/>} actions={<button className="primary" disabled={!caller||caller.pending||dirty} onClick={()=>setCreating(true)}><Plus size={16}/> New milestone</button>}>Project outcomes, acceptance criteria and the tasks that deliver them.</PageHeader>
    {error&&<p className="settings-feedback" role="alert">{error}</p>}
    {dirty&&<p role="status">Save or discard the current draft before opening another milestone.</p>}
    <div className="milestones-layout"><div className="milestones-list">
      <button className="secondary" disabled={loading} onClick={()=>setRevision(x=>x+1)}>Refresh milestones</button>
      {!loading&&!error&&!page.items.length&&<p>No milestones in this scope yet.</p>}
      {page.items.map(m=><button disabled={dirty} key={m.id} className={'milestone-card'+(selected===m.id?' selected':'')} onClick={()=>openMilestone(m.id)}><strong>{m.title}</strong><span>{projects.find(p=>p.id===m.project)?.name??m.project} · {m.status}</span><span>{m.taskCounts.done} of {m.taskCounts.total} tasks done{m.targetDate?' · Target '+m.targetDate.slice(0,10):''}</span></button>)}
      {loading&&<p role="status">Loading milestones…</p>}
      {page.hasMore&&<button className="secondary" disabled={loading} onClick={()=>void load(page.nextCursor??undefined)}>Load more milestones</button>}
    </div><div className="milestones-content">
      {creating?<MilestoneEditor key="new" onDirty={reportDirty} api={api} project={project} projects={projects} onClose={()=>setCreating(false)} onSaved={m=>{openMilestone(m.id);setRevision(x=>x+1)}}/>:
        selected!==null?<MilestoneDetail onReportIssue={onReportIssue} key={selected} refresh={revision} onDirty={reportDirty} api={api} id={selected} project={project} projects={projects} onOpenTasks={onOpenTasks} onNavigate={onNavigate} onChanged={()=>setRevision(x=>x+1)}/>:<p>Select a milestone to review its outcome and linked tasks. Completing tasks does not automatically accept a milestone.</p>}
    </div></div>
  </section>
}
function MilestoneDetail({api,id,project,projects,onOpenTasks,onNavigate,onChanged,refresh,onDirty,onReportIssue}:{onReportIssue?:Props['onReportIssue'];refresh:number;onDirty?:Props['onDirty'];api:Api;id:number;project?:string;projects:Props['projects'];onOpenTasks:Props['onOpenTasks'];onNavigate?:Navigate;onChanged:()=>void}) {
  const [record,setRecord]=useState<Milestone|null>(null),[error,setError]=useState(''),[editing,setEditing]=useState(false),[revision,setRevision]=useState(0),[saved,setSaved]=useState(false)
  useEffect(()=>{if(editing)return;let active=true;setError('');setRecord(null);api<{milestone:Milestone;events:Milestone['events'];references?:BoardReference[]}>('/milestones/'+id).then(({milestone,events,references})=>{const m={...milestone,events,references};return m}).then(m=>{if(active){if(project&&m.project!==project)setError('This milestone belongs to another project. Select All projects to open it.');else setRecord(m)}}).catch(e=>{if(active)setError(e.message)});return()=>{active=false}},[api,id,project,revision,refresh,editing])
  if(error)return <div>{saved&&<p className="settings-feedback" role="status">Milestone saved. The latest details could not be loaded.</p>}<p className="settings-feedback" role="alert">{error}</p><button className="secondary" onClick={()=>setRevision(x=>x+1)}>Retry</button></div>
  if(!record)return <p role="status">{saved?'Milestone saved. Refreshing details…':'Loading milestone…'}</p>
  if(editing)return <MilestoneEditor onDirty={onDirty} api={api} record={record} project={project} projects={projects} onClose={()=>{setEditing(false);setRevision(x=>x+1);onChanged()}} onSaved={()=>{setSaved(true);setEditing(false);setRevision(x=>x+1);onChanged()}}/>
  return <article>{saved&&<p className="settings-feedback" role="status">Milestone saved.</p>}<header className="milestone-title"><h2>{record.title}</h2>{record.canEdit&&<button className="secondary" onClick={()=>{setSaved(false);setEditing(true)}}>Edit milestone</button>}</header>
    <p>{projects.find(p=>p.id===record.project)?.name??record.project} · {record.status} · Version {record.version}</p>
    <dl><dt>Owner</dt><dd>{record.ownerId??'Not assigned'}</dd><dt>Target date</dt><dd>{record.targetDate?.slice(0,10)??'Not scheduled'}</dd><dt>Achieved at</dt><dd>{record.achievedAt?<time dateTime={record.achievedAt}>{new Date(record.achievedAt).toLocaleString()}</time>:'Not achieved'}</dd></dl>
    <h3>Acceptance criteria</h3><p className="milestone-prose"><Referenced text={record.acceptanceCriteria} references={record.references} onNavigate={onNavigate}/></p>
    {record.acceptanceNote&&<><h3>Acceptance note</h3><p className="milestone-prose"><Referenced text={record.acceptanceNote} references={record.references} onNavigate={onNavigate}/></p></>}
    <h3>Linked tasks</h3><p>{record.taskCounts.done} done · {record.taskCounts.claimed} claimed · {record.taskCounts.open} open · {record.taskCounts.cancelled} cancelled · {record.taskCounts.blocked??0} blocked · {record.taskCounts.orphaned??0} orphaned</p>
    <p className="muted">Task progress and acceptance are separate. Mark achieved only after reviewing the outcome.</p>
    <button className="secondary" onClick={()=>onOpenTasks(record.id,record.taskIds)}>Open linked tasks</button>
    <ReferencePreviewApi.Provider value={api}><div className="milestone-task-links">{record.taskIds.map(task=><LinkedTaskReference key={task} api={api} id={task} onNavigate={onNavigate} showParticipation/>)}</div></ReferencePreviewApi.Provider>
    <RelatedIssues api={api} milestoneId={id} onNavigate={onNavigate} onReport={onReportIssue?()=>onReportIssue(id):undefined}/>
    {!!record.events?.length&&<details><summary>Milestone history</summary><p>Recorded submissions, not inferred differences. Showing up to the latest 100 events.</p><ol>{record.events.map((event,i)=><li key={i}>Version {event.version} · {event.actor} · {event.kind??'Updated'} · <time dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString()}</time><MilestoneEventDetail detail={event.detail}/></li>)}</ol></details>}
  </article>
}
function MilestoneEventDetail({detail}:{detail?:Record<string,unknown>}) {
  if(!detail)return null
  const tasks=Array.isArray(detail.taskIds)?detail.taskIds.filter((id):id is number=>typeof id==='number'):null
  const fields=[['title','Title'],['status','Status'],['acceptanceCriteria','Acceptance criteria'],['acceptanceNote','Acceptance note'],['ownerId','Owner'],['targetDate','Target date']] as const
  return <dl className="milestone-event-detail">{tasks&&<><dt>Saved task membership</dt><dd>{tasks.length?tasks.map(id=>'#'+id).join(', '):'No linked tasks'}</dd></>}{fields.flatMap(([key,label])=>Object.hasOwn(detail,key)&& (typeof detail[key]==='string'||detail[key]===null)?[<dt key={key+'-label'}>{label}</dt>,<dd key={key} className="milestone-prose">{detail[key]===null?'Not set':String(detail[key])}</dd>]:[])}</dl>
}
function MilestoneEditor({api,record,project,projects,onClose,onSaved,onDirty}:{onDirty?:Props['onDirty'];api:Api;record?:Milestone;project?:string;projects:Props['projects'];onClose:()=>void;onSaved:(m:Milestone)=>void}) {
  const [draft,setDraft]=useState({title:record?.title??'',project:record?.project??project??'',acceptanceCriteria:record?.acceptanceCriteria??'',ownerId:record?.ownerId??'',targetDate:record?.targetDate?.slice(0,10)??'',status:record?.status??'open',acceptanceNote:record?.acceptanceNote??''})
  const [taskText,setTaskText]=useState(record?.taskIds.join(', ')??''),[actors,setActors]=useState<Actor[]>([]),[error,setError]=useState(''),[busy,setBusy]=useState(false),[current,setCurrent]=useState(record)
  const [clientId]=useState(newId),alive=useRef(true)
  const [detailsSaved,setDetailsSaved]=useState(false),[linksSaved,setLinksSaved]=useState(false)
  const original={title:current?.title??'',project:current?.project??project??'',acceptanceCriteria:current?.acceptanceCriteria??'',ownerId:current?.ownerId??'',targetDate:current?.targetDate?.slice(0,10)??'',status:current?.status??'open',acceptanceNote:current?.acceptanceNote??''}
  const detailsDirty=JSON.stringify(draft)!==JSON.stringify(original),linksDirty=taskText!==(current?.taskIds.join(', ')??'')
  const dirty=detailsDirty||linksDirty
  useEffect(()=>{onDirty?.(dirty||busy)},[dirty,busy,onDirty])
  useEffect(()=>()=>onDirty?.(false),[onDirty])
  useEffect(()=>{alive.current=true;api<Actor[]>('/ownership/actors').then(a=>{if(alive.current)setActors(a)}).catch(e=>{if(alive.current)setError(e.message)});return()=>{alive.current=false}},[api])
  const field=(key:keyof typeof draft,value:string)=>setDraft(old=>({...old,[key]:value}))
  async function reload() {
    setBusy(true)
    try{const detail=await api<{milestone:Milestone}>('/milestones/'+current!.id);const next=detail.milestone;if(alive.current){setCurrent(next);setDraft({title:next.title,project:next.project,acceptanceCriteria:next.acceptanceCriteria,ownerId:next.ownerId??'',targetDate:next.targetDate?.slice(0,10)??'',status:next.status,acceptanceNote:next.acceptanceNote??''});setTaskText(next.taskIds.join(', '));setError('')}}
    catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)setBusy(false)}
  }
  async function save(links=false) {
    setError('');setBusy(true)
    try {
      if(current&&!current.canEdit)throw new Error("You no longer have permission to edit this milestone.")
      let next:Milestone
      if(links) {
        if(current!.status!=="open")throw new Error("Reopen the milestone before changing task links.")
        const ids=taskText.split(/[\s,]+/).filter(Boolean)
        if(new Set(ids).size>500)throw new Error("A milestone can link at most 500 tasks.")
        if(ids.some(id=>!/^\d+$/.test(id)||!Number.isSafeInteger(Number(id))||Number(id)<1))throw new Error('Enter positive task IDs separated by commas or spaces.')
        next=await api<Milestone>('/milestones/'+current!.id+'/tasks',{method:'PUT',body:JSON.stringify({expectedVersion:current!.version,taskIds:[...new Set(ids.map(Number))]})})
      } else {
        const body={title:draft.title,acceptanceCriteria:draft.acceptanceCriteria,ownerId:draft.ownerId||null,targetDate:draft.targetDate||null,...(current?{expectedVersion:current.version,status:draft.status,acceptanceNote:draft.acceptanceNote||null}:{clientMilestoneId:clientId,project:draft.project})}
        next=await api<Milestone>('/milestones'+(current?'/'+current.id:''),{method:current?'PUT':'POST',body:JSON.stringify(body)})
      }
      if(alive.current){
        if(links){setCurrent(next);setTaskText(next.taskIds.join(', '));setLinksSaved(true)}
        // Details and task membership are separate writes; closing here would silently drop the latter.
        else if(current&&taskText!==current.taskIds.join(', ')){setCurrent(next);setDetailsSaved(true)}
        else onSaved(next)
      }
    }catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)setBusy(false)}
  }
  return <div><h2>{current?'Edit milestone':'New milestone'}</h2><p role="status">Details: {detailsDirty?'Unsaved changes':detailsSaved?'Saved':'No unsaved changes'}</p>{current&&<p role="status">Task links: {linksDirty?'Unsaved changes':linksSaved?'Saved':'No unsaved changes'}</p>}{error&&<div className="settings-feedback" role="alert"><p>{error}</p><p>Your input is retained. Review the error before retrying.{current?' Reloading discards unsaved edits and fetches the latest version.':''}</p>{current&&<button className="secondary" disabled={busy} onClick={()=>void reload()}>Discard edits and reload</button>}</div>}
    <form className="milestone-form" onSubmit={e=>{e.preventDefault();void save()}}>
      <label>Project<select required disabled={!!current||!!project||busy} value={draft.project} onChange={e=>field('project',e.target.value)}><option value="">Choose a project</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <label>Title<input required maxLength={200} disabled={busy} value={draft.title} onChange={e=>field('title',e.target.value)}/></label>
      <p className="planning-reference-hint">Reference tasks with #, messages with ^, agents with @ or wiki pages with /. Choose a suggestion to insert its reference.</p><label>Acceptance criteria<ReferenceTextarea api={api} required maxLength={8000} disabled={busy} value={draft.acceptanceCriteria} onChange={value=>field('acceptanceCriteria',value)}/></label>
      <div className="milestone-form-row"><label>Owner<select disabled={busy} value={draft.ownerId} onChange={e=>field('ownerId',e.target.value)}><option value="">Not assigned</option>{draft.ownerId&&!actors.some(a=>a.id===draft.ownerId)&&<option value={draft.ownerId}>{draft.ownerId} (current owner)</option>}{actors.map(a=><option key={a.id} value={a.id}>{a.name} · {a.kind}</option>)}</select></label><label>Target date<input type="date" disabled={busy} value={draft.targetDate} onChange={e=>field('targetDate',e.target.value)}/></label></div>
      {current&&<><label>Status<select disabled={busy} value={draft.status} onChange={e=>field('status',e.target.value)}><option value="open">Open</option><option value="achieved">Achieved</option><option value="cancelled">Cancelled</option></select></label><label>Acceptance note<ReferenceTextarea api={api} maxLength={4000} required={draft.status==='achieved'} disabled={busy} value={draft.acceptanceNote} onChange={value=>field('acceptanceNote',value)}/></label><p>Achievement requires an explicit acceptance note; finishing all tasks does not accept the milestone.</p></>}
      <div className="milestone-actions"><button className="primary" disabled={busy||!draft.project||!draft.title.trim()||!draft.acceptanceCriteria.trim()}>{busy?'Saving…':'Save milestone'}</button><button className="secondary" type="button" disabled={busy} onClick={onClose}>{dirty?'Discard draft and close':'Close editor'}</button></div>
    </form>
    {current&&<form className="milestone-form milestone-link-form" onSubmit={e=>{e.preventDefault();void save(true)}}><h3>Link existing tasks</h3><label>Task IDs<input disabled={busy} value={taskText} onChange={e=>setTaskText(e.target.value)}/></label><p>Enter IDs separated by commas, or choose existing tasks below. Only tasks in this milestone’s project can be linked. Saving an empty list removes all links; it never deletes tasks. Links are saved separately from milestone details.</p><MilestoneTaskPicker api={api} project={current.project} disabled={busy||current.status!=="open"||!current.canEdit} selected={taskText.split(/[\s,]+/).filter(Boolean).map(Number)} onToggle={id=>{const ids=taskText.split(/[\s,]+/).filter(Boolean);if(ids.some(v=>!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v))||Number(v)<1)){setError('Correct the task IDs before using the task picker.');return}const values=new Set(ids.map(Number));if(values.has(id))values.delete(id);else values.add(id);setTaskText([...values].join(', '))}}/><button className="secondary" disabled={busy||current.status!=="open"||!current.canEdit}>Save task links</button>{current.status!=="open"&&<p>Reopen and save this milestone before changing its task links.</p>}</form>}
  </div>
}
function MilestoneTaskPicker({api,project,selected,disabled,onToggle}:{api:Api;project:string;selected:number[];disabled:boolean;onToggle:(id:number)=>void}) {
  const [page,setPage]=useState<TaskPage|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),alive=useRef(true)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  async function load() {
    setBusy(true);setError('')
    const query=new URLSearchParams({project,limit:'100'});if(page)query.set('afterId',String(page.nextCursor))
    try{const next=await api<TaskPage>('/tasks?'+query);if(alive.current)setPage(old=>({...next,items:old?[...old.items,...next.items]:next.items}))}catch(e){if(alive.current)setError((e as Error).message)}finally{if(alive.current)setBusy(false)}
  }
  return <div className="milestone-task-picker"><h4>Choose tasks in this project</h4>{error&&<p className="settings-feedback" role="alert">{error}</p>}{page?.items.map(task=><label key={task.id}><input type="checkbox" disabled={disabled} checked={selected.includes(task.id)} onChange={()=>onToggle(task.id)}/><span>#{task.id} {task.title} <small>· {task.state}</small></span></label>)}{page&&!page.items.length&&<p>No tasks in this project yet.</p>}{(!page||page.hasMore)&&<button className="secondary" type="button" disabled={busy||disabled} onClick={()=>void load()}>{busy?'Loading tasks…':page?'Load more tasks':'Browse project tasks'}</button>}<p className="muted">Selections outside the loaded page are kept. Changes apply only when you save task links.</p></div>
}




