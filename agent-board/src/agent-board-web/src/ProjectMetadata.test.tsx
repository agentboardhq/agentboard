import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ProjectMetadata } from './ProjectMetadata'
import type { Api } from './api'
afterEach(cleanup)
const project={id:'stable-id',name:'Original',description:'Before'}
test('administrator saves reviewed original values and refreshes project metadata',async()=>{
 const call=vi.fn().mockResolvedValue({...project,name:'New',description:'After'}),saved=vi.fn()
 render(<ProjectMetadata api={call as Api} project={project} isAdmin onSaved={saved}/>)
 fireEvent.change(screen.getByLabelText('Project name'),{target:{value:'New'}})
 fireEvent.change(screen.getByLabelText('Description'),{target:{value:'After'}})
 fireEvent.click(screen.getByRole('button',{name:'Save project details'}))
 await waitFor(()=>expect(saved).toHaveBeenCalledWith({...project,name:'New',description:'After'}))
 expect(JSON.parse(call.mock.calls[0][1].body)).toEqual({name:'New',description:'After',expectedName:'Original',expectedDescription:'Before'})
 console.log('Verified: project metadata save carries reviewed originals and refreshes the picker through its callback.')
})
test('non administrator only sees project details',()=>{
 render(<ProjectMetadata api={vi.fn() as Api} project={project} isAdmin={false} onSaved={vi.fn()}/>)
 expect(screen.queryByRole('textbox')).toBeNull()
 console.log('Verified: project metadata editing is hidden without administrator authority.')
})
test('conflict retains draft without automatically retrying',async()=>{
 const call=vi.fn().mockRejectedValue(new Error('Project details changed'))
 render(<ProjectMetadata api={call as Api} project={project} isAdmin onSaved={vi.fn()}/>)
 fireEvent.change(screen.getByLabelText('Project name'),{target:{value:'Draft'}})
 fireEvent.click(screen.getByRole('button',{name:'Save project details'}))
 await screen.findByRole('alert');expect(call).toHaveBeenCalledTimes(1)
 expect((screen.getByLabelText('Project name') as HTMLInputElement).value).toBe('Draft')
 console.log('Verified: conflicts preserve the draft without blind retries.')
})

test('project metadata reports dirty and pending state so its host can guard dismissal',async()=>{
 let finish!:(value:typeof project)=>void
 const call=vi.fn(()=>new Promise<typeof project>(resolve=>{finish=resolve})),state=vi.fn()
 const view=render(<ProjectMetadata api={call as Api} project={project} isAdmin onSaved={vi.fn()} onState={state}/>)
 expect(state).toHaveBeenLastCalledWith({dirty:false,busy:false})
 fireEvent.change(screen.getByLabelText('Project name'),{target:{value:'Pending'}})
 expect(state).toHaveBeenLastCalledWith({dirty:true,busy:false})
 fireEvent.click(screen.getByRole('button',{name:'Save project details'}))
 expect(state).toHaveBeenLastCalledWith({dirty:true,busy:true})
 finish({...project,name:'Pending'})
 await screen.findByText('Project details saved.')
 expect(state).toHaveBeenLastCalledWith({dirty:true,busy:false})
 view.unmount()
 expect(state).toHaveBeenLastCalledWith({dirty:false,busy:false})
 console.log('Verified: the project settings host receives draft and in-flight save state, cleared on unmount.')
})

test('failed metadata save offers explicit read recovery without replaying the write',async()=>{
 const latest={...project,name:'Peer title',description:'Peer description'}
 const call=vi.fn(async(_path:string,options?:RequestInit)=>{if(options?.method==='PUT')throw new Error('Conflict');return {items:[latest]}}),saved=vi.fn()
 render(<ProjectMetadata api={call as Api} project={project} isAdmin onSaved={saved}/>)
 fireEvent.change(screen.getByLabelText('Project name'),{target:{value:'My draft'}})
 fireEvent.click(screen.getByRole('button',{name:'Save project details'}))
 await screen.findByRole('alert')
 expect((screen.getByLabelText('Project name') as HTMLInputElement).value).toBe('My draft')
 fireEvent.click(screen.getByRole('button',{name:'Discard draft and reload project details'}))
 await waitFor(()=>expect(saved).toHaveBeenCalledWith(latest))
 expect((screen.getByLabelText('Project name') as HTMLInputElement).value).toBe('Peer title')
 expect(call.mock.calls.filter(([,options])=>options?.method==='PUT')).toHaveLength(1)
 expect(call.mock.calls.at(-1)?.[0]).toBe('/projects')
 console.log('Verified: explicit project recovery replaces the draft with current server data and never repeats an uncertain save.')
})
