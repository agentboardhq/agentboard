import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { Connections, type Connection } from './Connections'

afterEach(cleanup)
const row: Connection = {id:'b1c7bb9d-1275-4e8d-b705-706e6b836f00',name:'Partner Slack',provider:'slack',tenant:'T001',
  project:'agentboard',bridgeAgent:'bridge',credentialRef:'slack-partner',resources:['C001'],grants:[],
  state:'configured',version:1,updatedAt:'2026-09-28T00:00:00Z',adapterStatus:'not-installed'}
function setup(write?: (payload: unknown) => Connection) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (init) return write?.(JSON.parse(String(init.body))) || row
    if (path.startsWith('/connections')) return {items:[row],hasMore:false,nextCursor:row.id}
    if (path === '/projects') return {items:[{id:'agentboard',name:'AgentBoard'}]}
    if (path === '/roster') return {agents:[{id:'bridge'},{id:'reader'}]}
    throw new Error('Unexpected path '+path)
  })
}
test('non-admin cannot load account configuration', () => {
  const api=setup();render(<Connections api={api as Api} isAdmin={false}/>)
  expect(screen.getByText(/require workspace administration/)).toBeTruthy()
  expect(api).not.toHaveBeenCalled()
  console.log('Verified: non-admin view does not fetch operator connection settings.')
})
test('operator sees honest status and saves exact per-agent operation and resource grants', async () => {
  let payload: Record<string, unknown> | undefined
  const api=setup(p=>{payload=p as Record<string,unknown>;return {...row,...payload,version:2} as Connection})
  render(<Connections api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByText('Partner Slack'))
  expect(screen.getAllByText(/Adapter not installed/).length).toBeGreaterThan(0)
  fireEvent.click(screen.getByText('Add agent permission'))
  fireEvent.change(screen.getByLabelText('Agent'),{target:{value:'reader'}})
  fireEvent.click(screen.getByLabelText('create tasks'))
  fireEvent.click(screen.getByText('Save settings'))
  await screen.findByText('Settings saved. Provider execution is not enabled.')
  expect(payload?.grants).toEqual([{agent:'reader',actions:['read','create'],resources:['C001']}])
  expect(payload?.expectedVersion).toBe(1)
  expect(payload).not.toHaveProperty('adapterStatus')
  expect(payload).not.toHaveProperty('version')
  console.log('Verified: saving preserves explicit per-agent grants without sending server-owned fields or enabling adapters.')
})
test('a stale edit error preserves the draft and does not claim success', async () => {
  const api=setup(()=>{throw new Error('Settings changed. Reload before editing.')})
  render(<Connections api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByText('Partner Slack'))
  fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Draft not lost'}})
  fireEvent.click(screen.getByText('Save settings'))
  await waitFor(()=>expect(screen.getByRole('alert').textContent).toContain('Settings changed'))
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Draft not lost')
  expect(screen.queryByText('Settings saved. Provider execution is not enabled.')).toBeNull()
  console.log('Verified: conflicts retain unsaved work and do not report a successful save.')
})



test('revoking a connection remains possible after a granted agent leaves the roster', async () => {
  const retired = {agent:'retired-agent',actions:['read'],resources:['C001']}
  let saved: Record<string, unknown> | undefined
  const base = setup(p=>{saved=p as Record<string,unknown>;return {...row,grants:[retired],state:'revoked'}})
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (!init && path.startsWith('/connections')) return {items:[{...row,grants:[retired]}],hasMore:false,nextCursor:row.id}
    return base(path,init)
  })
  render(<Connections api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByText('Partner Slack'))
  expect((screen.getByLabelText('Agent') as HTMLSelectElement).value).toBe('retired-agent')
  fireEvent.change(screen.getByLabelText('State'),{target:{value:'revoked'}})
  expect((screen.getByText('Save settings').closest('form') as HTMLFormElement).checkValidity()).toBe(true)
  fireEvent.click(screen.getByText('Save settings'))
  await screen.findByText('Settings saved. Provider execution is not enabled.')
  expect(saved?.state).toBe('revoked')
  expect(saved?.grants).toEqual([retired])
  console.log('Verified: missing roster entries remain visible and do not prevent local revocation.')
})


for(const failed of ['/connections?limit=100','/projects','/roster']){
 test(`initial ${failed} failure has a complete read-only retry instead of an empty configuration claim`,async()=>{
  let fail=true;const base=setup()
  const api=vi.fn(async(path:string,options?:RequestInit)=>{if(path===failed&&fail)throw new Error('Temporary read failure');return base(path,options)})
  render(<Connections api={api as Api} isAdmin/>)
  await screen.findByRole('button',{name:'Retry connection settings'})
  expect(screen.queryByText('No connections configured.')).toBeNull()
  expect(screen.getByLabelText('Name').closest('fieldset')!.disabled).toBe(true)
  const count=api.mock.calls.length;fail=false
  fireEvent.click(screen.getByRole('button',{name:'Retry connection settings'}))
  await screen.findByText('Partner Slack')
  expect(api.mock.calls.slice(count).map(([p])=>p)).toEqual(expect.arrayContaining(['/connections?limit=100','/projects','/roster']))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByLabelText('Name').closest('fieldset')!.disabled).toBe(false)
  expect(api.mock.calls.every(([,options])=>!options)).toBe(true)
  console.log('Verified: failed setup reads retry all three dependencies, recover the form, and never write settings or claim an empty account list.')
 })
}

