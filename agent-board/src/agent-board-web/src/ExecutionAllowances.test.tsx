import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'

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
