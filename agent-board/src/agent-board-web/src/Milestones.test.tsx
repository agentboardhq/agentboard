import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { ApiError, type Api, type WhoAmI } from './api'
import { Milestones, type Milestone } from './Milestones'

afterEach(() => { cleanup(); vi.restoreAllMocks() })
const milestone:Milestone={id:7,project:'demo',title:'Private preview',acceptanceCriteria:'Setup verified on a fresh machine',ownerId:null,targetDate:null,status:'open',acceptanceNote:null,achievedAt:null,createdBy:'operator',version:2,taskIds:[41],taskCounts:{open:1,claimed:0,done:0,cancelled:0,total:1},canEdit:true}
const props={project:'demo',projects:[{id:'demo',name:'Demo'}],caller:{agentId:null,isAdmin:true} as WhoAmI,onOpenTasks:vi.fn()}
const page=(items:Milestone[])=>({items,hasMore:false,nextCursor:null})

test.each([false,true])('linked tasks resolve independently of counts after opening or creating a milestone (created=%s)',async(created)=>{
  const intervals=vi.spyOn(globalThis,'setInterval')
  let state='open'
  const navigate=vi.fn(),call=vi.fn(async(path:string,options?:RequestInit)=>{
    if(path==='/tasks/41')return {id:41,title:'Deliver outcome',state,body:'Review evidence',assignee:null,participantActorIds:['agent:builder'],participantTeamIds:['dev'],participationLeadActorId:'agent:builder'}
    if(path==='/tasks/42')return {id:42,title:'Abandoned approach',state:'cancelled',body:'No longer needed',assignee:null}
    if(path==='/tasks/43')throw new ApiError('Not found',404)
    if(path==='/tasks/44')throw new ApiError('Offline',503)
    const linked={...milestone,taskIds:[41,42,43,44],taskCounts:{...milestone.taskCounts,done:4,total:4}}
    if(path==='/milestones'&&options?.method==='POST')return linked
    if(path==='/milestones/7')return {milestone:linked,events:[]}
    if(path==='/ownership/actors')return []
    return page([linked])
  })
  render(<Milestones {...props} api={call as Api} focus={created?undefined:{id:7}} onNavigate={navigate}/>)
  if(created){
    fireEvent.click(screen.getByRole('button',{name:'New milestone'}))
    fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Outcome'}})
    fireEvent.change(screen.getByLabelText('Acceptance criteria'),{target:{value:'Reviewed'}})
    fireEvent.click(screen.getByRole('button',{name:'Save milestone'}))
  }
  const link=await screen.findByRole('link',{name:'#41 · Deliver outcome'})
  expect(link.className).not.toContain('task-done')
  expect(screen.getByText('Participating teams: &dev')).toBeTruthy()
  expect(screen.getByText('Lead:')).toBeTruthy()
  expect(link.getAttribute('href')).toBe('#task/41')
  expect(screen.getByRole('link',{name:'#42 · Abandoned approach'}).className).toContain('task-cancelled')
  expect(screen.getByText('#43').className).toContain('missing')
  expect(screen.queryByRole('link',{name:/#43|#44/})).toBeNull()
  expect(screen.getByRole('button',{name:'Retry #44'})).toBeTruthy()
  fireEvent.focus(link)
  expect(await screen.findByText('Review evidence',{exact:false})).toBeTruthy()
  expect(screen.getByRole('dialog').textContent).toContain('open · Assignee: unassigned')
  state='done'
  await act(async()=>{for(const [callback,delay] of intervals.mock.calls)if(delay===15000&&typeof callback==='function')callback()})
  expect(link.className).toContain('task-done')
  expect(screen.getByRole('dialog').textContent).toContain('done · Assignee: unassigned')
  expect(document.contains(link)).toBe(true)
  fireEvent.keyDown(document,{key:'Escape'})
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(link)
  expect(navigate).toHaveBeenLastCalledWith({kind:'task',target:'41',token:'#41',exists:true,label:'Deliver outcome'})
  state='open'
  await act(async()=>{window.dispatchEvent(new Event('focus'))})
  expect(link.className).not.toContain('task-done')
  expect(call.mock.calls.filter(([,options])=>options?.method&&options.method!=='GET')).toHaveLength(created?1:0)
  console.log('Verified: existing and newly saved milestones resolve task titles/state independently of totals, retain canonical links and keyboard previews, refresh completion, and distinguish cancelled, missing and unavailable tasks without task writes.')
})
function mockApi(write?:(path:string,options:RequestInit)=>Promise<unknown>){return vi.fn(async(path:string,options?:RequestInit)=>{if(options?.method&&write)return write(path,options);if(path==='/ownership/actors')return [{id:'human:one',name:'Alice',kind:'human'}];if(path.startsWith('/tasks/'))return {id:41,title:'Linked task',state:'open',body:'Task detail'};if(path.startsWith('/issues?'))return {items:[],hasMore:false,nextCursor:0};if(path.startsWith('/milestones?'))return page([milestone]);return {milestone,events:[]}})}

test('opening a milestone reports its stable route and navigating to the list clears detail',async()=>{
  const call=mockApi(),navigate=vi.fn()
  const view=render(<Milestones {...props} api={call as Api} onNavigate={navigate}/> )
  fireEvent.click(await screen.findByRole('button',{name:/Private preview/}))
  expect(navigate).toHaveBeenCalledWith({kind:'milestone',target:'7',token:'milestone/7',exists:true,label:null})
  view.rerender(<Milestones {...props} api={call as Api} onNavigate={navigate} focus={{id:7}}/> )
  await screen.findByRole('button',{name:'Edit milestone'})
  view.rerender(<Milestones {...props} api={call as Api} onNavigate={navigate}/> )
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Edit milestone'})).toBeNull())
  console.log('Verified: milestone selection reports a shareable route and list navigation clears the previously focused detail.')
})

test('milestones create in the selected project with explicit acceptance criteria and no automatic acceptance',async()=>{
  const call=mockApi(async()=>milestone)
  render(<Milestones {...props} api={call as Api}/> )
  fireEvent.click(screen.getByRole('button',{name:'New milestone'}))
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Preview'}})
  fireEvent.change(screen.getByLabelText('Acceptance criteria'),{target:{value:'Reviewed setup'}})
  fireEvent.click(screen.getByRole('button',{name:'Save milestone'}))
  await waitFor(()=>expect(call.mock.calls.some(([path,options])=>path==='/milestones'&&options?.method==='POST')).toBe(true))
  const [,options]=call.mock.calls.find(([path,options])=>path==='/milestones'&&options?.method==='POST')!
  expect(JSON.parse(String(options!.body))).toMatchObject({project:'demo',title:'Preview',acceptanceCriteria:'Reviewed setup',ownerId:null,targetDate:null})
  expect(JSON.parse(String(options!.body))).not.toHaveProperty('status')
  console.log('Verified: creation binds to the selected project and requires explicit acceptance criteria without inferring achievement.')
})

test('stale milestone writes retain the draft and only explicit reload replaces it',async()=>{
  let reads=0
  const call=vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method)throw new Error('409: milestone changed')
    if(path==='/ownership/actors')return []
    if(path.startsWith('/tasks/'))return {id:41,title:'Linked task',state:'open',body:'Task detail'};if(path.startsWith('/issues?'))return {items:[],hasMore:false,nextCursor:0};if(path.startsWith('/milestones?'))return page([milestone])
    reads++;return {milestone:reads>1?{...milestone,title:'Changed by peer',version:3}:milestone,events:[]}
  })
  render(<Milestones {...props} api={call as Api} focus={{id:7}}/> )
  fireEvent.click(await screen.findByRole('button',{name:'Edit milestone'}))
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:'My unsaved title'}})
  fireEvent.click(screen.getByRole('button',{name:'Save milestone'}))
  await screen.findByRole('alert')
  expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('My unsaved title')
  expect(reads).toBe(1)
  const [,options]=call.mock.calls.find(([,options])=>options?.method==='PUT')!
  expect(JSON.parse(String(options!.body)).expectedVersion).toBe(2)
  fireEvent.click(screen.getByRole('button',{name:'Discard edits and reload'}))
  await waitFor(()=>expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Changed by peer'))
  console.log('Verified: optimistic concurrency errors preserve the complete draft until the user explicitly reloads.')
})

