import { cleanup,fireEvent,render,screen } from '@testing-library/react'
import { afterEach,expect,test,vi } from 'vitest'
import { allowanceLabel,workerStatusLabel,WorkerAllowanceBar } from './WorkerAllowanceBar'
import type { WorkerUsage } from './CodexWorkerUsage'
import type { Api } from './api'
afterEach(cleanup)
test('allowance dismissal preserves selection and restores focus without writes',async()=>{
 const api=vi.fn(async(path:string)=>path==='/agents'?[{id:'one'}]:path.endsWith('/worker-status')?host():report())
 const {container}=render(<WorkerAllowanceBar api={api as Api}/>)
 const summary=await screen.findByText('one: Listening · 80% remaining')
 const menu=container.querySelector('details')!
 fireEvent.click(summary)
 const select=screen.getByRole('button',{name:'one'})
 fireEvent.pointerDown(select)
 fireEvent.click(select)
 expect(menu.open).toBe(true)
 select.focus()
 fireEvent.keyDown(select,{key:'Escape'})
 expect(menu.open).toBe(false)
 expect(document.activeElement).toBe(summary)
 fireEvent.click(summary)
 fireEvent.pointerDown(document.body)
 expect(menu.open).toBe(false)
 expect(api.mock.calls.every(c=>c.length===1)).toBe(true)
 console.log('Verified: allowance dismissal preserves selection, restores Escape focus, and performs no writes.')
})
function report(id='one',used=20):WorkerUsage {return {schemaVersion:1,agentId:id,stale:false,staleAfterSeconds:300,source:'host',receivedAt:new Date().toISOString(),snapshot:{schemaVersion:1,status:'available',observedAt:new Date().toISOString(),windows:[{limitId:'weekly',windowDurationMins:10080,usedPercent:used,resetsAt:new Date(Date.now()+3600000).toISOString()}]}}}
test('header never treats stale, future, reset or missing allowance as current capacity',()=>{
 const r=report(),now=Date.now()
 expect(allowanceLabel(r,now)).toBe('80% remaining')
 expect(allowanceLabel({...r,stale:true},now)).toBe('Stale')
 expect(allowanceLabel({...r,receivedAt:new Date(now+100000).toISOString()},now)).toBe('Stale')
 r.snapshot!.windows[0].resetsAt=new Date(now-1000).toISOString()
 expect(allowanceLabel(r,now)).toBe('Refresh needed')
 r.snapshot!.windows=[]
 expect(allowanceLabel(r,now)).toBe('Unknown')
 console.log('Verified: freshness and reset boundaries cannot imply available capacity.')
})
test('multiple workers expand and select independently without writes or adding allowances',async()=>{
 const api=vi.fn(async(path:string)=>path==='/agents'?[{id:'one'},{id:'two'}]:path.endsWith('/worker-status')?host(path.includes('/two/')?'two':'one'):report(path.includes('/two/')?'two':'one',path.includes('/two/')?60:20))
 render(<WorkerAllowanceBar api={api as Api}/>)
 await screen.findByText('one: Listening · 80% remaining · 2/2 active')
 fireEvent.click(screen.getByText('one: Listening · 80% remaining · 2/2 active'))
 fireEvent.click(screen.getByRole('button',{name:'two'}))
 expect(screen.getByText('two: Listening · 40% remaining · 2/2 active')).toBeTruthy()
 expect(api.mock.calls.every(c=>c.length===1)).toBe(true)
 console.log('Verified: multiple accounts are selectable and never summed; header performs reads only.')
})
test('identity mismatch cannot show another workers allowance',async()=>{
 const api=vi.fn(async(path:string)=>path==='/agents'?[{id:'one'}]:path.endsWith('/worker-status')?host():report('other'))
 render(<WorkerAllowanceBar api={api as Api}/>)
 await screen.findByText('one: Listening '+String.fromCharCode(183)+' incomplete')
 expect(screen.queryByText(/80%/)).toBeNull()
 console.log('Verified: mismatched report identity is unavailable, not another workers quota.')
})

test('masked account labels distinguish workers in the menu and header',async()=>{
 const r=report();r.snapshot!.maskedEmail='lu***@gmail.com'
 const api=vi.fn(async(path:string)=>path==='/agents'?[{id:'one'}]:path.endsWith('/worker-status')?host():r)
 render(<WorkerAllowanceBar api={api as Api}/>)
 expect(await screen.findByText('one (lu***@gmail.com): Listening · 80% remaining')).toBeTruthy()
 console.log('Verified: masked email is shown beside the worker without requiring a full address.')
})

function host(id='one',status='listening',harness='codex') {return {agentId:id,stale:false,receivedAt:new Date().toISOString(),snapshot:{status,harness,observedAt:new Date().toISOString(),taskId:null}}}
test('local workers appear without quota and stale hosts never count as running',async()=>{
 const api=vi.fn(async(path:string)=>path==='/agents'?[{id:'gemma'}]:path.endsWith('/worker-status')?host('gemma','working','antigravity'):{...report('gemma'),snapshot:null})
 render(<WorkerAllowanceBar api={api as Api}/> )
 const summary=await screen.findByText('gemma: Working');fireEvent.click(summary)
 expect(screen.getByText('Local inference · no provider account allowance')).toBeTruthy()
 expect(screen.queryByText(/80%/)).toBeNull()
 expect(workerStatusLabel({...host(),stale:true},Date.now())).toBe('Status unknown')
 expect(workerStatusLabel({...host(),receivedAt:new Date(Date.now()+60000).toISOString()},Date.now())).toBe('Status unknown')
 console.log('Verified: local workers need no quota report and stale/future lifecycle reports never imply running.')
})
test('quota failures retain a local worker lifecycle report',async()=>{
 const api=vi.fn(async(path:string)=>{if(path==='/agents')return [{id:'gemma'}];if(path.endsWith('/worker-status'))return host('gemma','listening','antigravity');throw Error('quota unavailable')})
 render(<WorkerAllowanceBar api={api as Api}/>)
 expect(await screen.findByText('gemma: Listening · incomplete')).toBeTruthy()
 console.log('Verified: one unavailable telemetry source cannot hide a worker reported by the other.')
})
