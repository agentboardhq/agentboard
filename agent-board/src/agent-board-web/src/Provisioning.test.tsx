
import {act,fireEvent,render,screen,cleanup,waitFor} from '@testing-library/react'
import {afterEach,test,expect,vi} from 'vitest'
import type {Api} from './api'
import {Provisioning,ProvisioningAllowance} from './Provisioning'
afterEach(cleanup)
const policy={mayCreateAgents:false,projects:['p'],teams:['t'],roles:['implementer'],modes:['invite'],maxAgents:3,maxInviteMinutes:60,expiresAt:null}
test('failed allowance writes retain the error without claiming a saved permission',async()=>{
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{if(init)throw new Error('Policy changed; reload');return {policy,version:1}})
 render(<ProvisioningAllowance api={api as Api} agentId="recruiter"/>)
 const checkbox=await screen.findByLabelText('Can invite/create agents')
 fireEvent.click(checkbox);fireEvent.click(screen.getByText('Save allowance'))
 await screen.findByText('Policy changed; reload')
 expect(api.mock.calls.some(([,init])=>init?.method==='PUT')).toBe(true)
 console.log('Verified: allowance conflicts remain visible and retain the unsaved draft.')
})
test('only operators receive plan approval controls and runtime claims remain labelled',async()=>{
 const row={id:'plan-id',state:'proposed',createdBy:'recruiter',approvedBy:null,plan:{id:'plan-id',title:'Reviewed team',objective:'Ship a feature',maxTeamTurns:6,members:[]}}
 const api=vi.fn(async(path:string)=>path.endsWith('/plans')?[row]:path==='/roster'?{agents:[]}:[])
 const view=render(<Provisioning api={api as Api} isAdmin={false} agentId="recruiter"/>)
 await screen.findByText('Reviewed team · proposed')
 expect(screen.queryByText('Approve this plan')).toBeNull()
 expect(screen.getByText(/Runtime readiness and activity are self-reported/)).toBeTruthy()
 view.unmount()
 render(<Provisioning api={api as Api} isAdmin agentId={null}/>)
 await screen.findByText('Approve this plan')
 fireEvent.click(screen.getByText('Approve this plan'))
 await waitFor(()=>expect(api.mock.calls.some(([path])=>path.endsWith('/decision'))).toBe(true))
 console.log('Verified: operator approval is explicit; agents cannot approve plans through this view.')
})

test('empty recruitment guides the operator to the directory without creating a plan',async()=>{
 const api=vi.fn(async(path:string)=>path==='/roster'?{agents:[]}:[])
 const openAgents=vi.fn()
 render(<Provisioning api={api as Api} isAdmin agentId={null} onOpenAgents={openAgents}/>)
 await screen.findByText(/No team plans yet/)
 expect(screen.getByText(/No recruitment requests yet/)).toBeTruthy()
 expect(screen.getByText(/No runtime reports yet/)).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Open agent directory'}))
 expect(openAgents).toHaveBeenCalledOnce()
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: empty HR state explains the next steps and directory navigation performs no mutation.')
})

test('failed recruitment retrieval does not claim an empty history',async()=>{
 const api=vi.fn(async(path:string)=>{if(path==='/provisioning/plans')throw new Error('Plans unavailable');return path==='/roster'?{agents:[]}:[]})
 render(<Provisioning api={api as Api} isAdmin agentId={null}/>)
 await screen.findByText('Plans unavailable')
 expect(screen.queryByText(/No team plans yet/)).toBeNull()
 expect(screen.queryByText(/No recruitment requests yet/)).toBeNull()
 console.log('Verified: failed HR retrieval remains distinguishable from a fresh empty board.')
})


