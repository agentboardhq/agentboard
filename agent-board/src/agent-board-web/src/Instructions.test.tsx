import {afterEach,expect,test,vi} from 'vitest'
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {Instructions,instructionDiff} from './Instructions'
import type {Api} from './api'
afterEach(cleanup)
const shared={scope:'board',version:2,markdown:'Shared rules',reviewedSharedVersion:null,reviewNote:'',updatedBy:'operator',updatedAt:'2026-10-09'}
const agent={...shared,scope:'agent:a',version:1,markdown:'My role',reviewedSharedVersion:1}
const bundle={shared,agent,markdown:'# Effective rules',notice:'No permission grants',reviewNotice:'Human conflict review',needsReview:true,adoptions:[{context:'chat-one',sharedVersion:1,agentVersion:1,reportedAt:'2026-10-09',stale:true}]}
test('reader sees provenance and stale adoption without edit authority and can dismiss with keyboard',async()=>{
 const api=vi.fn().mockResolvedValue(bundle)
 render(<Instructions api={api as Api} agentId="a" isAdmin={false}/>)
 fireEvent.click(screen.getByText('Agent instructions'))
 await screen.findByText('Effective rules')
 expect(screen.getByRole('alert').textContent).toContain('Review required')
 expect(screen.queryByText('Edit agent additions')).toBeNull()
 expect(screen.getByText(/chat-one.*Stale/)).toBeDefined()
 fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'})
 expect(screen.queryByRole('dialog')).toBeNull();expect(document.activeElement).toBe(screen.getByText('Agent instructions'))
 console.log('Verified: instruction viewer exposes review/staleness without editor controls and restores keyboard focus.')
})
test('administrator explicitly reviews exact versions and a conflict keeps the unsaved draft',async()=>{
 const api=vi.fn(async(_path:string,options?:RequestInit)=>{if(options?.method==='PUT')throw new Error('409 changed');return bundle})
 render(<Instructions api={api as Api} agentId="a" isAdmin/>)
 fireEvent.click(screen.getByText('Agent instructions'));await screen.findByText('Effective rules')
 fireEvent.click(screen.getByText('Edit agent additions'));fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'New draft'}})
 fireEvent.click(screen.getByRole('checkbox'));fireEvent.click(screen.getByText('Save new version'))
 await screen.findByText(/409 changed/)
 const save=api.mock.calls.find(c=>c[1]?.method==='PUT')!
 expect(JSON.parse(save[1]!.body as string)).toEqual({expectedVersion:1,expectedSharedVersion:2,markdown:'New draft',reviewed:true,reviewNote:''})
 expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toBe('New draft')
 console.log('Verified: editor sends reviewed version pair and retains draft after concurrent edit refusal.')
})
test('history comparison and rollback preserve a new-version operation',async()=>{
 const api=vi.fn(async(path:string,options?:RequestInit)=>path.includes('history')?{items:[{...agent,version:1,markdown:'Prior role'}],hasMore:false}:options?{}:{...bundle,agent:{...agent,version:2}})
 render(<Instructions api={api as Api} agentId="a" isAdmin/>)
 fireEvent.click(screen.getByText('Agent instructions'));await screen.findByText('Effective rules')
 fireEvent.click(screen.getByText('Edit agent additions'));fireEvent.click(screen.getByRole('checkbox'))
 fireEvent.change(screen.getByLabelText('Review / conflict note'),{target:{value:'Review of an unrelated draft'}})
 fireEvent.click(screen.getByText('Version history'))
 fireEvent.click(await screen.findByText('Version 1'));expect(screen.getByText(/- Prior role/)).toBeDefined()
 fireEvent.click(screen.getByText('Restore selected content as a new version'))
 await waitFor(()=>expect(api.mock.calls.some(c=>c[1]?.method==='PUT')).toBe(true))
 expect(JSON.parse(api.mock.calls.find(c=>c[1]?.method==='PUT')![1]!.body as string)).toMatchObject({restoreVersion:1,expectedVersion:2,reviewed:false,reviewNote:''})
 expect(instructionDiff('same\nold\ntail','same\nnew\ntail')).toBe('  same\n- old\n+ new\n  tail')
 console.log('Verified: history exposes text diff and rollback creates a new unreviewed version.')
})

test('embedded shared instructions load directly and keep reader access separate from editing',async()=>{
 const api=vi.fn().mockResolvedValue({...bundle,agent:null,needsReview:false})
 const view=render(<Instructions api={api as Api} isAdmin={false} embedded/>)
 await screen.findByText('Effective rules')
 expect(screen.queryByRole('dialog')).toBeNull();expect(screen.queryByText('Edit shared rules')).toBeNull()
 view.unmount();const dirty=vi.fn()
 render(<Instructions api={api as Api} isAdmin embedded onDirty={dirty}/>)
 fireEvent.click(await screen.findByText('Edit shared rules'))
 fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Draft rules'}})
 await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(true))
 fireEvent.click(screen.getByText('Discard edits'))
 expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toBe('Shared rules')
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: embedded instructions load without a modal; read access, dirty state and explicit discard do not grant write permission.')
})


