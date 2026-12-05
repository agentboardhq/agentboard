import {render,screen,fireEvent,cleanup,waitFor} from '@testing-library/react'
import {test,expect,vi,afterEach} from 'vitest'
import {ProjectResponsibilities} from './ProjectResponsibilities'
import type {Api} from './api'
afterEach(cleanup)
const roles=[{role:'validator',responsibility:'Verify independently.'}]
function fixture(fail=false){
 let items:{agentId:string;role:string}[]=[]
 return vi.fn(async(path:string,init?:RequestInit)=>{
  if(init){if(fail)throw Error('offline');items=init.method==='POST'?[JSON.parse(init.body as string)]:[];return {}}
  if(path==='/roles')return {roles};if(path==='/roster')return {agents:[{id:'self'},{id:'other'}]};return {items}
 })
}
test('administrators assign and remove an exact project responsibility using published vocabulary',async()=>{
 const api=fixture();render(<ProjectResponsibilities api={api as Api} project="demo" caller={{isAdmin:true}}/>);
 await screen.findByText('No agent responsibilities assigned.')
 fireEvent.change(screen.getByLabelText('Agent'),{target:{value:'other'}});fireEvent.change(screen.getByLabelText('Responsibility'),{target:{value:'validator'}})
 fireEvent.click(screen.getByText('Assign responsibility'));await screen.findByText('Remove validator from other')
 expect(api).toHaveBeenCalledWith('/projects/demo/roles',{method:'POST',body:JSON.stringify({agentId:'other',role:'validator'})})
 fireEvent.click(screen.getByText('Remove validator from other'));fireEvent.click(screen.getByText('Confirm removal'));await screen.findByText('No agent responsibilities assigned.')
 expect(api).toHaveBeenCalledWith('/projects/demo/roles/other/validator',{method:'DELETE'})
 console.log('Verified: exact project-agent-role mutation and refreshed confirmed state.')
})
test('non-admin agents may label only themselves while ordinary humans have read-only responsibility lists',async()=>{
 const api=fixture();const {rerender}=render(<ProjectResponsibilities api={api as Api} project="demo" caller={{isAdmin:false,agentId:'self'}}/>);
 await screen.findByLabelText('Agent');expect(screen.queryByRole('option',{name:'other'})).toBeNull();expect(screen.getByRole('option',{name:'self'})).toBeTruthy()
 rerender(<ProjectResponsibilities api={api as Api} project="demo" caller={{isAdmin:false}}/>);
 expect(screen.queryByText('Assign responsibility')).toBeNull()
 console.log('Verified: responsibility labels do not expand the self-or-admin edit gate.')
})
test('uncertain writes are not replayed and changing projects hides prior project responsibilities',async()=>{
 const api=fixture(true);const {rerender}=render(<ProjectResponsibilities api={api as Api} project="demo" caller={{isAdmin:true}}/>);
 await screen.findByLabelText('Agent');fireEvent.change(screen.getByLabelText('Agent'),{target:{value:'self'}});fireEvent.change(screen.getByLabelText('Responsibility'),{target:{value:'validator'}})
 fireEvent.click(screen.getByText('Assign responsibility'));await screen.findByRole('alert');expect(screen.queryByText('Assign responsibility')).toBeNull();expect(screen.queryByText('Responsibility assigned.')).toBeNull()
 fireEvent.click(screen.getByText('Refresh responsibilities'));await screen.findByLabelText('Agent')
 expect(api.mock.calls.filter(c=>c[1]).length).toBe(1)
 rerender(<ProjectResponsibilities api={api as Api} project="next" caller={{isAdmin:true}}/>);
 await waitFor(()=>expect(api).toHaveBeenCalledWith('/projects/next/roles'))
 console.log('Verified: read recovery never retries a write and project changes reload the proper scope.')
})

 test.each([false,true])('acknowledged responsibility changes keep a receipt when read-back fails (remove=%s)',async(remove)=>{
 let saved=false,failRead=true
 const call=vi.fn(async(path:string,init?:RequestInit)=>{
 if(init){saved=true;return {}}
 if(path==='/roles')return {roles};if(path==='/roster')return {agents:[{id:'self'}]}
 if(saved&&failRead)throw Error('Responsibility read unavailable')
 return {items:(remove?!saved:saved)?[{agentId:'self',role:'validator'}]:[]}
 })
 const view=render(<ProjectResponsibilities api={call as Api} project="p" caller={{isAdmin:true}}/>)
 await screen.findByLabelText('Agent')
 if(remove){fireEvent.click(screen.getByRole('button',{name:'Remove validator from self'}));fireEvent.click(screen.getByRole('button',{name:'Confirm removal'}))}
 else {fireEvent.change(screen.getByLabelText('Agent'),{target:{value:'self'}});fireEvent.change(screen.getByLabelText('Responsibility'),{target:{value:'validator'}});fireEvent.click(screen.getByRole('button',{name:'Assign responsibility'}))}
 const receipt=remove?'Responsibility removed.':'Responsibility assigned.'
 await screen.findByText(receipt)
 expect((await screen.findByRole('alert')).textContent).toContain('Responsibility read unavailable')
 fireEvent.click(screen.getByRole('button',{name:'Refresh responsibilities'}));await screen.findByRole('alert')
 expect(screen.getByText(receipt)).toBeTruthy()
 failRead=false;fireEvent.click(screen.getByRole('button',{name:'Refresh responsibilities'}));await screen.findByLabelText('Agent')
 expect(screen.getByText(receipt)).toBeTruthy()
 expect(call.mock.calls.filter(([,init])=>init)).toHaveLength(1)
 view.rerender(<ProjectResponsibilities api={call as Api} project="next" caller={{isAdmin:true}}/>)
 await waitFor(()=>expect(call).toHaveBeenCalledWith('/projects/next/roles'));expect(screen.queryByText(receipt)).toBeNull()
 console.log('Verified: responsibility assignment/removal acknowledgement survives read-back failure and retry never repeats the write.')
 })
