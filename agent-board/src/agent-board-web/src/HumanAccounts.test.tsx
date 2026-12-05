import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { HumanAccounts } from './HumanAccounts'
afterEach(cleanup)
beforeEach(()=>{HTMLDialogElement.prototype.showModal=function(){this.open=true};HTMLDialogElement.prototype.close=function(){this.open=false}})
const local={agentId:null,isAdmin:true,humanId:'local',humanName:'Local administrator',localAdminToken:true}
test('local administration creates named accounts and never exposes a password after success',async()=>{
  const calls:{path:string;body:unknown}[]=[]
  const api=vi.fn(async(path:string,init?:RequestInit)=>{
    if(init?.body)calls.push({path,body:JSON.parse(String(init.body))})
    return ['/auth/accounts','/auth/legacy-users'].includes(path)&&(!init||init.method==='GET')?[]:{}
  }) as Api
  render(<HumanAccounts api={api} caller={local} mode="administration" onClose={()=>{}} onLogout={()=>{}}/>)
  fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Pat'}})
  fireEvent.change(screen.getByLabelText('Email'),{target:{value:'pat@example.test'}})
  fireEvent.change(screen.getByLabelText('Initial password'),{target:{value:'initial-test-password'}})
  fireEvent.click(screen.getByRole('button',{name:'Create account'}))
  await screen.findByText(/Account created/)
  expect(calls[0]).toEqual({path:'/auth/accounts',body:{name:'Pat',email:'pat@example.test',password:'initial-test-password',isAdmin:false}})
  expect((screen.getByLabelText('Initial password') as HTMLInputElement).value).toBe('')
  console.log('Verified: local administration provisions member accounts by default and clears the initial password after success.')
})
test('members change their password without seeing administrator controls and then sign out',async()=>{
  const api=vi.fn(async()=>undefined) as Api,onLogout=vi.fn()
  render(<HumanAccounts api={api} caller={{agentId:null,isAdmin:false,humanId:'person',humanName:'Pat'}} onClose={()=>{}} onLogout={onLogout}/>)
  expect(screen.queryByText('Create a human account')).toBeNull()
  fireEvent.change(screen.getByLabelText('Current password'),{target:{value:'old-test-password'}})
  fireEvent.change(screen.getByLabelText('New password'),{target:{value:'new-test-password'}})
  fireEvent.click(screen.getByText('Change password and sign out'))
  await waitFor(()=>expect(onLogout).toHaveBeenCalledOnce())
  expect(api).toHaveBeenCalledWith('/auth/password',{method:'POST',body:JSON.stringify({currentPassword:'old-test-password',password:'new-test-password'})})
  console.log('Verified: members get only their password controls and leave the revoked session after a successful change.')
})

test('personal administrator settings do not read or expose other accounts',async()=>{
 const api=vi.fn(async()=>({inboxId:'own',linked:false,version:0,name:'Own',nativeInboxUsed:true})) as Api
 render(<HumanAccounts api={api} caller={{...local,localAdminToken:false}} onClose={()=>{}} onLogout={()=>{}}/>)
 await screen.findByText(/Your account inbox already contains conversations/)
 expect(screen.queryByText('Create a human account')).toBeNull()
 expect(screen.queryByText('Legacy agent sponsors')).toBeNull()
 expect(vi.mocked(api).mock.calls.some(([path])=>path==='/auth/accounts'||path==='/auth/legacy-users')).toBe(false)
 console.log('Verified: My account remains personal even for administrators and makes no people-management reads.')
})
test('people administration exposes account management without personal password or inbox controls',async()=>{
 const api=vi.fn(async()=>[]) as Api
 render(<HumanAccounts api={api} caller={{...local,localAdminToken:false}} mode="administration" onClose={()=>{}} onLogout={()=>{}}/>)
 await screen.findByRole('heading',{name:'People'})
 expect(screen.getByText('Create a human account')).toBeTruthy()
 expect(screen.queryByLabelText('Current password')).toBeNull()
 expect(vi.mocked(api).mock.calls.some(([path])=>path==='/auth/inbox-link')).toBe(false)
 expect(screen.queryByRole('dialog')).toBeNull()
 console.log('Verified: People is a dedicated administration page without personal inbox or password controls.')
})
test('members cannot use the people route to load account administration',()=>{
 const api=vi.fn() as Api
 render(<HumanAccounts api={api} caller={{agentId:null,isAdmin:false,humanId:'member'}} mode="administration" onClose={()=>{}} onLogout={()=>{}}/>)
 expect(screen.getByRole('alert').textContent).toContain('requires a board administrator')
 expect(api).not.toHaveBeenCalled()
 console.log('Verified: direct People navigation grants no account-management access.')
})
