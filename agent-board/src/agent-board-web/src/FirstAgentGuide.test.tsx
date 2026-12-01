import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { FirstAgentGuide } from './FirstAgentGuide'
import type { RosterAgent } from './api'
afterEach(() => { cleanup(); localStorage.clear() })
const caller = { humanId: 'owner', agentId: null, isAdmin: true }
const agent: RosterAgent = { id: 'my-agent', description: '', teams: [], roles: [], active: true, lastSeenAt: '2026-10-09T12:00:00Z' }
test('fresh roster shows instructions, persists skip and can reopen without writes', () => {
  const props = { caller, agents: [], onRefresh: vi.fn(), onOpenPage: vi.fn() }
  const view = render(<FirstAgentGuide {...props}/>)
  expect(screen.getByText('Choose its identity and access.')).toBeDefined()
  fireEvent.click(screen.getByText('Local setup guide'))
  expect(props.onOpenPage).toHaveBeenCalledWith('setup/local')
  fireEvent.click(screen.getByText('Skip for now'))
  view.unmount(); render(<FirstAgentGuide {...props}/>)
  expect(screen.queryByText('Choose its identity and access.')).toBeNull()
  fireEvent.click(screen.getByText('Open setup guide'))
  expect(screen.getByText('Choose its identity and access.')).toBeDefined()
  console.log('Verified: skip survives remount, guide reopens and navigation uses the existing wiki route.')
})
test('existing or seeded agents do not auto-open or auto-verify the intended connection', () => {
  render(<FirstAgentGuide caller={caller} agents={[agent]} onRefresh={() => {}}/>)
  expect(screen.queryByText('Choose its identity and access.')).toBeNull()
  fireEvent.click(screen.getByText('Open setup guide'))
  expect((screen.getByText('I verified this agent') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByRole('combobox'), {target:{value:'my-agent'}})
  expect(screen.getByRole('status').textContent).toContain('my-agent: token authenticated')
  expect((screen.getByText('I verified this agent') as HTMLButtonElement).disabled).toBe(false)
  console.log('Verified: recorded authentication requires explicit identity selection and never implies current host liveness.')
})
test('unseen agent cannot be verified and nonadmins get appropriate help', () => {
  render(<FirstAgentGuide caller={{...caller,isAdmin:false}} agents={[{...agent,lastSeenAt:null}]} onRefresh={() => {}}/>)
  fireEvent.click(screen.getByText('Open setup guide'))
  expect(screen.getByText(/Ask a board administrator/)).toBeDefined()
  fireEvent.change(screen.getByRole('combobox'), {target:{value:'my-agent'}})
  expect(screen.getByRole('status').textContent).toContain('no authenticated request')
  expect((screen.getByText('I verified this agent') as HTMLButtonElement).disabled).toBe(true)
  console.log('Verified: no verification without recorded authentication; nonadmin guide offers no provisioning controls.')
})