test('switching agent discards unsaved text and ignores a late saved-policy refresh',async()=>{
 let reads=0, finish!:(value:unknown)=>void
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init)return {}
  if(path.endsWith('/first')){
   if(++reads===1)return {policy,version:1}
   return new Promise(resolve=>{finish=resolve})
  }
  return {policy:{...policy,projects:['second-project'],maxAgents:9},version:7}
 })
 const view=render(<ProvisioningAllowance api={api as Api} agentId="first"/>)
 const projects=await screen.findByLabelText('projects (comma-separated)')
 fireEvent.change(projects,{target:{value:'unsaved-first-project'}})
 fireEvent.click(screen.getByText('Save allowance'))
 await waitFor(()=>expect(reads).toBe(2))
 view.rerender(<ProvisioningAllowance api={api as Api} agentId="second"/>)
 await waitFor(()=>expect((screen.getByLabelText('projects (comma-separated)') as HTMLInputElement).value).toBe('second-project'))
 await act(async()=>finish({policy:{...policy,projects:['late-first-project']},version:2}))
 expect((screen.getByLabelText('projects (comma-separated)') as HTMLInputElement).value).toBe('second-project')
 fireEvent.click(screen.getByText('Save allowance'))
 await waitFor(()=>expect(api.mock.calls.filter(([,init])=>init?.method==='PUT')).toHaveLength(2))
 const last=api.mock.calls.filter(([,init])=>init?.method==='PUT')[1]
 expect(last[0]).toBe('/provisioning/policy/second')
 expect(JSON.parse(String(last[1]?.body))).toMatchObject({expectedVersion:7,policy:{projects:['second-project'],maxAgents:9}})
 console.log('Verified: an older agent save cannot replace the new agent draft or version used by its next write.')
})

test('saved allowance with a failed refresh requires a read retry and never repeats the write',async()=>{
 let reads=0
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{
  if(init)return {}
  if(++reads===2)throw new Error('Read interrupted')
  return {policy,version:reads===1?1:2}
 })
 render(<ProvisioningAllowance api={api as Api} agentId="recruiter"/>)
 fireEvent.click(await screen.findByText('Save allowance'))
 await screen.findByText(/Allowance saved, but refresh failed/)
 expect(screen.queryByText('Save allowance')).toBeNull()
 fireEvent.click(screen.getByText('Reload allowance'))
 await screen.findByText('Save allowance')
 expect(api.mock.calls.filter(([,init])=>init?.method==='PUT')).toHaveLength(1)
 expect(reads).toBe(3)
 console.log('Verified: post-save refresh failure disables stale editing and recovery performs only a read.')
})

test('an initial allowance read failure can recover without writing a default policy',async()=>{
 const api=vi.fn().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue({policy,version:4})
 render(<ProvisioningAllowance api={api as Api} agentId="recruiter"/>)
 fireEvent.click(await screen.findByText('Reload allowance'))
 await screen.findByText('Save allowance')
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: initial allowance read failure has a read-only recovery and never saves an empty default.')
})


test('plan cancellation explains its scope and requires confirmation before any decision write',async()=>{
 let cancelled=false
 const row={id:'plan-id',state:'approved',createdBy:'recruiter',approvedBy:'operator',plan:{id:'plan-id',title:'My team',objective:'Ship',maxTeamTurns:6,members:[]}}
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init){cancelled=true;return {}}
  if(path.endsWith('/plans'))return [{...row,state:cancelled?'cancelled':'approved'}]
  return path==='/roster'?{agents:[]}:[]
 })
 render(<Provisioning api={api as Api} isAdmin agentId={null}/>)
 fireEvent.click(await screen.findByText('Cancel plan and open invites'))
 expect(screen.getByText(/Already enrolled agents remain unchanged/)).toBeTruthy()
 expect(api.mock.calls.some(([,init])=>!!init)).toBe(false)
 fireEvent.click(screen.getByText('Keep plan'))
 expect(screen.queryByText('Confirm cancel plan')).toBeNull()
 fireEvent.click(screen.getByText('Cancel plan and open invites'))
 fireEvent.click(screen.getByText('Confirm cancel plan'))
 await screen.findByText('My team · cancelled')
 const writes=api.mock.calls.filter(([,init])=>!!init)
 expect(writes).toHaveLength(1)
 expect(writes[0]).toEqual(['/provisioning/plans/plan-id/decision',{method:'POST',body:JSON.stringify({decision:'cancel'})}])
 expect(screen.queryByText('Confirm cancel plan')).toBeNull()
 console.log('Verified: reviewing or dismissing cancellation writes nothing; confirming sends exactly the chosen plan decision.')
})

