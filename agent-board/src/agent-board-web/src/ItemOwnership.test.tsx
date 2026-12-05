import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { ItemOwnership } from './ItemOwnership'
afterEach(()=>{cleanup();vi.restoreAllMocks()})
beforeEach(()=>{HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','')};HTMLDialogElement.prototype.close=function(){this.removeAttribute('open')}})
const record={ownerId:null,version:0,canTransfer:true,notice:'Ownership does not grant access.',events:[],historyTruncated:false}
test('ownership sends the loaded version and requires an explicit human or agent and reason',async()=>{
 const call=vi.fn(async(path:string,options?:RequestInit)=>path==='/ownership/actors'?[{id:'human:one',name:'Alice',kind:'human'},{id:'agent-one',name:'Agent one',kind:'agent'}]:options?{...record,ownerId:'human:one',version:1,canTransfer:false}:record)
 const {container}=render(<ItemOwnership api={call as Api} kind="task" id="42"/>)
 const details=container.querySelector('details')!;details.open=true;fireEvent(details,new Event('toggle'))
 await screen.findByLabelText('New owner')
 expect((screen.getByRole('button',{name:'Assign first owner'}) as HTMLButtonElement).disabled).toBe(true)
 fireEvent.change(screen.getByLabelText('New owner'),{target:{value:'human:one'}})
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Alice is responsible'}})
 fireEvent.click(screen.getByRole('button',{name:'Assign first owner'}))
 await waitFor(()=>expect(call).toHaveBeenCalledWith('/ownership/task?id=42',{method:'PUT',body:JSON.stringify({ownerId:'human:one',expectedVersion:0,reason:'Alice is responsible'})}))
 await waitFor(()=>expect(screen.queryByLabelText('New owner')).toBeNull())
 console.log('Verified: ownership selection sends the reviewed version/reason and loses transfer controls when authority changes.')
})

 test.each([false,true])('ownership editor dismissal preserves a draft when discard is rejected (popup=%s)',async(popup)=>{
 const call=vi.fn(async(path:string)=>path==='/ownership/actors'?[{id:'human:one',name:'Alice',kind:'human'}]:record)
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 const {container}=render(<ItemOwnership api={call as Api} kind="task" id="42" popup={popup}/>)
 const details=container.querySelector('details')
 if(popup)fireEvent.click(screen.getByRole('button',{name:'Item ownership'}))
 else {details!.open=true;fireEvent(details!,new Event('toggle'))}
 await screen.findByLabelText('Reason')
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Do not lose this reason'}})
 if(popup)fireEvent.click(screen.getByRole('button',{name:'Close'}))
 else {details!.open=false;fireEvent(details!,new Event('toggle'))}
 expect(confirm).toHaveBeenCalled()
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Do not lose this reason')
 if(!popup)expect(details!.open).toBe(true)
 confirm.mockReturnValue(true)
 if(popup)fireEvent.click(screen.getByRole('button',{name:'Close'}))
 else {details!.open=false;fireEvent(details!,new Event('toggle'))}
 await waitFor(()=>expect(screen.queryByLabelText('Reason')).toBeNull())
 console.log('Verified: ownership dismissal asks before discarding even a reason-only draft; rejection preserves it.')
 })

 test('a pending ownership transfer cannot be dismissed and its acknowledgement survives a hidden popup',async()=>{
 let finish!:(value:unknown)=>void
 const pending=new Promise(resolve=>{finish=resolve})
 const call=vi.fn(async(path:string,options?:RequestInit)=>options?pending:path==='/ownership/actors'?[{id:'human:one',name:'Alice',kind:'human'}]:record)
 const dirty=vi.fn(),confirm=vi.spyOn(window,'confirm').mockReturnValue(true)
 const editor=(activeView:boolean)=><ItemOwnership api={call as Api} kind="wiki" id="brief" popup activeView={activeView} onDirty={dirty}/>
 const view=render(editor(true))
 fireEvent.click(screen.getByRole('button',{name:'Item ownership'}))
 await screen.findByLabelText('New owner')
 fireEvent.change(screen.getByLabelText('New owner'),{target:{value:'human:one'}})
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Agreed transfer'}})
 fireEvent.click(screen.getByRole('button',{name:'Assign first owner'}))
 expect(dirty).toHaveBeenLastCalledWith(true)
 expect((screen.getByRole('button',{name:'Close'}) as HTMLButtonElement).disabled).toBe(true)
 fireEvent(screen.getByRole('dialog'),new Event('cancel',{cancelable:true}))
 expect(confirm).not.toHaveBeenCalled()
 view.rerender(editor(false))
 expect(screen.queryByRole('dialog')).toBeNull()
 finish({...record,ownerId:'human:one',version:1,canTransfer:false})
 await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(false))
 view.rerender(editor(true))
 await screen.findByText('Only the current owner or an administrator can transfer this item. An administrator assigns its first owner.')
 expect(call.mock.calls.filter(([,o])=>o).length).toBe(1)
 fireEvent.click(screen.getByRole('button',{name:'Close'}))
 expect(screen.queryByRole('dialog')).toBeNull()
 console.log('Verified: pending ownership writes block Close and Escape, inactive dialogs leave the top layer, and returning shows the acknowledgement without replay.')
 })
