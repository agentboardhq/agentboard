// The per-identity upload panel (#430). The server enforces who may upload and who may change it; what is
// guarded here is the panel's honesty: it leads with the effective answer, never presents 'allow' as a way
// past the board switch, offers the control only to a caller the server could accept, and after a refused
// save shows what is stored now while keeping what the administrator chose.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api, IdentityUploadPolicy, WhoAmI } from './api'
import { UploadPermission } from './UploadPermission'

afterEach(cleanup)

const agent: WhoAmI = { agentId: 'agent-two', isAdmin: false }
const admin: WhoAmI = { agentId: null, isAdmin: true, humanId: '7b1c5c1e-0000-4000-8000-000000000042' }
const member: WhoAmI = { agentId: null, isAdmin: false, humanId: '7b1c5c1e-0000-4000-8000-000000000043' }
const policy = (over: Partial<IdentityUploadPolicy> = {}): IdentityUploadPolicy => ({
  principal: 'agent:agent-two', mode: 'inherit', version: 0, updatedBy: null, updatedAt: null,
  boardState: 'enabled', uploadsAllowed: true, reason: null, ...over })
const open = () => fireEvent.click(screen.getByText(/^Uploads/))

test('reads only when opened, leads with the answer, and gives an agent no control', async () => {
  const api = vi.fn(async () => policy())
  render(<UploadPermission api={api as unknown as Api} principal="agent:agent-two" label="agent-two" caller={agent}/>)
  expect(api, 'a closed panel costs no request').not.toHaveBeenCalled()
  open()
  await screen.findByText('agent-two can upload while uploads are on for the board.')
  expect(api).toHaveBeenCalledWith('/uploads/policy/identities/agent%3Aagent-two')
  expect(screen.getByText(/· allowed/)).toBeDefined()
  expect(screen.queryByText('Save'), 'an agent is not offered a save its token would be refused on').toBeNull()
  expect(screen.getByText(/can read this but never change it, its own included/)).toBeDefined()
  console.log('Verified: lazy read; the effective answer first; an agent sees its answer and no control.')
})

test('a denial and a board switch that is off each say why, and allow never reads as a way past the switch', async () => {
  const answers = [
    [policy({ mode: 'deny', uploadsAllowed: false, reason: 'uploads-denied-for-identity' }), /turned uploads off for agent-two/],
    [policy({ mode: 'allow', boardState: 'disabled', uploadsAllowed: false, reason: 'uploads-disabled' }), /off for the whole board, so agent-two cannot upload whatever its own setting says/],
    [policy({ boardState: 'unconfigured', uploadsAllowed: false, reason: 'uploads-unconfigured' }), /until an administrator chooses/],
  ] as const
  for (const [answer, sentence] of answers) {
    render(<UploadPermission api={vi.fn(async () => answer) as unknown as Api} principal="agent:agent-two" label="agent-two" caller={member}/>)
    open()
    await screen.findByText(sentence)
    expect(screen.getByText(/· refused/)).toBeDefined()
    cleanup()
  }
  render(<UploadPermission api={vi.fn(async () => policy({ mode: 'allow' })) as unknown as Api} principal="agent:agent-two" label="agent-two" caller={member}/>)
  open()
  await screen.findByText(/no effect yet: it cannot override the board switch/)
  expect(screen.getByText('An administrator changes this.'), 'a member is told who can').toBeDefined()
  console.log('Verified: deny, board-disabled and unconfigured each give their reason; allow is labelled as no override.')
})

test('an administrator saves against the version it read and sees the stored answer', async () => {
  let stored = policy()
  const api = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body))
      stored = policy({ mode: body.mode, version: stored.version + 1, uploadsAllowed: body.mode !== 'deny',
        reason: body.mode === 'deny' ? 'uploads-denied-for-identity' : null, updatedBy: 'human:' + admin.humanId })
      return { principal: stored.principal, mode: stored.mode, version: stored.version, updatedBy: stored.updatedBy, updatedAt: null }
    }
    return stored
  })
  render(<UploadPermission api={api as unknown as Api} principal="agent:agent-two" label="agent-two" caller={admin}/>)
  open()
  const select = await screen.findByLabelText('Change to') as HTMLSelectElement
  expect((screen.getByText('Save') as HTMLButtonElement).disabled, 'nothing to save until the choice differs').toBe(true)
  fireEvent.change(select, { target: { value: 'deny' } })
  fireEvent.click(screen.getByText('Save'))
  await screen.findByText(/turned uploads off for agent-two/)
  const put = api.mock.calls.find(([, init]) => init?.method === 'PUT')!
  expect(JSON.parse(String(put[1]!.body))).toEqual({ expectedVersion: 0, mode: 'deny' })
  console.log('Verified: an administrator saves {expectedVersion, mode} and the panel re-reads the effective answer.')
})