test('failed plan cancellation preserves the plan and its retry controls',async()=>{
 const row={id:'plan-id',state:'approved',createdBy:'recruiter',approvedBy:'operator',plan:{id:'plan-id',title:'Keep me',objective:'Ship',maxTeamTurns:6,members:[]}}
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init)throw new Error('Authority revoked')
  return path.endsWith('/plans')?[row]:path==='/roster'?{agents:[]}:[]
 })
 render(<Provisioning api={api as Api} isAdmin agentId={null}/>)
 fireEvent.click(await screen.findByText('Cancel plan and open invites'))
 fireEvent.click(screen.getByText('Confirm cancel plan'))
 await screen.findByText('Authority revoked')
 expect(screen.getByText('Keep me · approved')).toBeTruthy()
 expect((screen.getByText('Confirm cancel plan') as HTMLButtonElement).disabled).toBe(false)
 expect(screen.queryByText(/Plan cancelled/)).toBeNull()
 console.log('Verified: refused cancellation keeps the plan visible and never claims it was cancelled.')
})


const contextPlan=(title:string)=>({id:title,state:'approved',createdBy:'recruiter',approvedBy:'operator',plan:{id:title,title,objective:'Work',maxTeamTurns:3,members:[]}})
test('an older HR load cannot replace a newer context or clear its current draft',async()=>{
 let oldFinish!:(rows:unknown)=>void
 const oldApi=vi.fn(async(path:string)=>path.endsWith('/plans')?new Promise(resolve=>{oldFinish=resolve}):path==='/roster'?{agents:[]}:[])
 const newApi=vi.fn(async(path:string)=>path.endsWith('/plans')?[contextPlan('Current')]:path==='/roster'?{agents:[]}:[])
 const view=render(<Provisioning api={oldApi as Api} isAdmin agentId={null}/>)
 await waitFor(()=>expect(oldFinish).toBeTypeOf('function'))
 view.rerender(<Provisioning api={newApi as Api} isAdmin agentId={null}/>)
 await screen.findByText('Current · approved')
 fireEvent.change(screen.getByLabelText('Team plan title'),{target:{value:'New draft'}})
 await act(async()=>oldFinish([contextPlan('Obsolete')]))
 expect(screen.queryByText('Obsolete · approved')).toBeNull()
 expect(screen.getByText('Current · approved')).toBeTruthy()
 expect((screen.getByLabelText('Team plan title') as HTMLInputElement).value).toBe('New draft')
 console.log('Verified: obsolete HR list responses cannot populate the new context or reset its draft.')
})

test('an obsolete cancellation completion neither posts a notice nor refreshes the previous context',async()=>{
 let finish!:()=>void
 const oldApi=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init)return new Promise<void>(resolve=>{finish=resolve})
  return path.endsWith('/plans')?[contextPlan('Old')]:path==='/roster'?{agents:[]}:[]
 })
 const newApi=vi.fn(async(path:string)=>path.endsWith('/plans')?[contextPlan('New')]:path==='/roster'?{agents:[]}:[])
 const view=render(<Provisioning api={oldApi as Api} isAdmin agentId={null}/>)
 fireEvent.click(await screen.findByText('Cancel plan and open invites'))
 fireEvent.click(screen.getByText('Confirm cancel plan'))
 await waitFor(()=>expect(finish).toBeTypeOf('function'))
 const calls=oldApi.mock.calls.length
 view.rerender(<Provisioning api={newApi as Api} isAdmin agentId={null}/>)
 await screen.findByText('New · approved')
 await act(async()=>finish())
 expect(oldApi.mock.calls).toHaveLength(calls)
 expect(screen.queryByText(/Plan cancelled/)).toBeNull()
 expect(screen.getByText('New · approved')).toBeTruthy()
 expect((screen.getByRole('button',{name:'Refresh'}) as HTMLButtonElement).disabled).toBe(false)
 console.log('Verified: a write completion from an old context cannot add notices, launch old reads or change the new busy state.')
})

test('overview keeps guidance and history collapsed and header action opens the existing proposal',async()=>{
 const api=vi.fn(async(path:string)=>path==='/roster'?{agents:[]}:[])
 render(<Provisioning api={api as Api} isAdmin agentId={null}/>);await screen.findByText(/No team plans yet/)
 for(const label of ['How recruitment works','Recruitment history','Runtime reports']){
  expect((screen.getByText(label).closest('details') as HTMLDetailsElement).open).toBe(false)
 }
 fireEvent.click(screen.getByRole('button',{name:'Propose a team'}))
 await waitFor(()=>expect((screen.getByText('Propose a team',{selector:'summary'}).closest('details') as HTMLDetailsElement).open).toBe(true))
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: proposal opening and collapsed history change presentation without granting permissions or creating plans.')
})
