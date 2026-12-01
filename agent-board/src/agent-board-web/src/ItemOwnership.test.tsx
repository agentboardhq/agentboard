import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { Api } from './api'
import { ItemOwnership } from './ItemOwnership'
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