test('task links save canonical IDs separately and task navigation uses existing references',async()=>{
  const call=mockApi(async()=>({...milestone,version:3,taskIds:[41,42]})),navigate=vi.fn(),open=vi.fn()
  render(<Milestones {...props} api={call as Api} focus={{id:7}} onNavigate={navigate} onOpenTasks={open}/> )
  fireEvent.click(await screen.findByRole('link',{name:'#41 · Linked task'}))
  expect(navigate).toHaveBeenCalledWith({kind:'task',target:'41',token:'#41',exists:true,label:'Linked task'})
  fireEvent.click(screen.getByRole('button',{name:'Open linked tasks'}))
  expect(open).toHaveBeenCalledWith(7,[41])
  fireEvent.click(screen.getByRole('button',{name:'Edit milestone'}))
  fireEvent.change(screen.getByLabelText('Task IDs'),{target:{value:'41, 42, 41'}})
  fireEvent.click(screen.getByRole('button',{name:'Save task links'}))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('/milestones/7/tasks',{method:'PUT',body:JSON.stringify({expectedVersion:2,taskIds:[41,42]})}))
  console.log('Verified: links use canonical task IDs, optimistic concurrency and existing task navigation rather than duplicated tasks.')
})

test('switching project ignores a late list response from the previous project',async()=>{
  let finish!:(value:unknown)=>void
  const call=vi.fn((path:string)=>path.includes('project=demo')?new Promise(resolve=>{finish=resolve}):Promise.resolve(page([{...milestone,id:8,project:'other',title:'Other outcome'}])))
  const view=render(<Milestones {...props} api={call as Api}/> )
  view.rerender(<Milestones {...props} project="other" api={call as Api}/> )
  await screen.findByText('Other outcome')
  finish(page([milestone]))
  await waitFor(()=>expect(screen.queryByText('Private preview')).toBeNull())
  console.log('Verified: late responses cannot leak a previous project’s milestones into the selected project.')
})

