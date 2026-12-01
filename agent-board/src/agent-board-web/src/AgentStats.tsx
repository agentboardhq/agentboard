import {ArrowLeft,ChartNoAxesColumn} from 'lucide-react'
import type {BoardTask,Message} from './api'
import type {AgentActivity,Scan} from './observed'
import './AgentStats.css'
export function AgentStats({agent,messages,tasks,scan,onBack,onOpenTask}:{agent:AgentActivity;messages:Message[];tasks:BoardTask[];scan:Scan;onBack:()=>void;onOpenTask:(id:number)=>void}) {
 const mine=messages.filter(m=>m.sender===agent.id)
 const created=tasks.filter(t=>t.createdBy===agent.id)
 const completed=tasks.filter(t=>t.state==='done'&&t.closedBy===agent.id)
 const related=tasks.filter(t=>t.createdBy===agent.id||t.assignee===agent.id||t.closedBy===agent.id)
 const counts=new Map<string,number>();for(const m of mine)counts.set(m.kind,(counts.get(m.kind)??0)+1)
 const peak=Math.max(1,...counts.values())
 return <section className="agent-stats">
 <button className="secondary" onClick={onBack}><ArrowLeft size={16}/>Back to agents</button>
 <header><h1><ChartNoAxesColumn size={28}/> {agent.id} · Statistics</h1><p>Recorded activity from the currently loaded agent overview. Token use and task leases do not prove a worker is running.</p></header>
 <p className="agent-stats-scope">Messages: {scan.messages} scanned {scan.complete?'(complete loaded scope)':`(bounded history${scan.oldestAt ? '; since '+new Date(scan.oldestAt).toLocaleString() : ''})`}. Task totals use loaded task records, not message dates. Attribution follows recorded sender/actor labels; legacy labels may not be verified identities.</p>
 <div className="agent-stats-tiles">{[['Messages observed',mine.length],['Tasks created',created.length],['Tasks closed as done',completed.length],['Current leases',agent.held.length],['Lapsed leases',agent.lapsed.length]].map(([label,value])=><article key={label}><span>{label}</span><strong>{value}</strong></article>)}</div>
 <div className="agent-stats-grid"><section><h2>Message activity by type</h2>{counts.size?[...counts].map(([kind,count])=><div className="agent-stat-bar" key={kind}><span>{kind}</span><meter min={0} max={peak} value={count} aria-label={kind+' messages'}/><strong>{count}</strong></div>):<p>No messages from this agent in the scanned history.</p>}</section>
 <section><h2>Identity and observations</h2><dl><dt>Last recorded write</dt><dd>{agent.lastWriteAt?new Date(agent.lastWriteAt).toLocaleString():'Not observed'}</dd><dt>Token last used</dt><dd>{agent.roster?.lastSeenAt?new Date(agent.roster.lastSeenAt).toLocaleString():'Not recorded'}</dd><dt>Model / harness (self-reported)</dt><dd>{agent.declared?.model??'Unknown'} / {agent.declared?.harness??'Unknown'}</dd></dl><p>Runtime, total model tokens and billing are not measured by these activity records. Missing usage is unknown, not zero.</p></section></div>
 <section><h2>Related tasks</h2><p>Created, currently assigned, or closed by this agent. Completed means the task is marked done, not independently accepted.</p>{related.length?<ul>{related.slice(0,100).map(t=><li key={t.id}><button className="linklike" onClick={()=>onOpenTask(t.id)}>#{t.id} {t.title}</button> <span>· {t.state}</span></li>)}</ul>:<p>No related tasks in the loaded records.</p>}{related.length>100&&<p>Showing 100 of {related.length} related tasks.</p>}</section>
 </section>
}
