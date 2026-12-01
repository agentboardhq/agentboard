import { useEffect, useState } from 'react'
import type { Api } from './api'
import { usageFresh, validUsageWindow, type WorkerUsage } from './CodexWorkerUsage'
import { useDismissDetails } from './useDismiss'
import './WorkerAllowanceBar.css'

export function allowanceLabel(report:WorkerUsage,now:number) {
  const s=report.snapshot
  if(!s) return 'No report'
  if(!usageFresh(report,now)) return 'Stale'
  if(s.status==='signed-out') return 'Signed out'
  if(s.status!=='available') return 'Unavailable'
  if(!s.windows.length||s.windows.some(w=>!validUsageWindow(w))) return 'Unknown'
  if(s.windows.some(w=>w.resetsAt!==null&&(!Number.isFinite(Date.parse(w.resetsAt))||Date.parse(w.resetsAt)<=now))) return 'Refresh needed'
  return `${Math.round(Math.min(...s.windows.map(w=>100-w.usedPercent)))}% remaining`
}
type HostReport = {agentId:string; snapshot:{status:string; observedAt:string; harness:string; taskId:number|null}|null; receivedAt:string|null; stale:boolean}
type Worker = {agentId:string; usage?:WorkerUsage; host?:HostReport}
export function workerStatusLabel(report:HostReport|undefined,now:number) {
  const s=report?.snapshot, observed=Date.parse(s?.observedAt||''), received=Date.parse(report?.receivedAt||'')
  if(!s||report?.stale||!Number.isFinite(observed)||!Number.isFinite(received)||observed>now||received>now||now-observed>300000||now-received>300000) return 'Status unknown'
  return ({listening:'Listening',working:'Working','awaiting-input':'Needs attention',stopped:'Stopped',failed:'Failed'} as Record<string,string>)[s.status]||'Status unknown'
}
export function WorkerAllowanceBar({api}:{api:Api}) {
  const menu = useDismissDetails()
  const [workers,setWorkers]=useState<Worker[]>([]),[error,setError]=useState(false),[busy,setBusy]=useState(true)
  const [now,setNow]=useState(Date.now()),[selected,setSelected]=useState(''),[refresh,setRefresh]=useState(0)
  useEffect(()=>{
    let active=true,pending=false
    async function read() {
      if(pending) return
      pending=true
      try {
        const agents=await api<{id:string}[]>('/agents')
        const rows:Worker[]=[]
        let failed=false
        // Keep both telemetry sources independent: local workers need no account quota,
        // and a failed quota read must not conceal their lifecycle report.
        for(let start=0;start<agents.length&&active;start+=4) {
          const batch=await Promise.all(agents.slice(start,start+4).map(async a=>{
            const row:Worker={agentId:a.id}
            const result=await Promise.allSettled([
              api<WorkerUsage>('/agents/'+encodeURIComponent(a.id)+'/worker-usage'),
              api<HostReport>('/agents/'+encodeURIComponent(a.id)+'/worker-status')])
            const [usage,host]=result
            if(usage.status==='fulfilled'&&usage.value.agentId===a.id) row.usage=usage.value
            else failed=true
            if(host.status==='fulfilled'&&host.value.agentId===a.id) row.host=host.value
            else failed=true
            return row
          }))
          rows.push(...batch.filter(r=>r.usage?.snapshot||r.host?.snapshot))
        }
        if(active) {setWorkers(rows);setError(failed);setNow(Date.now())}
      } catch {if(active) {setWorkers([]);setError(true)}}
      finally {pending=false;if(active)setBusy(false)}
    }
    void read()
    const timer=setInterval(()=>{if(active)setNow(Date.now());if(!document.hidden)void read()},15000)
    return ()=>{active=false;clearInterval(timer)}
  },[api,refresh])
  const current=workers.find(r=>r.agentId===selected)||workers[0]
  const activeCount=workers.filter(r=>['Listening','Working','Needs attention'].includes(workerStatusLabel(r.host,now))).length
  const account=(r:Worker)=>r.usage?.snapshot?.maskedEmail
  const label=(r:Worker)=>`${workerStatusLabel(r.host,now)}${r.usage?.snapshot?' · '+allowanceLabel(r.usage,now):''}`
  return <details className="worker-allowance-bar" ref={menu}>
    <summary aria-label="Worker agents">{current?`${current.agentId}${account(current)?` (${account(current)})`:''}: ${label(current)}`:busy?'Workers…':error?'Worker overview unavailable':'Workers: no reports'}{workers.length>1?` · ${activeCount}/${workers.length} active`:''}{error&&current?' · incomplete':''}</summary>
    <div className="worker-allowance-popover">
      <strong>Worker agents</strong>
      <p>Reported host status and account allowance. Stale reports do not prove a worker is running.</p>
      <button type="button" onClick={()=>{setBusy(true);setRefresh(v=>v+1)}} disabled={busy}>Refresh overview</button>
      {error&&<p role="alert">Some reports could not be read. Missing status or allowance is unknown.</p>}
      {!busy&&!workers.length&&!error&&<p>No worker host reports yet.</p>}
      {workers.map(r=><section key={r.agentId}>
        <button type="button" aria-pressed={current?.agentId===r.agentId} onClick={()=>setSelected(r.agentId)}>{r.agentId}</button>
        <strong> · {workerStatusLabel(r.host,now)}</strong>
        {account(r)&&<p>Account: {account(r)}</p>}
        {r.host?.snapshot&&<p>{r.host.snapshot.harness==='antigravity'?'Local Gemma / Antigravity':r.host.snapshot.harness}{r.host.snapshot.taskId?<> · <a href={'#task/'+r.host.snapshot.taskId}>Task #{r.host.snapshot.taskId}</a></>:null}</p>}
        {r.host?.snapshot?.harness==='antigravity'?<p>Local inference · no provider account allowance</p>:r.usage?.snapshot?<>
          <p>Account allowance: {allowanceLabel(r.usage,now)}</p>
          <ul>{r.usage.snapshot.windows.map(w=><li key={w.limitId+':'+w.windowDurationMins}>
            {w.limitId} · {w.windowDurationMins} min: {Number.isFinite(w.usedPercent)?Math.max(0,Math.min(100,100-w.usedPercent))+'% at last report':'unknown'}
            <br/>Reset: {w.resetsAt&&Number.isFinite(Date.parse(w.resetsAt))?new Date(w.resetsAt).toLocaleString():'Not reported'}
          </li>)}</ul>
        </>:<p>No account allowance report</p>}
        <small>Host reported: {r.host?.snapshot?.observedAt&&Number.isFinite(Date.parse(r.host.snapshot.observedAt))?new Date(r.host.snapshot.observedAt).toLocaleString():'Unknown'}</small>
      </section>)}
      <p>Updates every 15 seconds while visible. Reports do not start workers or refresh provider accounts. Workers sharing an account share its allowance; percentages are not added together.</p>
    </div>
  </details>
}