test('achieving requires a note and milestones without edit permission expose no mutation controls',async()=>{
  const call=mockApi(async()=>({...milestone,status:'achieved'}))
  const view=render(<Milestones {...props} api={call as Api} focus={{id:7}}/> )
  fireEvent.click(await screen.findByRole('button',{name:'Edit milestone'}))
  fireEvent.change(screen.getByLabelText('Status'),{target:{value:'achieved'}})
  expect((screen.getByLabelText('Acceptance note') as HTMLTextAreaElement).required).toBe(true)
  fireEvent.click(screen.getByRole('button',{name:'Save milestone'}))
  expect(call.mock.calls.some(([,options])=>options?.method==='PUT')).toBe(false)
  view.unmount()
  const readOnly=vi.fn(async(path:string)=>path.startsWith('/issues?')?{items:[],hasMore:false,nextCursor:0}:path.startsWith('/milestones?')?page([{...milestone,canEdit:false}]):{milestone:{...milestone,canEdit:false},events:[]})
  render(<Milestones {...props} api={readOnly as Api} focus={{id:7}}/> )
  await screen.findByRole('button',{name:'Open linked tasks'})
  expect(screen.queryByRole('button',{name:'Edit milestone'})).toBeNull()
  console.log('Verified: achievement needs an explicit acceptance note and read-only viewers receive no edit controls.')
})