test('a refused save shows the reason and what is stored now, keeping the administrator\'s choice', async () => {
  let reads = 0
  const api = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') throw new Error('This principal\'s upload setting changed since it was read. Read it again before choosing.')
    reads += 1
    return reads === 1 ? policy() : policy({ mode: 'deny', version: 3, uploadsAllowed: false, reason: 'uploads-denied-for-identity' })
  })
  render(<UploadPermission api={api as unknown as Api} principal="agent:agent-two" label="agent-two" caller={admin}/>)
  open()
  const select = await screen.findByLabelText('Change to') as HTMLSelectElement
  fireEvent.change(select, { target: { value: 'allow' } })
  fireEvent.click(screen.getByText('Save'))
  await screen.findByText(/changed since it was read/)
  await screen.findByText(/turned uploads off for agent-two/)
  expect(select.value, 'the refused choice is still there to resubmit').toBe('allow')
  console.log('Verified: a 409 is shown, the panel re-reads the current answer, and the chosen mode is kept.')
})


test('acknowledged upload permission saves remain successful when effective-policy refresh fails', async () => {
 let reads=0, recover=false
 const api=vi.fn(async (_path:string, init?:RequestInit)=>{
  if(init?.method==='PUT')return {principal:policy().principal,mode:'deny',version:1,updatedBy:null,updatedAt:null}
  if(++reads===1)return policy()
  if(!recover)throw new Error('Read unavailable')
  return policy({mode:'deny',version:1,uploadsAllowed:false,reason:'uploads-denied-for-identity'})
 })
 render(<UploadPermission api={api as unknown as Api} principal="agent:agent-two" label="agent-two" caller={admin} embedded/>)
 fireEvent.change(await screen.findByLabelText('Change to'),{target:{value:'deny'}})
 fireEvent.click(screen.getByText('Save'))
 await screen.findByText('Upload permission saved.')
 await screen.findByText(/Read unavailable/)
 expect(screen.queryByText('agent-two can upload while uploads are on for the board.')).toBeNull()
 expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(true)
 expect(reads).toBe(2)
 recover=true
 fireEvent.click(screen.getByRole('button',{name:'Refresh upload permissions'}))
 await screen.findByText(/turned uploads off for agent-two/)
 expect(screen.getByText('Upload permission saved.')).toBeDefined()
 expect(api.mock.calls.filter(([,init])=>init?.method==='PUT')).toHaveLength(1)
 console.log('Verified: acknowledged upload changes remain successful through failed read-back and GET-only recovery.')
})

test('failed upload writes and failed reconciliation retain the choice and block writes until read recovery', async()=>{
 let reads=0,recover=false
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{
  if(init?.method==='PUT')throw new Error('Write outcome unknown')
  if(++reads===1)return policy()
  if(!recover)throw new Error('Read unavailable')
  return policy({mode:'deny',version:2,uploadsAllowed:false,reason:'uploads-denied-for-identity'})
 })
 render(<UploadPermission api={api as unknown as Api} principal="agent:agent-two" label="agent-two" caller={admin} embedded/>)
 fireEvent.change(await screen.findByLabelText('Change to'),{target:{value:'allow'}})
 fireEvent.click(screen.getByText('Save'))
 await screen.findByText(/Read unavailable/)
 expect(screen.getByText(/Write outcome unknown/)).toBeDefined()
 expect((screen.getByLabelText('Change to') as HTMLSelectElement).value).toBe('allow')
 expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(true)
 expect(screen.queryByText('Upload permission saved.')).toBeNull()
 recover=true
 fireEvent.click(screen.getByRole('button',{name:'Refresh upload permissions'}))
 await screen.findByText(/turned uploads off for agent-two/)
 expect((screen.getByLabelText('Change to') as HTMLSelectElement).value).toBe('allow')
 expect(screen.getByText(/Write outcome unknown/)).toBeDefined()
 expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(false)
 expect(api.mock.calls.filter(([,init])=>init?.method==='PUT')).toHaveLength(1)
 console.log('Verified: uncertain upload writes retain draft and failure receipt, require a fresh read and never replay automatically.')
})


test('manual upload permission refresh preserves an unsaved selection while showing the latest effective policy',async()=>{
 let reads=0
 const api=vi.fn(async()=>++reads===1?policy():policy({mode:'deny',version:4,uploadsAllowed:false,reason:'uploads-denied-for-identity'}))
 render(<UploadPermission api={api as unknown as Api} principal="agent:agent-two" label="agent-two" caller={admin} embedded/>)
 fireEvent.change(await screen.findByLabelText('Change to'),{target:{value:'allow'}})
 fireEvent.click(screen.getByRole('button',{name:'Refresh upload permissions'}))
 await screen.findByText(/turned uploads off for agent-two/)
 expect((screen.getByLabelText('Change to') as HTMLSelectElement).value).toBe('allow')
 expect(api).toHaveBeenCalledTimes(2)
 console.log('Verified: read-only permission refresh retains the unsaved selection beside the current effective policy.')
})
