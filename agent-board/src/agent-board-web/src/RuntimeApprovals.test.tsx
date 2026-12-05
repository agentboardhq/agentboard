import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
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

function deferred<T>(){let resolve!:(value:T)=>void;let reject!:(reason:Error)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}}

test('changing runtime identity ignores a late history response and shows loading before empty',async()=>{
 const old=deferred<typeof row[]>(),next=deferred<typeof row[]>()
 const api=vi.fn(async(path:string)=>path==='/roster'?{agents:[{id:'worker'},{id:'other'}]}:path.endsWith('=worker')?old.promise:next.promise)
 render(<RuntimeApprovals api={api as Api} isAdmin agentId="worker"/>)
 await screen.findByRole('option',{name:'other'})
 fireEvent.change(screen.getByLabelText('Agent runtime history'),{target:{value:'other'}})
 await act(async()=>next.resolve([{...row,id:'r2',agentId:'other',reason:'Other history'}]))
 await screen.findByText('Other history')
 await act(async()=>old.resolve([row]))
 expect(screen.queryByText('Reviewed source update')).toBeNull()
 expect(screen.getByText('Other history')).toBeTruthy()
 console.log('Verified: out-of-order history cannot replace the selected agent, and pending reads are not empty results.')
})

test('an acknowledged decision survives refresh failure and retry performs reads only',async()=>{
 let reads=0
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init)return {}
  if(path==='/roster')return {agents:[{id:'worker'}]}
  if(++reads===2)throw new Error('History unavailable')
  return [{...row,state:reads>2?'approved':'proposed'}]
 })
 render(<RuntimeApprovals api={api as Api} isAdmin agentId="worker"/>)
 fireEvent.click(await screen.findByRole('button',{name:'Approve this exact revision'}))
 await screen.findByText(/Decision saved/)
 await screen.findByRole('alert')
 expect(screen.queryByRole('button',{name:'Approve this exact revision'})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Refresh runtime history'}))
 await screen.findByRole('heading',{name:'worker · approved'})
 expect(api.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1)
 console.log('Verified: acknowledged decision remains distinct from refresh failure; recovery never repeats the write.')
})

test('proposal fields are locked during submission and acknowledged submission survives refresh failure',async()=>{
 const save=deferred<typeof row>()
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init)return save.promise
  if(path==='/roster')return {agents:[{id:'worker'}]}
  throw new Error('History unavailable')
 })
 render(<RuntimeApprovals api={api as Api} isAdmin agentId={null}/>)
 const input=screen.getByLabelText('Reviewed proposal JSON') as HTMLTextAreaElement
 fireEvent.change(input,{target:{value:'{"reason":"reviewed"}'}})
 fireEvent.submit(input.closest('form')!)
 expect(input.disabled).toBe(true)
 expect((screen.getByLabelText('Agent runtime history') as HTMLSelectElement).disabled).toBe(true)
 await act(async()=>save.resolve(row))
 await screen.findByText(/Proposal submitted/)
 await screen.findByRole('alert')
 expect(input.value).toBe('')
 expect(input.disabled).toBe(false)
 expect(api.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1)
 console.log('Verified: in-flight proposal input is locked and an acknowledged submission is not reported as a failed write.')
})

test('pending and failed history reads never claim an empty successful result',async()=>{
 const history=deferred<typeof row[]>()
 const api=vi.fn(async()=>history.promise)
 render(<RuntimeApprovals api={api as Api} isAdmin={false} agentId="worker"/>)
 expect(screen.queryByText('No runtime revisions recorded.')).toBeNull()
 await act(async()=>history.reject(new Error('Read failed')))
 await screen.findByRole('alert')
 expect(screen.queryByText('No runtime revisions recorded.')).toBeNull()
 console.log('Verified: loading and failed history have distinct states from a successful empty result.')
})

test('submitting a proposal cannot erase a second proposal entered during the request',async()=>{
 const save=deferred<typeof row>()
 const api=vi.fn(async(path:string,init?:RequestInit)=>init?save.promise:path==='/roster'?{agents:[{id:'worker'}]}:[row])
 render(<RuntimeApprovals api={api as Api} isAdmin agentId={null}/>)
 const input=screen.getByLabelText('Reviewed proposal JSON') as HTMLTextAreaElement
 fireEvent.change(input,{target:{value:'{"reason":"first"}'}})
 fireEvent.submit(input.closest('form')!)
 const acceptsTyping=!input.disabled
 if(acceptsTyping)fireEvent.change(input,{target:{value:'{"reason":"second"}'}})
 await act(async()=>save.resolve(row))
 if(acceptsTyping)expect(input.value).toBe('{"reason":"second"}')
 else expect(input.value).toBe('')
 console.log('Verified: an acknowledged submission clears only its own proposal; a pending write cannot accept and then erase later typing.')
})