test('saving refreshes actual achievement and audit submissions from the detail endpoint',async()=>{
  let saved=false
  const achieved={...milestone,status:'achieved' as const,acceptanceNote:'Setup accepted',targetDate:'2026-10-30',achievedAt:'2026-10-23T10:00:00Z',version:3}
  const call=vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method){saved=true;return achieved}
    if(path==='/ownership/actors')return []
    if(path.startsWith('/tasks/'))return {id:41,title:'Linked task',state:'open',body:'Task detail'};if(path.startsWith('/issues?'))return {items:[],hasMore:false,nextCursor:0};if(path.startsWith('/milestones?'))return page([saved?achieved:milestone])
    return {milestone:saved?achieved:milestone,events:saved?[{version:3,actor:'operator',kind:'updated',occurredAt:achieved.achievedAt,detail:{title:'Private preview',status:'achieved',acceptanceNote:'Setup accepted'}},{version:2,actor:'operator',kind:'tasks_changed',occurredAt:achieved.achievedAt,detail:{taskIds:[41]}}]:[]}
  })
  const view=render(<Milestones {...props} api={call as Api} focus={{id:7}}/> )
  fireEvent.click(await screen.findByRole('button',{name:'Edit milestone'}))
  fireEvent.change(screen.getByLabelText('Status'),{target:{value:'achieved'}})
  fireEvent.change(screen.getByLabelText('Acceptance note'),{target:{value:'Setup accepted'}})
  fireEvent.click(screen.getByRole('button',{name:'Save milestone'}))
  await screen.findByText('Milestone history')
  expect(screen.getByText('2026-10-30')).toBeTruthy()
  expect(view.container.querySelector('time[datetime="2026-10-23T10:00:00Z"]')).not.toBeNull()
  expect(screen.getByText('Saved task membership').nextElementSibling?.textContent).toBe('#41')
  expect(screen.getAllByText('Setup accepted')).toHaveLength(2)
  expect(call.mock.calls.filter(([path,options])=>path==='/milestones/7'&&!options?.method)).toHaveLength(2)
  console.log('Verified: save reloads authoritative history and actual achievement separately from the target date; audit values are recorded submissions.')
})

test('project task picker retains linked tasks outside its page and saves only after explicit approval',async()=>{
  const call=vi.fn(async(path:string,options?:RequestInit)=>{
    if(options?.method)return {...milestone,version:3,taskIds:[41,42,43]}
    if(path==='/ownership/actors')return []
    if(path.startsWith('/tasks?'))return path.includes('afterId=42')?{items:[{id:43,title:'Review release',state:'open'}],hasMore:false,nextCursor:43}:{items:[{id:42,title:'Test setup',state:'done'}],hasMore:true,nextCursor:42}
    if(path.startsWith('/tasks/'))return {id:41,title:'Linked task',state:'open',body:'Task detail'};if(path.startsWith('/issues?'))return {items:[],hasMore:false,nextCursor:0};if(path.startsWith('/milestones?'))return page([milestone])
    return {milestone,events:[]}
  })
  render(<Milestones {...props} api={call as Api} focus={{id:7}}/> )
  fireEvent.click(await screen.findByRole('button',{name:'Edit milestone'}))
  fireEvent.click(screen.getByRole('button',{name:'Browse project tasks'}))
  fireEvent.click(await screen.findByRole('checkbox',{name:'#42 Test setup · done'}))
  fireEvent.click(screen.getByRole('button',{name:'Load more tasks'}))
  fireEvent.click(await screen.findByRole('checkbox',{name:'#43 Review release · open'}))
  expect((screen.getByLabelText('Task IDs') as HTMLInputElement).value).toBe('41, 42, 43')
  expect(call.mock.calls.some(([,options])=>options?.method)).toBe(false)
  expect(call.mock.calls.some(([path])=>path==='/tasks?project=demo&limit=100&afterId=42')).toBe(true)
  fireEvent.click(screen.getByRole('button',{name:'Save task links'}))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('/milestones/7/tasks',{method:'PUT',body:JSON.stringify({expectedVersion:2,taskIds:[41,42,43]})}))
  console.log('Verified: paginated same-project task selection preserves unseen links and requires explicit Save task links.')
})

