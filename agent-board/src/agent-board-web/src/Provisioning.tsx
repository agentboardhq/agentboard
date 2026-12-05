import './SettingsForm.css'
import { PageHeader } from './PageHeader'
import {routeHref} from './route'
import { useDraftReport } from './useDraftReport'
import { Users, Plus, RefreshCw } from 'lucide-react'
import { TeamDirectory } from './TeamDirectory'
import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'
import { newId } from './api'
import './Connections.css'
import './Provisioning.css'
import {RuntimeApprovals} from './RuntimeApprovals'
import {ExecutionAllowances} from './ExecutionAllowances'

type Policy = {mayCreateAgents:boolean;projects:string[];teams:string[];roles:string[];modes:string[];maxAgents:number;maxInviteMinutes:number;expiresAt:string|null}
const emptyPolicy = ():Policy => ({mayCreateAgents:false,projects:[],teams:[],roles:[],modes:['invite'],maxAgents:3,maxInviteMinutes:60,expiresAt:null})
const localDate=(s:string)=>{const d=new Date(s);return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16)}
const words=(s:string)=>s.split(',').map(x=>x.trim()).filter(Boolean)
export function ProvisioningAllowance({api,agentId,embedded=false,onDirty}:{api:Api;agentId:string;embedded?:boolean;onDirty?:(dirty:boolean)=>void}) {
 const [texts,setTexts]=useState<Record<string,string>>({})
 const [open,setOpen]=useState(false),[policy,setPolicy]=useState<Policy>(emptyPolicy),[version,setVersion]=useState(0)
 const [error,setError]=useState(''),[busy,setBusy]=useState(false),[loaded,setLoaded]=useState(false),[effective,setEffective]=useState(false)
 const [baseline,setBaseline]=useState<Policy|null>(null)
 useDraftReport(busy || (baseline !== null && (JSON.stringify(policy)!==JSON.stringify(baseline) || Object.entries(texts).some(([key,value]) => value !== baseline[key as 'projects'|'teams'|'roles'|'modes'].join(', ')))), onDirty)
 const generation=useRef(0)
 const [notice,setNotice]=useState('')
 type Snapshot={policy:Policy;version:number;effectiveMayCreateAgents?:boolean}
 function accept(x:Snapshot){
  if(!x?.policy || !Array.isArray(x.policy.projects) || !Array.isArray(x.policy.teams) || !Array.isArray(x.policy.roles) || !Array.isArray(x.policy.modes)) throw new Error('Recruitment allowance unavailable on this server.')
  setBaseline(x.policy);setPolicy(x.policy);setVersion(x.version);setEffective(!!x.effectiveMayCreateAgents);setLoaded(true)
 }
 useEffect(()=>{
  const current=++generation.current
  setLoaded(false);setBusy(false);setError('');setNotice('');setTexts({});setOpen(false);setPolicy(emptyPolicy());setBaseline(null);setEffective(false)
  void api<Snapshot>('/provisioning/policy/'+encodeURIComponent(agentId))
   .then(x=>{if(current===generation.current)accept(x)}).catch(e=>{if(current===generation.current)setError(e.message)})
  return()=>{generation.current++}
 },[api,agentId])
 async function reload(){
  if(busy)return
  const current=generation.current
  setBusy(true)
  try{
   const x=await api<Snapshot>('/provisioning/policy/'+encodeURIComponent(agentId))
   if(current!==generation.current)return
   // A failed read must not discard the text the user is trying to recover.
   accept(x);setTexts({});setError('')
  }catch(e){if(current===generation.current)setError((e as Error).message)}
  finally{if(current===generation.current)setBusy(false)}
 }
 async function save(){
  if(!loaded||busy||error)return
  const current=generation.current
  let saved=false
  setBusy(true);setError('');setNotice('')
  try{
   await api('/provisioning/policy/'+encodeURIComponent(agentId),{method:'PUT',body:JSON.stringify({expectedVersion:version,policy})})
   saved=true
   // A response belongs to the agent whose editor started it, even if navigation has opened another one.
   if(current!==generation.current)return
   setNotice('Allowance saved.')
   const x=await api<Snapshot>('/provisioning/policy/'+encodeURIComponent(agentId))
   if(current!==generation.current)return
   accept(x);setOpen(false);setTexts({})
  }catch(e){if(current===generation.current){
   if(saved)setLoaded(false)
   setError((saved?'Allowance saved, but refresh failed. Reload the allowance before editing again. ':'')+(e as Error).message)
  }}finally{if(current===generation.current)setBusy(false)}
 }
 const heading = <>Recruitment allowance {loaded?(effective?'· enabled':'· off'):'· unavailable'}</>
 const content = <>
 {notice&&<p className="settings-feedback" role="status">{notice}</p>}
 {error&&<p className="settings-feedback" role="alert">{error}</p>}
 {error&&<button className="secondary" type="button" disabled={busy} onClick={()=>void reload()}>{loaded?'Discard edits and reload allowance':'Reload allowance'}</button>}
 {loaded&&<fieldset disabled={busy}>
 <label className="recruitment-toggle"><input type="checkbox" checked={policy.mayCreateAgents} onChange={e=>setPolicy({...policy,mayCreateAgents:e.target.checked})}/>Can invite/create agents</label>
 <div className="recruitment-fields">{(['projects','teams','roles','modes'] as const).map(key=><label key={key}>{key} (comma-separated)
 <input value={texts[key]??policy[key].join(', ')} onChange={e=>{setTexts({...texts,[key]:e.target.value});setPolicy({...policy,[key]:words(e.target.value)})}}/></label>)}
 <label>Lifetime invite quota<input type="number" min={1} max={100} value={policy.maxAgents} onChange={e=>setPolicy({...policy,maxAgents:+e.target.value})}/></label>
 <label>Maximum invite lifetime (minutes)<input type="number" min={1} max={1440} value={policy.maxInviteMinutes} onChange={e=>setPolicy({...policy,maxInviteMinutes:+e.target.value})}/></label>
 <label>Allowance expiry<input type="datetime-local" value={policy.expiresAt?localDate(policy.expiresAt):''} onChange={e=>setPolicy({...policy,expiresAt:e.target.value?new Date(e.target.value).toISOString():null})}/></label>
 </div><p className="recruitment-impact">New identities need human approval. No connection grants or onward recruitment rights are inherited. Saving invalidates outstanding invites; existing agents remain.</p>
 <button type="button" className="primary" disabled={busy||!!error} onClick={()=>void save()}>{busy ? 'Saving…' : 'Save allowance'}</button>
 </fieldset>}</>
 return embedded ? <section className="connections recruitment-allowance settings-form"><h4>{heading}</h4>{content}</section>
 : <details open={open} onToggle={e=>setOpen(e.currentTarget.open)} className="connections recruitment-allowance settings-form"><summary>{heading}</summary>{content}</details>
}
type Member={requestId:string;agentId:string;purpose:string;project:string;team:string;role:string;mode:string;expiresInMinutes:number;reuseExisting:boolean;runtime:string;model:string;host:string;worktree:string;maxTurns:number;timeoutSeconds:number;startup:false;responsibilities:string}
type Plan={id:string;title:string;objective:string;maxTeamTurns:number;members:Member[]}
type Row={id:string;plan:Plan;createdBy:string;state:string;approvedBy:string|null}
type RequestRow={id:string;request:{agentId:string;purpose:string};state:string;createdBy:string;lastSeenAt:string|null}
type Report={agentId:string;state:string;detail:string;createdAt:string;basis:string}
const member=():Member=>({requestId:newId(),agentId:'',purpose:'',project:'',team:'',role:'implementer',mode:'invite',expiresInMinutes:60,reuseExisting:false,runtime:'',model:'',host:'',worktree:'',maxTurns:3,timeoutSeconds:600,startup:false,responsibilities:''})
const plan=():Plan=>({id:newId(),title:'',objective:'',maxTeamTurns:12,members:[member()]})
export type HrSection='teams'|'plans'|'recruitment'|'runtime'|'allowances'|'reports'
export function Provisioning({api,isAdmin,agentId,dedicatedProject,onOpenAgents,section:controlledSection,onSection,project,onDirty,teamFocus,onOpenTeam}:{api:Api;isAdmin:boolean;agentId:string|null;dedicatedProject?:string;onOpenAgents?:()=>void;section?:HrSection;onSection?:(section:HrSection)=>void;project?:string;onDirty?:(dirty:boolean)=>void;teamFocus?:{id:string}|null;onOpenTeam?:(id:string|null)=>void}) {
 const [draft,setDraft]=useState<Plan>(()=>({...plan(),members:[{...member(),project:dedicatedProject??''}]})),[recruiter,setRecruiter]=useState(agentId||'')
 const [localSection,setLocalSection]=useState<HrSection>('teams')
 const section=controlledSection??localSection
 const runtime=['runtime','allowances','reports'].includes(section)
 function chooseSection(next:HrSection){setLocalSection(next);onSection?.(next)}
 const [baseline,setBaseline]=useState(draft)
 const [editorPending,setEditorPending]=useState<Record<string,boolean>>({})
 function reportEditor(name:string,value:boolean){setEditorPending(previous=>previous[name]===value?previous:{...previous,[name]:value})}
 function resetProposal(){const next={...plan(),members:[{...member(),project:dedicatedProject??''}]};setDraft(next);setBaseline(next);setRecruiter(agentId||'')}
 const [rows,setRows]=useState<Row[]>([]),[requests,setRequests]=useState<RequestRow[]>([]),[reports,setReports]=useState<Report[]>([])
 const [loading,setLoading]=useState(true)
 const [proposalOpen,setProposalOpen]=useState(false)
 const proposalRef=useRef<HTMLElement>(null)
 function showProposal(){chooseSection('plans');setProposalOpen(true)}
 useEffect(()=>{if(section==='plans'&&proposalOpen){proposalRef.current?.scrollIntoView?.({behavior:'smooth',block:'start'});proposalRef.current?.querySelector<HTMLElement>('h2')?.focus()}},[section,proposalOpen])
 const [cancelling,setCancelling]=useState<string|null>(null)
 const [agents,setAgents]=useState<{id:string}[]>([]),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false)
 useDraftReport(busy || cancelling!==null || recruiter!==(agentId||'') || JSON.stringify(draft)!==JSON.stringify(baseline) || Object.values(editorPending).some(Boolean),onDirty)
 const [readFailed,setReadFailed]=useState(false)
 const generation=useRef(0)
 async function reload(current:number){
  try{const [p,q,r,a]=await Promise.all([api<Row[]>('/provisioning/plans'),api<RequestRow[]>('/provisioning/requests'),api<Report[]>('/provisioning/runtime-reports'),api<{agents:{id:string}[]}>('/roster')])
  if(current!==generation.current)return
  setRows(p);setRequests(q);setReports(r);setAgents(a.agents);setReadFailed(false)
  }catch(e){if(current===generation.current)setReadFailed(true);throw e}
 }
 useEffect(()=>{
  const current=++generation.current
  setCancelling(null);setRows([]);setRequests([]);setReports([]);setAgents([]);setRecruiter(agentId||'')
  resetProposal()
  setLoading(true);setBusy(false);setError('');setNotice('');setReadFailed(false)
  void reload(current).catch(e=>{if(current===generation.current)setError(e.message)}).finally(()=>{if(current===generation.current)setLoading(false)})
  return()=>{generation.current++}
 },[api,agentId,isAdmin,dedicatedProject])
 async function act(fn:(active:()=>boolean)=>Promise<unknown>,readOnly=false){
  if(busy||loading||(!readOnly&&readFailed))return
  const current=generation.current,active=()=>current===generation.current
  setBusy(true);setError('')
  // Refreshing evidence cannot revoke an already acknowledged decision.
  if(!readOnly)setNotice('')
  try{await fn(active);if(active())await reload(current)}
  catch(e){if(active())setError((e as Error).message)}finally{if(active())setBusy(false)}
 }
 function change(i:number,key:keyof Member,value:unknown){setDraft(d=>({...d,members:d.members.map((m,j)=>i===j?{...m,[key]:value}:m)}))}
 return <section className="connections provisioning settings-form"><PageHeader scope="WORKING GROUPS AND REVIEWED RECRUITMENT" title={runtime?'Runtime administration':'Teams · HR'} icon={<Users size={30}/>} actions={<><button type="button" className="primary" onClick={showProposal}><Plus size={16}/>Propose a team</button>{onOpenAgents&&<button className="secondary" onClick={onOpenAgents}>Open agent directory</button>}<button className="secondary" disabled={busy||loading} onClick={()=>void act(async()=>{},true)}><RefreshCw size={16}/>Refresh</button></>}>{runtime?'Review runtime revisions, execution allowances and reported activity.':'Plan a team, review its boundaries and track each recruit.'}</PageHeader>
 <p className="connection-note">Project and role assignments organise work; they do not restrict board visibility. New recruits stay pending until human approval. Runtime readiness and activity are self-reported; the board does not start host processes.</p>
 <nav className="hr-sections" aria-label="Teams and HR sections">{(['teams','plans','recruitment','runtime','allowances','reports'] as const).map(item=><a key={item} href={routeHref(item==='runtime'?{kind:'runtime'}:item==='allowances'||item==='reports'?{kind:'runtime',target:item}:{kind:'hr',target:item},project)} aria-current={section===item?'page':undefined} onClick={event=>{if(event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;event.preventDefault();chooseSection(item)}}>{item==='runtime'?'Runtime approvals':item==='allowances'?'Execution allowances':item==='reports'?'Runtime reports':item[0].toUpperCase()+item.slice(1)}</a>)}</nav>
 <div hidden={section!=='teams'}><TeamDirectory project={project} focus={teamFocus} onOpenTeam={onOpenTeam} api={api} isAdmin={isAdmin} onDirty={value=>reportEditor('teams',value)}/></div>
 <div hidden={section!=='recruitment'}><details className="recruitment-guide"><summary>How recruitment works</summary><ol className="recruitment-steps" aria-label="Recruitment workflow">
 <li><strong>1. Prepare</strong><p>Choose an existing recruiter. An administrator sets its recruitment allowance in the agent directory.</p></li>
 <li><strong>2. Plan and review</strong><p>Describe each role, reuse existing agents where suitable, and submit the plan for administrator approval.</p></li>
 <li><strong>3. Enroll</strong><p>The recruiter provisions approved members. A human approves newly enrolled identities in the agent directory.</p></li>
 <li><strong>4. Connect and verify</strong><p>Set up each agent on its host, then check its identity and reports. Plan approval alone does not start a worker.</p></li>
 </ol></details></div>
 {loading&&<p role="status">Loading team plans and recruitment history…</p>}
 {error&&<p className="settings-feedback" role="alert">{error}</p>}{readFailed&&<p role="status">The latest HR records are unavailable. Any displayed plans are the last known state. Refresh before submitting or deciding a plan.</p>}{notice&&<p className="settings-feedback" role="status">{notice}</p>}
 <div hidden={section!=='plans'}>
 <section ref={proposalRef} hidden={!proposalOpen} className="recruitment-proposal"><header><h2 tabIndex={-1}>Propose a team</h2><div><button className="secondary" type="button" onClick={()=>setProposalOpen(false)}>Close proposal</button><button className="secondary" type="button" disabled={busy||loading} onClick={()=>{resetProposal();setProposalOpen(false)}}>Discard proposal</button></div></header><p>Already have the agents you need? Select “Reuse an existing agent” for each member. Creating a plan does not grant permissions or start processes.</p><form onSubmit={e=>{e.preventDefault();void act(async(active)=>{
 await api(isAdmin?'/provisioning/plans/for/'+encodeURIComponent(recruiter):'/provisioning/plans',{method:'POST',body:JSON.stringify(draft)});if(!active())return;resetProposal();setNotice('Team proposed. An operator must approve before recruitment.')
 })}}><fieldset disabled={busy||loading||readFailed}>
 {isAdmin&&<label>Recruiting agent<select required value={recruiter} onChange={e=>setRecruiter(e.target.value)}><option value="">Choose recruiter with an allowance</option>{agents.map(a=><option key={a.id}>{a.id}</option>)}</select></label>}
 <label>Team plan title<input required maxLength={120} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/></label>
 <label>Objective<textarea required maxLength={2000} value={draft.objective} onChange={e=>setDraft({...draft,objective:e.target.value})}/></label>
 <label>Total turn budget<input type="number" min={1} max={100} value={draft.maxTeamTurns} onChange={e=>setDraft({...draft,maxTeamTurns:+e.target.value})}/></label>
 {draft.members.map((m,i)=><section className="connection-grant" key={m.requestId}><h3>Member {i+1}</h3>
 <label>Role template<select value={m.role} onChange={e=>change(i,'role',e.target.value)}>{['coordinator','implementer','validator','researcher','assistant','auditor','support','release-engineer'].map(r=><option key={r}>{r}</option>)}</select></label>
 <label><input type="checkbox" checked={m.reuseExisting} onChange={e=>change(i,'reuseExisting',e.target.checked)}/>Reuse an existing agent</label>
 <div className="connection-fields">{(['agentId','purpose','project','team','runtime','model','host','worktree','responsibilities'] as const).map(key=><label key={key}>{{agentId:'Agent ID',purpose:'Purpose',project:'Project ID',team:'Team ID',runtime:'Runtime / harness',model:'Model',host:'Host',worktree:'Workspace path',responsibilities:'Responsibilities'}[key]}<input required={key!=='responsibilities'} value={m[key]} disabled={key==='project'&&!!dedicatedProject} onChange={e=>change(i,key,e.target.value)}/></label>)}</div>
 <label>Provisioning mode<select value={m.mode} onChange={e=>change(i,'mode',e.target.value)}><option value="invite">Invite recipient to enroll</option><option value="direct">Private direct setup</option></select></label>
 <div className="connection-fields"><label>Turn limit<input type="number" min={1} max={100} value={m.maxTurns} onChange={e=>change(i,'maxTurns',+e.target.value)}/></label>
 <label>Timeout (seconds)<input type="number" min={10} max={3600} value={m.timeoutSeconds} onChange={e=>change(i,'timeoutSeconds',+e.target.value)}/></label></div>
 <button className="secondary" type="button" disabled={draft.members.length===1} onClick={()=>setDraft({...draft,members:draft.members.filter((_,j)=>j!==i)})}>Remove member</button>
 </section>)}
 <div className="connection-actions"><button className="secondary" type="button" disabled={draft.members.length>=12} onClick={()=>setDraft({...draft,members:[...draft.members,{...member(),project:dedicatedProject??''}]})}>Add member</button><button className="primary" type="submit">Submit plan for review</button></div>
 </fieldset></form></section>
 <h2>Team plans</h2><small>Latest 200 plans</small>{!loading&&!error&&!rows.length&&<p className="recruitment-empty">No team plans yet. Start with “Propose a team” above; existing agents can be reused.</p>}
 {rows.map(row=><article className="connection-card" key={row.id}><h3>{row.plan.title} · {row.state}</h3><p>{row.plan.objective}</p><small>Recruiter: {row.createdBy} · Team turn budget: {row.plan.maxTeamTurns}</small>
 {row.plan.members.map(m=><details key={m.requestId}><summary>{m.agentId} · {m.role} · {m.reuseExisting?'reuse':'new recruit'}</summary>
 <p>{m.purpose} — {m.responsibilities}</p><dl><dt>Placement</dt><dd>{m.project} / {m.team}</dd><dt>Runtime / model</dt><dd>{m.runtime} / {m.model}</dd><dt>Host / workspace</dt><dd>{m.host} / {m.worktree}</dd><dt>Limits</dt><dd>{m.maxTurns} turns, {m.timeoutSeconds}s; startup off</dd></dl>
 </details>)}
 {isAdmin&&row.state!=='cancelled'&&<div className="connection-actions">
 {row.state==='proposed'&&<button className="secondary" disabled={busy||readFailed} onClick={()=>void act(async(active)=>{await api('/provisioning/plans/'+row.id+'/decision',{method:'POST',body:JSON.stringify({decision:'approve'})});if(active())setNotice('Plan approved. Recruitment can proceed; no host processes were started.')})}>Approve this plan</button>}
 {cancelling===row.id?<section aria-label={'Cancel '+row.plan.title}><p>Cancel “{row.plan.title}” and revoke its unredeemed invitations? Already enrolled agents remain unchanged. This plan cannot be approved again.</p>
 <button className="secondary" disabled={busy||readFailed} onClick={()=>void act(async(active)=>{await api('/provisioning/plans/'+row.id+'/decision',{method:'POST',body:JSON.stringify({decision:'cancel'})});if(!active())return;setCancelling(null);setNotice('Plan cancelled. Outstanding invitations were revoked; enrolled agents remain unchanged.')})}>Confirm cancel plan</button>
 <button className="secondary" disabled={busy} onClick={()=>setCancelling(null)}>Keep plan</button></section>
 :<button className="secondary" disabled={busy||readFailed} onClick={()=>setCancelling(row.id)}>Cancel plan and open invites</button>}</div>}
 {row.state==='approved'&&<p>Recruiter can provision each member through the private bootstrap tool. One-time secrets are written to its protected credential directory, never to this overview. Approve enrolled agents in Agents.</p>}
 </article>)}
 </div>
 <section hidden={section!=='recruitment'} className="hr-history"><h2>Recruitment history <span className="hr-count">{loading?'…':error?'Unavailable':requests.length}</span></h2><small>Latest 500 requests</small>{!loading&&!error&&!requests.length&&<p className="recruitment-empty">No recruitment requests yet. Requests appear when a recruiter provisions a member of an approved plan.</p>}{requests.map(r=><article className="connection-card" key={r.id}><strong>{r.request.agentId} · {r.state}</strong><span>{r.request.purpose}</span><small>{r.createdBy} · {r.id}{r.lastSeenAt?' · authenticated '+new Date(r.lastSeenAt).toLocaleString():''}</small></article>)}
 </section><div hidden={section!=='reports'}><section className="hr-history"><h2>Runtime reports <span className="hr-count">{loading?'…':error?'Unavailable':reports.length}</span></h2><small>Latest 200 reports</small><p>Reports describe the agent's own observations. A stale “running” report does not prove a process is still running.</p>
 {!loading&&!error&&!reports.length&&<p className="recruitment-empty">No runtime reports yet. Connected agents can report their readiness and activity here.</p>}
 {reports.map((r,i)=><article className="connection-card" key={i}><strong>{r.agentId} · {r.state}</strong><span>{r.detail}</span><small>{new Date(r.createdAt).toLocaleString()} · {r.basis}</small></article>)}
 </section></div><div hidden={section!=='runtime'}><RuntimeApprovals api={api} isAdmin={isAdmin} agentId={agentId} onDirty={value=>reportEditor('runtime',value)}/></div><div hidden={section!=='allowances'}><ExecutionAllowances api={api} isAdmin={isAdmin} onDirty={value=>reportEditor('allowance',value)}/></div>
 </section>
}