test('account refresh recovery retains a successful save receipt without repeating its write',async()=>{
 let fail=false;const base=setup()
 const api=vi.fn(async(path:string,options?:RequestInit)=>{
  if(options){fail=true;return {...row,version:2}}
  if(path.startsWith('/connections')&&fail)throw new Error('List unavailable')
  return base(path,options)
 })
 render(<Connections api={api as Api} isAdmin/>)
 fireEvent.click(await screen.findByText('Partner Slack'))
 fireEvent.click(screen.getByRole('button',{name:'Save settings'}))
 await screen.findByText(/Settings were saved, but the account list/)
 expect(screen.getByText('Settings saved. Provider execution is not enabled.')).toBeTruthy()
 fail=false;fireEvent.click(screen.getByRole('button',{name:'Refresh accounts'}))
 await waitFor(()=>expect(screen.queryByRole('alert')).toBeNull())
 expect(screen.getByText('Settings saved. Provider execution is not enabled.')).toBeTruthy()
 expect(api.mock.calls.filter(([,options])=>options)).toHaveLength(1)
 console.log('Verified: refresh-only recovery clears read errors, keeps the acknowledged save receipt and never resubmits the write.')
})

test('connection draft changes require explicit discard before replacing the editor',async()=>{
 const api=setup();const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{
  render(<Connections api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByText('Partner Slack'))
  fireEvent.change(screen.getByLabelText('Name'),{target:{value:'Unfinished account settings'}})
  fireEvent.click(screen.getByRole('button',{name:'New connection'}))
  expect(confirm).toHaveBeenCalled()
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Unfinished account settings')
  fireEvent.click(screen.getByText('Partner Slack'))
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Unfinished account settings')
  confirm.mockReturnValue(true)
  fireEvent.click(screen.getByRole('button',{name:'New connection'}))
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('')
  console.log('Verified: account selection and New connection preserve drafts until discard is accepted.')
 }finally{confirm.mockRestore()}
})


test('connection metadata and grants report pending work until reverted or acknowledged',async()=>{
 const report=vi.fn(),api=setup();render(<Connections api={api as Api} isAdmin onDirty={report}/>)
 fireEvent.click(await screen.findByText('Partner Slack'))
 expect(report).toHaveBeenLastCalledWith(false)
 fireEvent.change(screen.getByLabelText('State'),{target:{value:'paused'}})
 expect(report).toHaveBeenLastCalledWith(true)
 fireEvent.change(screen.getByLabelText('State'),{target:{value:'configured'}})
 expect(report).toHaveBeenLastCalledWith(false)
 fireEvent.change(screen.getByLabelText('Allowed resource IDs'),{target:{value:'C001\nC002'}})
 expect(report).toHaveBeenLastCalledWith(true)
 fireEvent.change(screen.getByLabelText('Allowed resource IDs'),{target:{value:'C001'}})
 expect(report).toHaveBeenLastCalledWith(false)
 fireEvent.click(screen.getByRole('button',{name:'Add agent permission'}))
 expect(report).toHaveBeenLastCalledWith(true)
 fireEvent.click(screen.getByRole('button',{name:'Remove grant 1'}))
 expect(report).toHaveBeenLastCalledWith(false)
 console.log('Verified: metadata, resource and grant-only changes participate in dirty reporting; returning to baseline clears it.')
})

test('pending connection saves keep the editor retained and acknowledge without a discard prompt',async()=>{
 let finish!:(value:Connection)=>void;const report=vi.fn(),base=setup()
 const api=vi.fn((path:string,options?:RequestInit)=>options?new Promise<Connection>(resolve=>{finish=resolve}):base(path,options))
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 try{
  render(<Connections api={api as Api} isAdmin onDirty={report}/>)
  fireEvent.click(await screen.findByText('Partner Slack'))
  fireEvent.click(screen.getByRole('button',{name:'Save settings'}))
  expect(report).toHaveBeenLastCalledWith(true)
  expect((screen.getByRole('button',{name:'New connection'}) as HTMLButtonElement).disabled).toBe(true)
  await act(async()=>finish({...row,version:2}))
  await screen.findByText('Settings saved. Provider execution is not enabled.')
  await waitFor(()=>expect(report).toHaveBeenLastCalledWith(false))
  expect(confirm).not.toHaveBeenCalled()
  expect(api.mock.calls.filter(([,options])=>options)).toHaveLength(1)
  console.log('Verified: an unchanged but pending save retains its editor; acknowledgement resets baseline without asking to discard or repeating the write.')
 }finally{confirm.mockRestore()}
})
