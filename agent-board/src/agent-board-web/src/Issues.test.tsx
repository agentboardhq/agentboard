import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api, WhoAmI } from './api'
import { Issues } from './Issues'
import type { Issue } from './issues-api'
afterEach(cleanup)
const issue:Issue={id:7,project:'demo',title:'Setup fails',description:'Setup stops at the first step',reproductionSteps:null,expectedBehavior:null,actualBehavior:null,severity:'high',status:'triaged',ownerId:null,resolutionNote:null,duplicateOfId:null,version:2,createdBy:'operator',createdAt:'2026-10-23T00:00:00Z',updatedAt:'2026-10-23T00:00:00Z',resolvedAt:null,verifiedAt:null,canEdit:true,taskIds:[41],milestoneIds:[3]}
const props={project:'demo',projects:[{id:'demo',name:'Demo'}],caller:{agentId:null,isAdmin:true} as WhoAmI}
const page=(items:unknown[])=>({items,hasMore:false,nextCursor:null})
function mockApi(write?:(path:string,options:RequestInit)=>Promise<unknown>){return vi.fn(async(path:string,options?:RequestInit)=>{if(options&&write)return write(path,options);if(path==='/ownership/actors')return [];if(path.startsWith('/issues?'))return page([issue]);if(path.startsWith('/tasks?'))return page([{id:42,title:'Repair setup',state:'open'}]);if(path.startsWith('/milestones?'))return page([{id:4,title:'Usable setup',status:'open'}]);if(path.startsWith('/tasks/'))return {title:'Existing repair'};if(path.startsWith('/milestones/'))return {milestone:{title:'First preview'}};return {issue,events:[],historyLimit:100}})}
test('triage is the canonical reported filter and preserves project and linked-work scope',async()=>{
 const call=mockApi();render(<Issues {...props} api={call as Api} initialTaskId={41} initialMilestoneId={3}/>);await screen.findByRole('button',{name:/Setup fails/});fireEvent.click(screen.getByRole('button',{name:'Triage'}));fireEvent.change(screen.getByLabelText('Severity'),{target:{value:'critical'}})
 await waitFor(()=>expect(call.mock.calls.some(([p])=>p.includes('status=reported')&&p.includes('severity=critical')&&p.includes('project=demo')&&p.includes('taskId=41')&&p.includes('milestoneId=3'))).toBe(true))
 expect(call.mock.calls.every(([,o])=>!o)).toBe(true);console.log('Verified: triage filters existing issues without creating another store or triggering work.')
})
test('report creation uses a stable retry key and never sends a terminal lifecycle state',async()=>{
 const call=mockApi(async()=>issue);render(<Issues {...props} api={call as Api}/>);fireEvent.click(screen.getByRole('button',{name:'Report issue'}));fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Cannot connect'}});fireEvent.change(screen.getByLabelText('Description'),{target:{value:'The plugin cannot connect'}});fireEvent.click(screen.getByRole('button',{name:'Save issue'}));await waitFor(()=>expect(call.mock.calls.some(([p,o])=>p==='/issues'&&o?.method==='POST')).toBe(true));const [,opts]=call.mock.calls.find(([,o])=>o?.method==='POST')!;const body=JSON.parse(String(opts!.body));expect(body).toMatchObject({project:'demo',title:'Cannot connect',description:'The plugin cannot connect',severity:'medium'});expect(body.clientIssueId).toBeTruthy();expect(body).not.toHaveProperty('status');console.log('Verified: reporting creates a scoped issue with a retry key, not task work or a resolution.')
})
test('stale writes retain evidence and version without replaying the request',async()=>{
 const call=mockApi(async()=>{throw new Error('409 changed by another reviewer')});const dirty=vi.fn();render(<Issues {...props} api={call as Api} focus={{id:7}} onDirty={dirty}/>);fireEvent.click(await screen.findByRole('button',{name:'Edit issue'}));fireEvent.change(screen.getByLabelText('Status'),{target:{value:'resolved'}});fireEvent.change(screen.getByLabelText('Resolution / decision evidence'),{target:{value:'Verified a fresh setup'}});fireEvent.click(screen.getByRole('button',{name:'Save issue'}));await screen.findByRole('alert');expect((screen.getByLabelText('Resolution / decision evidence') as HTMLTextAreaElement).value).toBe('Verified a fresh setup');const writes=call.mock.calls.filter(([,o])=>o);expect(writes).toHaveLength(1);expect(JSON.parse(String(writes[0][1]!.body))).toMatchObject({expectedVersion:2,status:'resolved',resolutionNote:'Verified a fresh setup'});expect(dirty).toHaveBeenCalledWith(true);expect((screen.getByRole('button',{name:'Report issue'}) as HTMLButtonElement).disabled).toBe(true);console.log('Verified: stale writes preserve drafts, report dirty state, and do not retry or silently complete linked work.')
})
test('saving selected work retains off-page task and milestone links with explicit arrays',async()=>{
 const call=mockApi(async()=>({...issue,version:3,taskIds:[41,42],milestoneIds:[3,4]}));render(<Issues {...props} api={call as Api} focus={{id:7}}/>);fireEvent.click(await screen.findByRole('button',{name:'Edit issue'}));fireEvent.click(screen.getByRole('button',{name:'Browse project tasks'}));fireEvent.click(screen.getByRole('button',{name:'Browse project milestones'}));fireEvent.click(await screen.findByRole('checkbox',{name:/Repair setup/}));fireEvent.click(await screen.findByRole('checkbox',{name:/Usable setup/}));fireEvent.click(screen.getByRole('button',{name:'Save work links'}));await waitFor(()=>expect(call.mock.calls.some(([p,o])=>p==='/issues/7/links'&&o?.method==='PUT')).toBe(true));const [,opts]=call.mock.calls.find(([p,o])=>p==='/issues/7/links'&&o)!;expect(JSON.parse(String(opts!.body))).toEqual({expectedVersion:2,taskIds:[41,42],milestoneIds:[3,4]});expect(call.mock.calls.filter(([,o])=>o)).toHaveLength(1);console.log('Verified: linking preserves unloaded memberships and modifies only explicit issue associations.')
})
test('read-only issues expose links but no editing and respect cross-project filtering',async()=>{
 const call=vi.fn(async(p:string)=>p.startsWith('/issues?')?page([]):{issue:{...issue,canEdit:false},events:[]});const view=render(<Issues {...props} api={call as Api} focus={{id:7}}/>);await screen.findByRole('heading',{name:'Setup fails'});expect(screen.queryByRole('button',{name:'Edit issue'})).toBeNull();expect(screen.getByRole('link',{name:/#41/}).getAttribute('href')).toBe('#task/41?in=demo');view.rerender(<Issues {...props} project="other" api={call as Api} focus={{id:7}}/>);expect((await screen.findByRole('alert')).textContent).toContain('another project');console.log('Verified: read-only callers can follow canonical work links, and scoped details do not leak into another project view.')
})
test('refresh retains an active draft and discarding reloads current issue details',async()=>{
 let reads=0;const call=vi.fn(async(p:string)=>{if(p==='/ownership/actors')return [];if(p.startsWith('/issues?'))return page([issue]);if(p==='/issues/7'){reads++;return {issue:{...issue,title:reads>1?'Peer update':issue.title},events:[]}}return {title:'Linked work'}});render(<Issues {...props} api={call as Api} focus={{id:7}}/>);fireEvent.click(await screen.findByRole('button',{name:'Edit issue'}));fireEvent.change(screen.getByLabelText('Title'),{target:{value:'My draft'}});fireEvent.click(screen.getByRole('button',{name:'Refresh issues'}));await waitFor(()=>expect(call.mock.calls.filter(([p])=>p.startsWith('/issues?')).length).toBeGreaterThan(1));expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('My draft');expect(reads).toBe(1);fireEvent.click(screen.getByRole('button',{name:'Discard draft and close'}));await screen.findByRole('heading',{name:'Peer update'});console.log('Verified: list refresh does not discard an editor, while explicit discard reloads the current version.')
})
test('task context is retained as a proposed link after successful report creation',async()=>{
 const call=mockApi(async()=>({...issue,taskIds:[],milestoneIds:[]}));render(<Issues {...props} api={call as Api} initialTaskId={41}/>);fireEvent.click(screen.getByRole('button',{name:'Report issue'}));fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Context issue'}});fireEvent.change(screen.getByLabelText('Description'),{target:{value:'Related to this task'}});fireEvent.click(screen.getByRole('button',{name:'Save issue'}));await screen.findByText('Issue saved. Review and save the selected work links below.');expect((screen.getByRole('checkbox',{name:/Linked task 41/}) as HTMLInputElement).checked).toBe(true);expect(call.mock.calls.filter(([,o])=>o)).toHaveLength(1);console.log('Verified: contextual reporting proposes canonical links without hiding a second write inside creation.')
})
test('an obsolete list response cannot replace triage results',async()=>{
 let finishOld!:(value:unknown)=>void
 const call=vi.fn((path:string)=>path.includes('status=reported')?Promise.resolve(page([{...issue,title:'Incoming report'}])):new Promise(resolve=>{finishOld=resolve}))
 render(<Issues {...props} api={call as Api}/>);fireEvent.click(screen.getByRole('button',{name:'Triage'}));await screen.findByRole('button',{name:/Incoming report/});finishOld(page([{...issue,title:'Old list'}]));await new Promise(resolve=>setTimeout(resolve,0));expect(screen.queryByRole('button',{name:/Old list/})).toBeNull();console.log('Verified: a late response from the previous filter never overwrites the active triage view.')
})
test('saving details preserves pending links and uses the new version for their separate save',async()=>{
 const call=mockApi(async(path)=>path.endsWith('/links')?{...issue,version:4,taskIds:[41,42]}:{...issue,version:3,title:'Updated title'})
 render(<Issues {...props} api={call as Api} focus={{id:7}}/>);fireEvent.click(await screen.findByRole('button',{name:'Edit issue'}));fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Updated title'}});fireEvent.click(screen.getByRole('button',{name:'Browse project tasks'}));fireEvent.click(await screen.findByRole('checkbox',{name:/Repair setup/}));fireEvent.click(screen.getByRole('button',{name:'Save issue'}));await screen.findByText('Issue saved. Review and save the selected work links below.');expect((screen.getByRole('checkbox',{name:/Repair setup/}) as HTMLInputElement).checked).toBe(true);fireEvent.click(screen.getByRole('button',{name:'Save work links'}));await waitFor(()=>expect(call.mock.calls.some(([p,o])=>p.endsWith('/links')&&o)).toBe(true));const [,options]=call.mock.calls.find(([p,o])=>p.endsWith('/links')&&o)!;expect(JSON.parse(String(options!.body))).toEqual({expectedVersion:3,taskIds:[41,42],milestoneIds:[3]});await screen.findByText('Work links: Saved');expect(screen.getByText('Details: Saved')).toBeDefined();expect(screen.queryByText('Issue saved. Review and save the selected work links below.')).toBeNull();fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Another pending title'}});expect(screen.getByText('Details: Unsaved changes')).toBeDefined();expect(screen.getByText('Work links: Saved')).toBeDefined();console.log('Verified: detail saving retains pending memberships and the next link save uses the returned optimistic version.')
})
test('closed issues require a reason to reopen and prevent link changes until reopening is saved',async()=>{
 const call=vi.fn(async(p:string,o?:RequestInit)=>{if(o)return {...issue,status:'reported',version:3};if(p==='/ownership/actors')return [];if(p.startsWith('/issues?'))return page([issue]);return {issue:{...issue,status:'verified',resolutionNote:'Confirmed fixed'},events:[]}})
 render(<Issues {...props} api={call as Api} focus={{id:7}}/>);fireEvent.click(await screen.findByRole('button',{name:'Edit issue'}));const status=screen.getByLabelText('Status') as HTMLSelectElement;expect([...status.options].map(o=>o.value)).toEqual(['reported','verified']);expect((screen.getByRole('button',{name:'Save work links'}) as HTMLButtonElement).disabled).toBe(true);expect((screen.getByRole('checkbox',{name:/Linked task 41/}) as HTMLInputElement).disabled).toBe(true);fireEvent.change(status,{target:{value:'reported'}});expect((screen.getByLabelText('Resolution / decision evidence') as HTMLTextAreaElement).required).toBe(true);fireEvent.change(screen.getByLabelText('Resolution / decision evidence'),{target:{value:'Regression on latest build'}});fireEvent.click(screen.getByRole('button',{name:'Save issue'}));await waitFor(()=>expect(call.mock.calls.some(([,o])=>o)).toBe(true));const [,options]=call.mock.calls.find(([,o])=>o)!;expect(JSON.parse(String(options!.body))).toMatchObject({status:'reported',resolutionNote:'Regression on latest build',expectedVersion:2});console.log('Verified: closed work must reopen with evidence before its canonical associations can change.')
})
test('reported issue offers only valid first triage transitions and scoped navigation',async()=>{
 const call=vi.fn(async(p:string)=>p==='/ownership/actors'?[]:p.startsWith('/issues?')?page([{...issue,status:'reported'}]):{issue:{...issue,status:'reported',duplicateOfId:8},events:[]})
 render(<Issues {...props} project={undefined} api={call as Api} focus={{id:7}}/>);await screen.findByRole('heading',{name:'Setup fails'});expect(screen.getByRole('link',{name:'Issue 8'}).getAttribute('href')).toBe('#issue/8?in=demo');expect(screen.getByRole('link',{name:/Milestone 3/}).getAttribute('href')).toBe('#milestone/3?in=demo');fireEvent.click(screen.getByRole('button',{name:'Edit issue'}));expect([...(screen.getByLabelText('Status') as HTMLSelectElement).options].map(o=>o.value)).toEqual(['reported','triaged','declined','duplicate']);console.log('Verified: reported issues must be triaged before investigation/resolution, and work links carry their project scope.')
})

 test('evidence references navigate using server resolution and missing targets stay inert',async()=>{
 const references=[{kind:'task',target:'42',token:'#42',exists:true,label:'Repair'},{kind:'message',target:'21',token:'^21',exists:true,label:'Evidence'},{kind:'task',target:'999',token:'#999',exists:false,label:null}]
 const navigate=vi.fn(),call=vi.fn(async(path:string)=>{
 if(path==='/issues/7')return {issue:{...issue,description:'See #42 and ^21; missing #999',taskIds:[],milestoneIds:[]},events:[],references,historyLimit:100}
 return {items:[],hasMore:false,nextCursor:null}
 })
 render(<Issues {...props} api={call as Api} focus={{id:7}} onNavigate={navigate}/> )
 fireEvent.click(await screen.findByRole('link',{name:'#42'}));expect(navigate).toHaveBeenLastCalledWith(references[0])
 fireEvent.click(screen.getByRole('link',{name:'^21'}));expect(navigate).toHaveBeenLastCalledWith(references[1])
 expect(screen.queryByRole('link',{name:'#999'})).toBeNull();expect(screen.getByText('#999').className).toContain('missing')
 console.log('Verified: task and message references use resolved targets; missing references are visible and cannot navigate.')
 })


