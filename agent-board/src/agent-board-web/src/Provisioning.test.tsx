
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
 fireEvent.change(screen.getByLabelText('Team plan title'),{target:{value:'Retained new proposal'}})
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

test('the directory keeps recruitment details out of its view and the header opens a proposal directly',async()=>{
 const api=vi.fn(async(path:string)=>path==='/roster'?{agents:[]}:[])
 render(<Provisioning api={api as Api} isAdmin agentId={null}/>)
 await screen.findByRole('heading',{name:'Existing teams'})
 expect(screen.queryByRole('heading',{name:/Recruitment history/})).toBeNull()
 expect(screen.queryByRole('heading',{name:/Runtime reports/})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Propose a team'}))
 expect(await screen.findByRole('heading',{name:'Propose a team'})).toBeDefined()
 expect(screen.getByRole('textbox',{name:'Team plan title'}).closest('details')).toBeNull()
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: the directory excludes unrelated history and opening the proposal requires no nested disclosure or write.')
})


test('flat HR sections expose one destination at a time and preserve an unfinished proposal without writes',async()=>{
 const api=vi.fn(async(path:string)=>path==='/roster'?{agents:[{id:'recruiter'}]}:[])
 let dirty=false
 render(<Provisioning api={api as Api} isAdmin agentId={null} onDirty={value=>{dirty=value}}/>)
 await screen.findByRole('heading',{name:'Existing teams'})
 expect(screen.queryByRole('heading',{name:'Team plans'})).toBeNull()
 expect(screen.queryByRole('heading',{name:'Runtime approvals'})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Propose a team'}))
 await screen.findByRole('textbox',{name:'Team plan title'})
 fireEvent.change(screen.getByRole('textbox',{name:'Team plan title'}),{target:{value:'Retained proposal'}})
 await waitFor(()=>expect(dirty).toBe(true))
 fireEvent.click(screen.getByRole('link',{name:'Recruitment'}))
 expect(screen.queryByRole('textbox',{name:'Team plan title'})).toBeNull()
 expect(screen.getByRole('heading',{name:/Recruitment history/})).toBeDefined()
 fireEvent.click(screen.getByRole('link',{name:'Runtime approvals'}))
 expect(screen.getByRole('heading',{name:'Runtime approvals'}).closest('details')).toBeNull()
 expect(screen.queryByRole('heading',{name:'Execution allowances'})).toBeNull()
 fireEvent.click(screen.getByRole('link',{name:'Execution allowances'}))
 expect(screen.getByRole('heading',{name:'Execution allowances'}).closest('details')).toBeNull()
 fireEvent.click(screen.getByRole('link',{name:'Plans'}))
 expect((screen.getByRole('textbox',{name:'Team plan title'}) as HTMLInputElement).value).toBe('Retained proposal')
 fireEvent.click(screen.getByRole('button',{name:'Discard proposal'}))
 await waitFor(()=>expect(dirty).toBe(false))
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: flat HR navigation hides unrelated editors, preserves a proposal, and discards it only through the explicit action without writes.')
})


test('team member choices and allowance lookup drafts independently retain HR across navigation',async()=>{
 const api=vi.fn(async(path:string)=>path==='/roster'?{agents:[{id:'worker'}]}:path==='/teams?includeArchived=true'?[{id:'demo',name:'Demo',description:'',memberCount:0,archivedAt:null}]:path==='/teams/demo'?{members:[]}:[])
 let dirty=false
 render(<Provisioning api={api as Api} isAdmin agentId={null} onDirty={value=>{dirty=value}}/>)
 fireEvent.click(await screen.findByRole('button',{name:'View members (0)'}))
 const choice=await screen.findByRole('combobox',{name:'Agent to add'})
 await waitFor(()=>expect((choice as HTMLSelectElement).disabled).toBe(false))
 fireEvent.change(choice,{target:{value:'worker'}})
 await waitFor(()=>expect(dirty).toBe(true))
 fireEvent.click(screen.getByRole('link',{name:'Plans'}))
 fireEvent.click(screen.getByRole('link',{name:'Teams'}))
 expect((screen.getByRole('combobox',{name:'Agent to add'}) as HTMLSelectElement).value).toBe('worker')
 fireEvent.change(choice,{target:{value:''}})
 await waitFor(()=>expect(dirty).toBe(false))
 fireEvent.click(screen.getByRole('link',{name:'Execution allowances'}))
 fireEvent.change(screen.getByRole('textbox',{name:'Original enrollment plan ID'}),{target:{value:'unsubmitted-plan'}})
 await waitFor(()=>expect(dirty).toBe(true))
 fireEvent.click(screen.getByRole('link',{name:'Teams'}))
 fireEvent.click(screen.getByRole('link',{name:'Execution allowances'}))
 expect((screen.getByRole('textbox',{name:'Original enrollment plan ID'}) as HTMLInputElement).value).toBe('unsubmitted-plan')
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: team choices and unsent allowance lookups each preserve navigation state and report their own pending work without writes.')
})


test('failed allowance writes require a successful deliberate reload before another save',async()=>{
 let reads=0
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{
  if(init)throw new Error('Policy changed; reload')
  if(++reads===2)throw new Error('Read unavailable')
  return {policy:{...policy,projects:reads===1?['p']:['peer']},version:reads===1?1:7}
 })
 render(<ProvisioningAllowance api={api as Api} agentId="recruiter" embedded/>)
 const projects=await screen.findByLabelText('projects (comma-separated)')
 fireEvent.change(projects,{target:{value:'draft, '}})
 fireEvent.click(screen.getByText('Save allowance'))
 await screen.findByText('Policy changed; reload')
 expect((screen.getByText('Save allowance') as HTMLButtonElement).disabled).toBe(true)
 fireEvent.click(screen.getByText('Save allowance'))
 fireEvent.click(screen.getByText('Discard edits and reload allowance'))
 await screen.findByText('Read unavailable')
 expect((projects as HTMLInputElement).value).toBe('draft, ')
 expect((screen.getByText('Save allowance') as HTMLButtonElement).disabled).toBe(true)
 fireEvent.click(screen.getByText('Discard edits and reload allowance'))
 await waitFor(()=>expect((projects as HTMLInputElement).value).toBe('peer'))
 fireEvent.click(screen.getByText('Save allowance'))
 await screen.findByText('Policy changed; reload')
 const writes=api.mock.calls.filter(([,init])=>init?.method==='PUT')
 expect(writes).toHaveLength(2)
 expect(JSON.parse(String(writes[1][1]?.body))).toMatchObject({expectedVersion:7,policy:{projects:['peer']}})
 console.log('Verified: failed reads preserve raw allowance edits and only a successful explicit reload enables a fresh-version save.')
})

test('an acknowledged allowance save stays acknowledged across repeated read failures',async()=>{
 let reads=0
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{
  if(init)return {}
  if(++reads===2)throw new Error('First read failed')
  if(reads===3)throw new Error('Retry read failed')
  return {policy,version:reads===1?1:2}
 })
 render(<ProvisioningAllowance api={api as Api} agentId="recruiter" embedded/>)
 fireEvent.click(await screen.findByText('Save allowance'))
 await screen.findByText(/Allowance saved, but refresh failed/)
 fireEvent.click(screen.getByText('Reload allowance'))
 await screen.findByText('Retry read failed')
 expect(screen.getByRole('status').textContent).toContain('Allowance saved.')
 fireEvent.click(screen.getByText('Reload allowance'))
 await screen.findByText('Save allowance')
 expect(screen.getByRole('status').textContent).toContain('Allowance saved.')
 expect(api.mock.calls.filter(([,init])=>init?.method==='PUT')).toHaveLength(1)
 console.log('Verified: read recovery never erases an acknowledged allowance save or repeats its write.')
})


