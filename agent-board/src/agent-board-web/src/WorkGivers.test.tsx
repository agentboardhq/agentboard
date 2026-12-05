// The work-giver panel and the rules behind it (#492). The server enforces who may change a list; what
// is guarded here is the panel's honesty about it -- an empty list read as "nobody", controls offered
// only to a caller the server could accept, and a refusal that stays on screen with what was refused.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api, WhoAmI, WorkGiverPolicy } from './api'
import { mayEdit, principalNote } from './principal'
import { WorkGivers } from './WorkGivers'

afterEach(cleanup)

const HUMAN = 'human:00000000-0000-0000-0000-000000000001'
const workspace: WhoAmI = { agentId: null, isAdmin: true, humanId: '00000000-0000-0000-0000-000000000001', localAdminToken: true }
const agent: WhoAmI = { agentId: 'claude-plugin-dev', isAdmin: false }
const human: WhoAmI = { agentId: null, isAdmin: true, humanId: '7b1c5c1e-0000-4000-8000-000000000042' }
const policy = (over: Partial<WorkGiverPolicy> = {}): WorkGiverPolicy =>
  ({ agentId: 'claude-plugin-dev', givesWorkToAgents: false, mode: 'single-user', entries: [], ...over })

test('a name is vouched for only by its own credential: every other combination carries a note', () => {
  expect(principalNote('claude-plugin-dev', 'agent:claude-plugin-dev')).toBeNull()
  expect(principalNote('human:abc', 'human:abc')).toBeNull()
  expect(principalNote(HUMAN, 'operator')?.label, 'the impersonation case').toBe('via workspace token')
  expect(principalNote('claude-plugin-dev', 'operator')?.label, 'operator writing an agent name').toBe('via workspace token')
  expect(principalNote('agent-two', 'agent:agent-three')?.label).toBe('sent by agent:agent-three')
  expect(principalNote(HUMAN, null)?.label, 'old rows are not passed off as vouched for').toBe('unverified')
  expect(principalNote(HUMAN, undefined)?.label, 'nor is a row from a server that does not send principals').toBe('unverified')
  console.log('Verified: only principal === sender or agent:<sender> is unmarked; operator, mismatches and null are marked.')
})

test('controls are offered only where the server could accept them: never an agent, the workspace token only before bootstrap', () => {
  expect(mayEdit(agent, 'single-user').can, 'not even before bootstrap').toBe(false)
  expect(mayEdit(agent, 'administered').can).toBe(false)
  expect(mayEdit(workspace, 'single-user').can).toBe(true)
  expect(mayEdit(workspace, 'administered').can, 'the workspace token stops being root at bootstrap').toBe(false)
  expect(mayEdit(workspace, 'administered').why).toMatch(/workspace token is refused/)
  expect(mayEdit(human, 'administered').can, 'a signed-in human; the server decides owner or admin').toBe(true)
  expect(mayEdit(human, 'single-user').can).toBe(false)
  expect(mayEdit(null, 'single-user').can, 'an unknown caller is offered nothing').toBe(false)
  console.log('Verified: agent never; workspace token only in single-user mode; a human session only once administered.')
})

test('the panel reads only when opened, says an empty list means nobody, and gives an agent no controls', async () => {
  const api = vi.fn(async () => policy())
  render(<WorkGivers api={api as unknown as Api} agentId="claude-plugin-dev" caller={agent}/>)
  expect(api, 'a closed panel costs no request').not.toHaveBeenCalled()
  fireEvent.click(screen.getByText(/Who may give it work/))
  await screen.findByText('Nobody may give claude-plugin-dev work.')
  expect(api).toHaveBeenCalledWith('/agents/claude-plugin-dev/work-givers')
  expect(screen.queryByText('Add'), 'an agent is not offered a form its token would be refused on').toBeNull()
  expect(screen.getByRole('checkbox').matches(':disabled'), 'nor a live flag: the fieldset disables it').toBe(true)
  expect(screen.getByText(/can read this list but never change it/)).toBeDefined()
  console.log('Verified: lazy read; empty list stated as nobody; agent token sees the list and no live controls.')
})

