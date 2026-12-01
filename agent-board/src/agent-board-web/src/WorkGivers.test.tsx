// The work-giver panel and the rules behind it (#492). The server enforces who may change a list; what
// is guarded here is the panel's honesty about it -- an empty list read as "nobody", controls offered
// only to a caller the server could accept, and a refusal that stays on screen with what was refused.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  fireEvent.change(box, { target: { value: 'operator' } })
  fireEvent.click(screen.getByText('Add'))
  await screen.findByText('the workspace token')
  await waitFor(() => expect(box.value).toBe(''))
  const put = api.mock.calls.filter(([, init]) => init?.method === 'PUT').at(-1)!
  expect(put[0]).toBe('/agents/claude-plugin-dev/work-givers')
  expect(JSON.parse(String(put[1]!.body))).toEqual({ principal: 'operator', allowed: true })
  console.log('Verified: refusal shown with the input kept; success sends {principal, allowed} and renders the returned list.')
})