test('instruction editor dismissal preserves unsaved text until discard is accepted',async()=>{
 const api=vi.fn().mockResolvedValue({...bundle,needsReview:false});const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{
  render(<Instructions api={api as Api} agentId="a" isAdmin/>)
  fireEvent.click(screen.getByText('Agent instructions'));fireEvent.click(await screen.findByText('Edit agent additions'))
  fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Do not discard'}})
  fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'})
  expect(confirm).toHaveBeenCalled()
  expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toBe('Do not discard')
  confirm.mockReturnValue(true);fireEvent.click(screen.getByRole('button',{name:'Close instructions'}))
  expect(screen.queryByRole('dialog')).toBeNull()
  console.log('Verified: instruction dialog dismissal requires explicit discard of unsaved text.')
 }finally{confirm.mockRestore()}
})

test('instruction writes lock editable fields and report pending work until readback settles',async()=>{
 const api=vi.fn((_path:string,options?:RequestInit)=>options?new Promise(()=>{}):Promise.resolve({...bundle,needsReview:false})),dirty=vi.fn()
 render(<Instructions api={api as Api} agentId="a" isAdmin embedded onDirty={dirty}/>)
 fireEvent.click(await screen.findByText('Edit agent additions'))
 fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Submitted rules'}})
 fireEvent.click(screen.getByText('Save new version'))
 expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).disabled).toBe(true)
 expect((screen.getByLabelText('Review / conflict note') as HTMLTextAreaElement).disabled).toBe(true)
 expect((screen.getByRole('checkbox') as HTMLInputElement).disabled).toBe(true)
 expect(dirty).toHaveBeenLastCalledWith(true)
 console.log('Verified: no late instruction edits can be replaced by an in-flight save/readback.')
})

test('acknowledged instruction save has read-only recovery after readback failure',async()=>{
 let saved=false,fail=true
 const api=vi.fn(async(_path:string,options?:RequestInit)=>{
  if(options){saved=true;return {}}
  if(saved&&fail)throw new Error('Readback unavailable')
  return {...bundle,needsReview:false,agent:{...agent,version:saved?2:1,markdown:saved?'Submitted rules':agent.markdown}}
 })
 render(<Instructions api={api as Api} agentId="a" isAdmin embedded/>)
 fireEvent.click(await screen.findByText('Edit agent additions'))
 fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Submitted rules'}})
 fireEvent.click(screen.getByText('Save new version'))
 await screen.findByText('Instructions saved. Refresh the effective instructions before editing again.')
 expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toBe('Submitted rules')
 expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).disabled).toBe(true)
 fail=false;fireEvent.click(screen.getByRole('button',{name:'Refresh saved instructions'}))
 await screen.findByText('Effective rules')
 expect(api.mock.calls.filter(([,options])=>options)).toHaveLength(1)
 expect(screen.queryByText(/Readback unavailable/)).toBeNull()
 console.log('Verified: acknowledged instruction saves retain a success receipt and retry only the failed read, never the mutation.')
})


test('inactive instruction portals disappear without resetting the editor or rereading its bundle',async()=>{
 const api=vi.fn().mockResolvedValue({...bundle,needsReview:false});const props={api:api as Api,agentId:'a',isAdmin:true}
 const view=render(<Instructions {...props}/>)
 fireEvent.click(screen.getByText('Agent instructions'));fireEvent.click(await screen.findByText('Edit agent additions'))
 fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Retained while hidden'}})
 view.rerender(<Instructions {...props} activeView={false}/>)
 expect(screen.queryByRole('dialog')).toBeNull()
 view.rerender(<Instructions {...props} activeView/>)
 expect((screen.getByLabelText('Markdown') as HTMLTextAreaElement).value).toBe('Retained while hidden')
 expect(document.activeElement).toBe(screen.getByRole('button',{name:'Close instructions'}))
 expect(api).toHaveBeenCalledTimes(1)
 console.log('Verified: inactive portals are removed, returning restores draft and focus without another read.')
})


test('instruction acknowledgement settles while its portal is hidden without replaying the save',async()=>{
 let finish!:(value:unknown)=>void,saved=false;const dirty=vi.fn()
 const api=vi.fn((_path:string,options?:RequestInit)=>options?new Promise(resolve=>{finish=resolve;saved=true}):Promise.resolve({...bundle,needsReview:false,agent:{...agent,markdown:saved?'Submitted while visible':agent.markdown,version:saved?2:1}}))
 const props={api:api as Api,agentId:'a',isAdmin:true,onDirty:dirty}
 const view=render(<Instructions {...props}/>)
 fireEvent.click(screen.getByText('Agent instructions'));fireEvent.click(await screen.findByText('Edit agent additions'))
 fireEvent.change(screen.getByLabelText('Markdown'),{target:{value:'Submitted while visible'}})
 fireEvent.click(screen.getByText('Save new version'))
 view.rerender(<Instructions {...props} activeView={false}/>)
 expect(dirty).toHaveBeenLastCalledWith(true)
 expect(screen.queryByRole('dialog')).toBeNull()
 await act(async()=>finish({}))
 await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(false))
 view.rerender(<Instructions {...props} activeView/>)
 expect(screen.getByText('Instructions saved.')).toBeTruthy()
 expect(api.mock.calls.filter(([,options])=>options)).toHaveLength(1)
 console.log('Verified: hidden instruction editors retain pending-save ownership and settle their acknowledgement without replay.')
})