test('refresh updates milestone detail while preserving an active editor and its dirty signal',async()=>{
  let detailReads=0
  const call=vi.fn(async(path:string)=>{
    if(path==='/ownership/actors')return []
    if(path.startsWith('/tasks/'))return {id:41,title:'Linked task',state:'open',body:'Task detail'};if(path.startsWith('/issues?'))return {items:[],hasMore:false,nextCursor:0};if(path.startsWith('/milestones?'))return page([milestone])
    detailReads++
    return {milestone:{...milestone,title:detailReads>1?'Reviewed outcome':milestone.title},events:[]}
  }),dirty=vi.fn()
  const view=render(<Milestones {...props} api={call as Api} focus={{id:7}} onDirty={dirty}/> )
  await screen.findByRole('button',{name:'Edit milestone'})
  fireEvent.click(screen.getByRole('button',{name:'Refresh milestones'}))
  await screen.findByRole('heading',{name:'Reviewed outcome'})
  expect(detailReads).toBe(2)
  fireEvent.click(screen.getByRole('button',{name:'Edit milestone'}))
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Pending review draft'}})
  await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(true))
  fireEvent.click(screen.getByRole('button',{name:'Refresh milestones'}))
  await waitFor(()=>expect(call.mock.calls.filter(([path])=>path.startsWith('/milestones?'))).toHaveLength(3))
  expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Pending review draft')
  expect(detailReads).toBe(2)
  fireEvent.click(screen.getByRole('button',{name:'Discard draft and close'}))
  await screen.findByRole('heading',{name:'Reviewed outcome'})
  expect(detailReads).toBe(3)
  expect(dirty).toHaveBeenLastCalledWith(false)
  view.unmount()
  expect(dirty).toHaveBeenLastCalledWith(false)
  console.log('Verified: refresh updates detail/history, skips active edits and reports unsaved changes until the editor closes.')
})

test('new milestone and unsaved task links participate in the shared draft guard',async()=>{
  const call=mockApi(),dirty=vi.fn()
  const view=render(<Milestones {...props} api={call as Api} onDirty={dirty}/> )
  fireEvent.click(screen.getByRole('button',{name:'New milestone'}))
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:'A new outcome'}})
  await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(true))
  fireEvent.click(screen.getByRole('button',{name:'Discard draft and close'}))
  expect(dirty).toHaveBeenLastCalledWith(false)
  fireEvent.click(await screen.findByRole('button',{name:/Private preview/}))
  fireEvent.click(await screen.findByRole('button',{name:'Edit milestone'}))
  fireEvent.change(screen.getByLabelText('Task IDs'),{target:{value:'41,42'}})
  await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(true))
  view.unmount()
  expect(dirty).toHaveBeenLastCalledWith(false)
  console.log('Verified: both new outcomes and pending task membership changes report dirty state and clear it on unmount.')
})



 test('evidence references navigate using server resolution and missing targets stay inert',async()=>{
 const references=[{kind:'task',target:'42',token:'#42',exists:true,label:'Repair'},{kind:'message',target:'21',token:'^21',exists:true,label:'Evidence'},{kind:'task',target:'999',token:'#999',exists:false,label:null}]
 const navigate=vi.fn(),call=vi.fn(async(path:string)=>{
 if(path==='/milestones/7')return {milestone:{...milestone,acceptanceCriteria:'See #42 and ^21; missing #999',taskIds:[],},events:[],references,historyLimit:100}
 return {items:[],hasMore:false,nextCursor:null}
 })
 render(<Milestones {...props} api={call as Api} focus={{id:7}} onNavigate={navigate}/> )
 fireEvent.click(await screen.findByRole('link',{name:'#42'}));expect(navigate).toHaveBeenLastCalledWith(references[0])
 fireEvent.click(screen.getByRole('link',{name:'^21'}));expect(navigate).toHaveBeenLastCalledWith(references[1])
 expect(screen.queryByRole('link',{name:'#999'})).toBeNull();expect(screen.getByText('#999').className).toContain('missing')
 console.log('Verified: task and message references use resolved targets; missing references are visible and cannot navigate.')
 })

 test('milestone selection and route changes cannot replace an unsaved draft',async()=>{
 const call=mockApi(),dirty=vi.fn()
 const view=render(<Milestones {...props} api={call as Api} onDirty={dirty}/>)
 fireEvent.click(screen.getByRole('button',{name:'New milestone'}))
 fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Keep this outcome'}})
 expect((screen.getByRole('button',{name:'New milestone'}) as HTMLButtonElement).disabled).toBe(true)
 expect((await screen.findByRole('button',{name:/Private preview/}) as HTMLButtonElement).disabled).toBe(true)
 view.rerender(<Milestones {...props} api={call as Api} onDirty={dirty} focus={{id:7}}/>)
 expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Keep this outcome')
 fireEvent.click(screen.getByRole('button',{name:'Discard draft and close'}))
 expect((screen.getByRole('button',{name:'New milestone'}) as HTMLButtonElement).disabled).toBe(false)
 console.log('Verified: milestone list and route navigation retain unsaved input until explicit discard.')
 })


