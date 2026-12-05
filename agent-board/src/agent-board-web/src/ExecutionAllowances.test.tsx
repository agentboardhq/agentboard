import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'

import {afterEach,test,expect,vi} from 'vitest'

import type {Api} from './api'

import {ExecutionAllowances} from './ExecutionAllowances'

afterEach(cleanup)

const ledger={ledgerVersion:1,originalTeamTurns:1,originalCommittedTurns:1,originalMembers:[{agentId:'worker',originalTurns:1}],baseline:{members:[{agentId:'worker',consumedFloor:1,unknownHistory:false}]},grants:[{grant:{id:'g1',agentId:'worker',additionalTurns:1,additionalTeamTurns:1,expectedVersion:1,expiresAt:'2026-10-03T12:00:00Z',reason:'Reviewed extra turn',runtimeRevisionId:'r1'},state:'proposed',allocatedSlack:0,everApproved:false,chargedTurns:0,remainingTurns:0}],events:[]}

async function load(){fireEvent.change(screen.getByLabelText('Original enrollment plan ID'),{target:{value:'plan1'}});fireEvent.click(screen.getByText('Load allowance ledger'));await screen.findByText('Reviewed extra turn')}

test('only the operator can approve an exact allowance and conflicts remain visible',async()=>{

 const api=vi.fn(async(_path:string,init?:RequestInit)=>{if(init)throw new Error('Ledger version changed');return ledger})

 const view=render(<ExecutionAllowances api={api as Api} isAdmin={false}/>);await load();expect(screen.queryByText('Approve this exact allowance')).toBeNull();view.unmount()

 render(<ExecutionAllowances api={api as Api} isAdmin/>);await load();fireEvent.click(screen.getByText('Approve this exact allowance'))

 await screen.findByRole('alert');expect(screen.getByRole('alert').textContent).toContain('Ledger version changed')

 await waitFor(()=>expect(api.mock.calls.some(([p,i])=>p.endsWith('/g1/decision')&&i?.body===JSON.stringify({decision:'approve'}))).toBe(true))

 console.log('Verified: only operator sees exact grant controls and stale-version failure is visible.')

})

test('unknown usage and charged turns are displayed without promising worker activation',async()=>{

 const api=vi.fn(async()=>({...ledger,baseline:{members:[{agentId:'worker',consumedFloor:1,unknownHistory:true}]},grants:[{...ledger.grants[0],state:'revoked',chargedTurns:1,remainingTurns:0}]}))

 render(<ExecutionAllowances api={api as Api} isAdmin={false}/>)

 fireEvent.change(screen.getByLabelText('Original enrollment plan ID'),{target:{value:'plan1'}});fireEvent.click(screen.getByText('Load allowance ledger'))

 await screen.findByText(/Unknown history — execution blocked/)

 expect(screen.getByText('1 turns charged · 0 unspent turns in this grant')).toBeTruthy()

 expect(screen.getByText(/Approval does not start a worker/)).toBeTruthy()

 console.log('Verified: unknown history stays blocked and revoked grants retain charged usage.')

})

function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(yes=>resolve=yes);return {promise,resolve}}

test('pending allowance submission cannot accept then erase a later proposal',async()=>{
 const pending=deferred<unknown>()
 const api=vi.fn(async(_path:string,init?:RequestInit)=>init?pending.promise:ledger)
 render(<ExecutionAllowances api={api as Api} isAdmin/>)
 const input=screen.getByLabelText('Reviewed allowance JSON') as HTMLTextAreaElement
 fireEvent.change(input,{target:{value:'{"planId":"plan1","reason":"first"}'}})
 fireEvent.submit(input.closest('form')!)
 const acceptsTyping=!input.disabled
 if(acceptsTyping)fireEvent.change(input,{target:{value:'{"planId":"plan2","reason":"second"}'}})
 await act(async()=>pending.resolve({}))
 if(acceptsTyping)expect(input.value).toBe('{"planId":"plan2","reason":"second"}')
 else expect(input.value).toBe('')
 console.log('Verified: pending allowance submission cannot erase a second proposal entered after the request started.')
})

test('saved allowance decisions remain acknowledged when refresh fails and recovery never posts again',async()=>{
 let reads=0
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{
  if(init)return {}
  if(++reads===2)throw new Error('Ledger unavailable')
  return ledger
 })
 render(<ExecutionAllowances api={api as Api} isAdmin/>);await load()
 fireEvent.click(screen.getByText('Approve this exact allowance'))
 await screen.findByText(/Decision saved/)
 await screen.findByRole('alert')
 expect(screen.queryByText('Approve this exact allowance')).toBeNull()
 fireEvent.click(screen.getByText('Load allowance ledger'))
 await screen.findByText('Reviewed extra turn')
 expect(api.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1)
 console.log('Verified: a saved allowance decision has a durable receipt and retry loads the ledger without repeating approval.')
})

test('loading a ledger locks its plan context until the read settles',async()=>{
 const pending=deferred<typeof ledger>()
 const api=vi.fn(async()=>pending.promise)
 render(<ExecutionAllowances api={api as Api} isAdmin={false}/>)
 const input=screen.getByLabelText('Original enrollment plan ID') as HTMLInputElement
 fireEvent.change(input,{target:{value:'plan1'}})
 fireEvent.click(screen.getByText('Load allowance ledger'))
 expect(input.disabled).toBe(true)
 expect(screen.getByRole('status').textContent).toContain('Loading allowance ledger')
 await act(async()=>pending.resolve(ledger))
 expect(input.disabled).toBe(false)
 expect(screen.getByText('Plan: plan1')).toBeTruthy()
 console.log('Verified: an in-flight ledger read keeps the plan fixed and labels the returned ledger with that plan.')
})

test('baseline acknowledgement survives ledger failure and a rejected submission retains its evidence',async()=>{
 let rejectWrite=false
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{if(init){if(rejectWrite)throw new Error('Ledger conflict');return {}}throw new Error('Read unavailable')})
 render(<ExecutionAllowances api={api as Api} isAdmin/>)
 const input=screen.getByLabelText('Reviewed allowance JSON') as HTMLTextAreaElement
 fireEvent.change(screen.getByLabelText('Record type'),{target:{value:'baselines'}})
 fireEvent.change(input,{target:{value:'{"planId":"plan1"}'}})
 fireEvent.submit(input.closest('form')!)
 await screen.findByText('Reviewed baseline recorded.')
 await screen.findByRole('alert')
 expect(input.value).toBe('')
 rejectWrite=true
 fireEvent.change(input,{target:{value:'{"planId":"plan1","reason":"retry evidence"}'}})
 fireEvent.submit(input.closest('form')!)
 await screen.findByText('Ledger conflict')
 expect(input.value).toContain('retry evidence')
 expect(screen.queryByText('Reviewed baseline recorded.')).toBeNull()
 expect(api.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(2)
 console.log('Verified: baseline acknowledgement is distinct from ledger failure; rejected writes retain evidence without replay or a stale success receipt.')
})
