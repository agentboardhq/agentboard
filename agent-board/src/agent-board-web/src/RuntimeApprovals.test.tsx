import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {afterEach,test,expect,vi} from 'vitest'
import type {Api} from './api'
import {RuntimeApprovals} from './RuntimeApprovals'
afterEach(cleanup)
const row={id:'r1',agentId:'worker',reason:'Reviewed source update',state:'proposed',manifestSha256:'a'.repeat(64),expectedPreviousId:null,legacyUnknownProvenance:true,acknowledgement:null,manifest:{effectiveLimits:{lifetimeTurns:1,turnTimeoutSeconds:60},sourceManifestSha256:'b'.repeat(64)}}
test('only operator approves the exact revision and a conflict remains visible',async()=>{
 const api=vi.fn(async(path:string,init?:RequestInit)=>{if(init)throw new Error('Current revision changed');return path==='/roster'?{agents:[{id:'worker'}]}:[row]})
 const view=render(<RuntimeApprovals api={api as Api} isAdmin={false} agentId="worker"/>);await screen.findByText('Reviewed source update');expect(screen.queryByText('Approve this exact revision')).toBeNull();view.unmount()
 render(<RuntimeApprovals api={api as Api} isAdmin agentId="worker"/>);fireEvent.click(await screen.findByText('Approve this exact revision'))
 await screen.findByRole('alert');expect(screen.getByRole('alert').textContent).toContain('Current revision changed')
 await waitFor(()=>expect(api.mock.calls.some(([path,init])=>path.endsWith('/r1/decision')&&init?.body===JSON.stringify({decision:'approve'}))).toBe(true))
 console.log('Verified: exact operator approval, no agent approval control and stale-revision error without false success.')
})
test('exhausted host acknowledgement is labelled as self-reported consumed allowance',async()=>{
 const api=vi.fn(async()=>[{...row,state:'approved',acknowledgement:{attemptsAfter:1,lifetimeLimitAfter:1}}])
 render(<RuntimeApprovals api={api as Api} isAdmin={false} agentId="worker"/>);await screen.findByText(/1\/1 turns consumed \(self-reported\)/)
 expect(screen.getByText(/does not start a worker/)).toBeTruthy()
 console.log('Verified: acknowledgement shows consumed allowance and never promises a running worker.')
})