test('saving milestone details retains unsaved task links and uses the acknowledged version for their separate save',async()=>{
 const dirty=vi.fn()
 const call=mockApi(async(path)=>path.endsWith('/tasks')?{...milestone,title:'Updated outcome',version:4,taskIds:[41,42]}:{...milestone,title:'Updated outcome',version:3})
 render(<Milestones {...props} api={call as Api} focus={{id:7}} onDirty={dirty}/>)
 fireEvent.click(await screen.findByRole('button',{name:'Edit milestone'}))
 fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Updated outcome'}})
 fireEvent.change(screen.getByLabelText('Task IDs'),{target:{value:'41, 42'}})
 expect(screen.getByText('Details: Unsaved changes')).toBeDefined()
 expect(screen.getByText('Task links: Unsaved changes')).toBeDefined()
 fireEvent.click(screen.getByRole('button',{name:'Save milestone'}))
 await waitFor(()=>expect(call.mock.calls.filter(([,options])=>options?.method)).toHaveLength(1))
 await act(async()=>{})
 expect((screen.getByLabelText('Task IDs') as HTMLInputElement).value).toBe('41, 42')
 expect(dirty).toHaveBeenLastCalledWith(true)
 expect(screen.getByText('Details: Saved')).toBeDefined()
 expect(screen.getByText('Task links: Unsaved changes')).toBeDefined()
 fireEvent.click(screen.getByRole('button',{name:'Save task links'}))
 await waitFor(()=>expect(call).toHaveBeenCalledWith('/milestones/7/tasks',{method:'PUT',body:JSON.stringify({expectedVersion:3,taskIds:[41,42]})}))
 await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(false))
 expect(screen.getByText('Task links: Saved')).toBeDefined()
 fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Another detail edit'}})
 expect(screen.getByText('Details: Unsaved changes')).toBeDefined()
 expect(screen.getByText('Task links: Saved')).toBeDefined()
 console.log('Verified: saving milestone details retains pending links and their dirty guard; the separate link save uses the acknowledged version and clears only its saved draft.')
})


test.each([false,true])('a failed milestone list never claims an empty scope and Refresh recovers read-only (empty=%s)',async(empty)=>{
  let reads=0
  const call=vi.fn(async(path:string,options?:RequestInit)=>{
    expect(options?.method??'GET').toBe('GET')
    expect(path).toContain('/milestones?')
    reads++
    if(reads<=2)throw new Error('Milestone directory unavailable')
    return page(empty?[]:[milestone])
  })
  render(<Milestones {...props} api={call as Api}/>)
  await screen.findByRole('alert')
  expect(screen.queryByText('No milestones in this scope yet.')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Refresh milestones'}))
  await waitFor(()=>expect(call).toHaveBeenCalledTimes(2))
  await waitFor(()=>expect((screen.getByRole('button',{name:'Refresh milestones'}) as HTMLButtonElement).disabled).toBe(false))
  expect(screen.queryByText('No milestones in this scope yet.')).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Refresh milestones'}))
  if(empty)await screen.findByText('No milestones in this scope yet.')
  else await screen.findByRole('button',{name:/Private preview/})
  expect(screen.queryByRole('alert')).toBeNull()
  expect(call).toHaveBeenCalledTimes(3)
  console.log('Verified: failed milestone reads do not imply an empty scope; explicit GET-only Refresh recovers a confirmed empty or populated list.')
})