test('the operator entry says what it really admits, and a suspended allow does not read as allowed', async () => {
  const api = vi.fn(async () => policy({ mode: 'administered', entries: [
    { principal: 'operator', allowed: false, setBy: 'operator', setAt: '2026-10-05T10:00:00Z', suspendedAtBootstrap: '2026-10-05T11:00:00Z' },
    { principal: 'agent:assistant-coordinator', allowed: true, setBy: HUMAN, setAt: '2026-10-05T10:00:00Z', suspendedAtBootstrap: null },
  ] }))
  render(<WorkGivers api={api as unknown as Api} agentId="claude-plugin-dev" caller={workspace}/>)
  fireEvent.click(screen.getByText(/Who may give it work/))
  await screen.findByText('the workspace token')
  expect(screen.getByText(/including the board owner's browser/)).toBeDefined()
  expect(screen.getByText('suspended when the first admin was created')).toBeDefined()
  expect(screen.getByText('@assistant-coordinator')).toBeDefined()
  expect(screen.getByText(/1 allowed/), 'the count leaves the suspended entry out').toBeDefined()
  expect(screen.getByText(/workspace token is refused/), 'and says who can change it now').toBeDefined()
  console.log('Verified: operator described as the token and everything holding it; suspension shown and not counted.')
})

test('a refused change keeps what was typed beside the reason, and an accepted one replaces the list', async () => {
  let refuse = true
  const api = vi.fn(async (_path: string, init?: RequestInit) => {
    if (!init) return policy()
    if (refuse) throw new Error("'human:nobody' is not a human on this board.")
    return policy({ entries: [{ principal: 'operator', allowed: true, setBy: 'operator', setAt: '2026-10-05T10:00:00Z', suspendedAtBootstrap: null }] })
  })
  render(<WorkGivers api={api as unknown as Api} agentId="claude-plugin-dev" caller={workspace}/>)
  fireEvent.click(screen.getByText(/Who may give it work/))
  const box = await screen.findByLabelText('Principal') as HTMLInputElement
  fireEvent.change(box, { target: { value: 'human:nobody' } })
  fireEvent.click(screen.getByText('Add'))
  await screen.findByText("'human:nobody' is not a human on this board.")
  expect(box.value, 'the refused principal is still there to correct').toBe('human:nobody')

  refuse = false
  fireEvent.click(screen.getByText('Reload work permissions'))
  await waitFor(() => expect(screen.getByText('Add').matches(':disabled')).toBe(false))
  fireEvent.change(box, { target: { value: 'operator' } })
  fireEvent.click(screen.getByText('Add'))
  await screen.findByText('the workspace token')
  await waitFor(() => expect(box.value).toBe(''))
  const put = api.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!
  expect(put[0]).toBe('/agents/claude-plugin-dev/work-givers')
  expect(JSON.parse(String(put[1]!.body))).toEqual({ principal: 'operator', allowed: true })
  console.log('Verified: refusal shown with the input kept; success sends {principal, allowed} and renders the returned list.')
})


test('failed work permission changes require read recovery without discarding the proposed principal or decision', async () => {
 let reads=0
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{
  if(init)throw Error('Connection interrupted')
  if(++reads===2)throw Error('Read interrupted')
  return policy()
 })
 render(<WorkGivers api={api as Api} agentId="claude-plugin-dev" caller={workspace} embedded/>)
 const box=await screen.findByLabelText('Principal') as HTMLInputElement
 fireEvent.change(box,{target:{value:'agent:peer'}})
 fireEvent.change(screen.getByLabelText('Decision'),{target:{value:'refuse'}})
 fireEvent.click(screen.getByText('Add'))
 await screen.findByText('Connection interrupted')
 expect(screen.getByText('Add').matches(':disabled')).toBe(true)
 expect(screen.getByText(/last known state/)).toBeTruthy()
 fireEvent.click(screen.getByText('Add'))
 fireEvent.click(screen.getByText('Reload work permissions'))
 await screen.findByText('Read interrupted')
 expect(box.value).toBe('agent:peer')
 expect((screen.getByLabelText('Decision') as HTMLSelectElement).value).toBe('refuse')
 fireEvent.click(screen.getByText('Reload work permissions'))
 await waitFor(()=>expect(screen.getByText('Add').matches(':disabled')).toBe(false))
 expect(box.value).toBe('agent:peer')
 expect(api.mock.calls.filter(([,init])=>!!init)).toHaveLength(1)
 console.log('Verified: failed permission writes block repeats until GET recovery and failed reads retain principal and decision.')
})

test('work permission refresh cannot replace a different agent with a late response',async()=>{
 let reads=0,finish!:(value:WorkGiverPolicy)=>void
 const api=vi.fn(async(path:string)=>{
  if(path.includes('/first/')){
   if(++reads===1)return policy({agentId:'first'})
   return new Promise<WorkGiverPolicy>(resolve=>{finish=resolve})
  }
  return policy({agentId:'second',givesWorkToAgents:true})
 })
 const view=render(<WorkGivers api={api as Api} agentId="first" caller={workspace} embedded/>)
 await screen.findByText('Nobody may give first work.')
 fireEvent.click(screen.getByText('Reload work permissions'))
 await waitFor(()=>expect(reads).toBe(2))
 view.rerender(<WorkGivers api={api as Api} agentId="second" caller={workspace} embedded/>)
 await screen.findByText('Nobody may give second work.')
 await act(async()=>finish(policy({agentId:'first'})))
 expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
 console.log('Verified: a late permission refresh cannot replace the selected agent policy.')
})


test('a confirmed permission change remains acknowledged when a later read fails',async()=>{
 let reads=0
 const api=vi.fn(async(_path:string,init?:RequestInit)=>{
  if(init)return policy({givesWorkToAgents:true})
  if(++reads===2)throw Error('Refresh unavailable')
  return policy({givesWorkToAgents:reads>1})
 })
 render(<WorkGivers api={api as Api} agentId="claude-plugin-dev" caller={workspace} embedded/>)
 await screen.findByText('Nobody may give claude-plugin-dev work.')
 fireEvent.click(screen.getByRole('checkbox'))
 await screen.findByText('Work permissions updated.')
 fireEvent.click(screen.getByText('Reload work permissions'))
 await screen.findByText('Refresh unavailable')
 expect(screen.getByRole('status').textContent).toBe('Work permissions updated.')
 expect(screen.getByRole('checkbox').matches(':disabled')).toBe(true)
 fireEvent.click(screen.getByText('Reload work permissions'))
 await waitFor(()=>expect(screen.getByRole('checkbox').matches(':disabled')).toBe(false))
 expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
 expect(api.mock.calls.filter(([,init])=>!!init)).toHaveLength(1)
 console.log('Verified: read failures label old permission state, retain the save receipt, and recover without another mutation.')
})