test('linked issue scope stays explicit across lifecycle filters and clears without changing editor work links',async()=>{
 const call=mockApi(async()=>({...issue,taskIds:[],milestoneIds:[]})),clear=vi.fn()
 const view=render(<Issues {...props} api={call as Api} initialTaskId={41} initialMilestoneId={3} onClearContext={clear}/>)
 expect(screen.getByRole('region',{name:'Linked issue filter'}).textContent).toContain('task #41 and milestone 3')
 fireEvent.click(screen.getByRole('button',{name:'Triage'}))
 fireEvent.click(screen.getByRole('button',{name:'All statuses'}))
 expect(screen.getByRole('region',{name:'Linked issue filter'})).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Report issue'}))
 fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Retained contextual draft'}})
 fireEvent.click(screen.getByRole('button',{name:'Clear linked-work filter'}))
 expect(clear).toHaveBeenCalledOnce()
 view.rerender(<Issues {...props} api={call as Api} onClearContext={clear}/>)
 expect(screen.queryByRole('region',{name:'Linked issue filter'})).toBeNull()
 expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe('Retained contextual draft')

 await waitFor(()=>expect(call.mock.calls.some(([p])=>p.startsWith('/issues?')&&!p.includes('taskId=')&&!p.includes('milestoneId='))).toBe(true))
 expect(call.mock.calls.every(([,o])=>!o)).toBe(true)
 fireEvent.change(screen.getByLabelText('Description'),{target:{value:'Retained evidence'}})
 fireEvent.click(screen.getByRole('button',{name:'Save issue'}))
 await screen.findByText('Issue saved. Review and save the selected work links below.')
 expect((screen.getByRole('checkbox',{name:/Linked task 41/}) as HTMLInputElement).checked).toBe(true)
 expect((screen.getByRole('checkbox',{name:/Linked milestone 3/}) as HTMLInputElement).checked).toBe(true)
 console.log('Verified: clearing list context retains draft text without writes; a subsequent explicit save still offers the original selected work links.')
})