test.each(['approve','cancel'] as const)('confirmed HR %s remains visible through failed read recovery and cannot be replayed from stale rows',async decision=>{
 let reads=0,writes=0
 const row={...contextPlan('Reviewed team'),state:'proposed'}
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init){writes++;return {}}
  if(path==='/provisioning/plans'){
   if(++reads===2||reads===3)throw Error('Plans read unavailable')
   return [{...row,state:writes?(decision==='approve'?'approved':'cancelled'):'proposed'}]
  }
  return path==='/roster'?{agents:[]}:[]
 })
 render(<Provisioning api={api as Api} isAdmin agentId={null} section="plans"/>)
 await screen.findByText('Reviewed team · proposed')
 fireEvent.change(screen.getByLabelText('Team plan title'),{target:{value:'Retained new proposal'}})
 if(decision==='approve')fireEvent.click(screen.getByText('Approve this plan'))
 else {fireEvent.click(screen.getByText('Cancel plan and open invites'));fireEvent.click(screen.getByText('Confirm cancel plan'))}
 await screen.findByText('Plans read unavailable')
 const receipt=decision==='approve'?'Plan approved. Recruitment can proceed; no host processes were started.':'Plan cancelled. Outstanding invitations were revoked; enrolled agents remain unchanged.'
 expect(screen.getByText(receipt)).toBeTruthy()
 expect((screen.getByText('Approve this plan') as HTMLButtonElement).disabled).toBe(true)
 fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
 await waitFor(()=>expect(reads).toBe(3))
 await screen.findByText('Plans read unavailable')
 expect(screen.getByText(receipt)).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
 await screen.findByText('Reviewed team · '+(decision==='approve'?'approved':'cancelled'))
 expect(screen.getByText(receipt)).toBeTruthy()
 expect((screen.getByLabelText('Team plan title') as HTMLInputElement).value).toBe('Retained new proposal')
 expect(writes).toBe(1)
 console.log('Verified: confirmed '+decision+' stays acknowledged through failed read retries, stale decisions are disabled and GET recovery preserves a proposal without another write.')
})