test('failed issue list reads never claim that no issues match and refresh can recover',async()=>{
 let reads=0
 const api=vi.fn(async()=>{if(++reads===1)throw Error('Issue list unavailable');return page([])})
 render(<Issues {...props} api={api as Api}/>)
 await screen.findByText('Issue list unavailable')
 expect(screen.queryByText('No issues match this view.')).toBeNull()
 fireEvent.click(screen.getByText('Refresh issues'))
 await screen.findByText('No issues match this view.')
 expect(api.mock.calls.every(call=>call.length===0||call.length===1)).toBe(true)
 console.log('Verified: failed issue retrieval remains distinct from a successful empty result and recovers with a read.')
})

test.each(['create','edit'] as const)('acknowledged issue %s survives repeated detail read failures without another write',async mode=>{
 let writes=0,failedReads=0
 const record={...issue,taskIds:[],milestoneIds:[]}
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init){writes++;return {...record,version:3}}
  if(path==='/ownership/actors')return []
  if(path.startsWith('/issues?'))return page([record])
  if(path==='/issues/7'){
   if(writes&&++failedReads<=2)throw Error('Issue details unavailable')
   return {issue:record,events:[]}
  }
  return []
 })
 render(<Issues {...props} api={api as Api} focus={mode==='edit'?{id:7}:undefined}/>)
 if(mode==='edit')fireEvent.click(await screen.findByRole('button',{name:'Edit issue'}))
 else {fireEvent.click(screen.getByRole('button',{name:'Report issue'}));fireEvent.change(screen.getByLabelText('Title'),{target:{value:'New report'}});fireEvent.change(screen.getByLabelText('Description'),{target:{value:'Reproduction evidence'}})}
 fireEvent.click(screen.getByRole('button',{name:'Save issue'}))
 await screen.findByText('Issue details unavailable')
 expect(screen.getByText('Issue saved. The latest details could not be loaded.')).toBeTruthy()
 fireEvent.click(screen.getByText('Retry issue'))
 await waitFor(()=>expect(failedReads).toBe(2))
 await screen.findByText('Issue saved. The latest details could not be loaded.')
 fireEvent.click(screen.getByText('Retry issue'))
 await screen.findByRole('heading',{name:record.title})
 expect(screen.getByText('Issue saved.')).toBeTruthy()
 expect(writes).toBe(1)
 fireEvent.click(screen.getByRole('button',{name:'Edit issue'}))
 expect(screen.queryByText('Issue saved.')).toBeNull()
 console.log('Verified: acknowledged issue '+mode+' remains visible through detail GET retries and is cleared when starting another edit, without replaying the write.')
})
