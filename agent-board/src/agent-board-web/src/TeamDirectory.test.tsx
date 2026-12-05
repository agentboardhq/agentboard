import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { TeamDirectory } from './TeamDirectory'
afterEach(cleanup)
const team = { id: 'dev', name: 'Development', description: 'Board work', memberCount: 1, archivedAt: null }

test('teams disclose archived groups and load member links only when opened without mutation', async () => {
  const api = vi.fn(async (path: string) => path.startsWith('/teams?') ? [team, { ...team, id: 'old', name: 'Old group', archivedAt: '2026-01-01' }] : { members: [{ agentId: 'builder', role: 'owner' }] })
  render(<TeamDirectory api={api as Api}/>)
  await screen.findByText('Development')
  expect(screen.queryByText('Old group')).toBeNull()
  expect(api).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'View members (1)' }))
  expect((await screen.findByRole('link', { name: '@builder' })).getAttribute('href')).toBe('#agent/builder')
  fireEvent.click(screen.getByLabelText('Show archived teams'))
  expect(screen.getByText('Old group')).toBeTruthy()
  expect(api.mock.calls.every(call => call.length === 1)).toBe(true)
  console.log('Verified: team membership is fetched on demand, archived groups are explicit and directory interactions only read.')
})

test('a failed team request shows its error rather than an empty directory and can retry', async () => {
  const api = vi.fn().mockRejectedValueOnce(new Error('Team service unavailable')).mockResolvedValue([])
  render(<TeamDirectory api={api as Api}/>)
  await screen.findByRole('alert')
  expect(screen.queryByText(/No current teams/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Refresh teams' }))
  await screen.findByText(/No current teams/)
  expect(screen.queryByRole('alert')).toBeNull()
  console.log('Verified: retrieval failure is never shown as an empty team list and refresh retries it.')
})


test('administrators add offline roster agents and reload authoritative membership', async () => {
  let members = [{ agentId: 'builder', role: 'owner' }]
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.startsWith('/teams?')) return [team]
    if (path === '/roster') return { agents: [{ id: 'builder', active: true }, { id: 'offline', active: false }] }
    if (init?.method === 'POST') { members = [...members, { agentId: 'offline', role: 'member' }]; return null }
    return { members }
  })
  render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', { name: 'View members (1)' }))
  await screen.findByRole('option', { name: '@offline' })
  expect(screen.queryByRole('option', { name: '@builder' })).toBeNull()
  fireEvent.change(screen.getByLabelText('Agent to add'), { target: { value: 'offline' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add to team' }))
  await screen.findByRole('link', { name: '@offline' })
  expect(api).toHaveBeenCalledWith('/teams/dev/members', { method: 'POST', body: JSON.stringify({ agentId: 'offline', role: 'member' }) })
  fireEvent.click(screen.getByRole('button', { name: 'Hide members' }))
  expect(screen.getByRole('button', { name: 'View members (2)' })).toBeTruthy()
  console.log('Verified: administrators can add existing offline agents and counts reflect refreshed membership.')
})

test('removal requires confirmation and refusal retains the member without success', async () => {
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') throw new Error('Permission revoked')
    if (path.startsWith('/teams?')) return [team]
    if (path === '/roster') return { agents: [] }
    return { members: [{ agentId: 'builder', role: 'owner' }] }
  })
  render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', { name: 'View members (1)' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Remove @builder' }))
  expect(api.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('button', { name: 'Confirm removal' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Remove @builder' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Permission revoked')
  expect(screen.getByRole('link', { name: '@builder' })).toBeTruthy()
  expect(screen.queryByText(/Membership saved/)).toBeNull()
  console.log('Verified: removal is explicit and server refusal never claims success or hides the member.')
})

test('archived teams stay read only even for administrators', async () => {
  const api = vi.fn(async (path: string) => path.startsWith('/teams?') ? [{ ...team, archivedAt: '2026-01-01' }] : { members: [{ agentId: 'builder', role: 'owner' }] })
  render(<TeamDirectory api={api as Api} isAdmin/>)
  await screen.findByText(/No current teams/)
  fireEvent.click(screen.getByLabelText('Show archived teams'))
  fireEvent.click(screen.getByRole('button', { name: 'View members (1)' }))
  await screen.findByRole('link', { name: '@builder' })
  expect(screen.queryByRole('button', { name: 'Remove @builder' })).toBeNull()
  expect(screen.queryByLabelText('Agent to add')).toBeNull()
  expect(api.mock.calls.some(([path]) => path === '/roster')).toBe(false)
  console.log('Verified: archived groups expose no membership mutation controls, including for admins.')
})

test('a saved mutation with failed refresh hides stale membership and reports partial success', async () => {
  let saved = false
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.startsWith('/teams?')) return [team]
    if (path === '/roster') return { agents: [] }
    if (init?.method === 'DELETE') { saved = true; return null }
    if (saved) throw new Error('Network unavailable')
    return { members: [{ agentId: 'builder', role: 'owner' }] }
  })
  render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', { name: 'View members (1)' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Remove @builder' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Change saved, but membership refresh failed')
  expect(screen.queryByRole('link', { name: '@builder' })).toBeNull()
  expect(screen.queryByText(/Membership saved/)).toBeNull()
  console.log('Verified: successful write plus failed read is explicit and stale membership cannot be edited.')
})


test('failed member loading retries in place and updates the directory count from the server', async () => {
  let reads = 0
  const api = vi.fn(async (path: string) => {
    if (path.startsWith('/teams?')) return [team]
    if (++reads === 1) throw new Error('Temporarily unavailable')
    return { members: [{agentId:'first',role:'member'},{agentId:'second',role:'member'}] }
  })
  render(<TeamDirectory api={api as Api}/>)
  fireEvent.click(await screen.findByRole('button', {name:'View members (1)'}))
  fireEvent.click(await screen.findByRole('button', {name:'Retry loading members'}))
  await screen.findByRole('link', {name:'@second'})
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByRole('button', {name:'Hide members'}))
  expect(screen.getByRole('button', {name:'View members (2)'})).toBeTruthy()
  expect(api.mock.calls.every(call => call.length === 1)).toBe(true)
  console.log('Verified: member loading can recover in place using only reads and refreshes the authoritative count.')
})

test('retry after a saved removal refreshes membership without repeating the removal', async () => {
  let saved = false, failed = false
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.startsWith('/teams?')) return [team]
    if (path === '/roster') return {agents:[]}
    if (init?.method === 'DELETE') { saved = true; return null }
    if (saved && !failed) { failed = true; throw new Error('Refresh interrupted') }
    return {members:saved ? [] : [{agentId:'builder',role:'member'}]}
  })
  render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', {name:'View members (1)'}))
  fireEvent.click(await screen.findByRole('button', {name:'Remove @builder'}))
  fireEvent.click(screen.getByRole('button', {name:'Confirm removal'}))
  fireEvent.click(await screen.findByRole('button', {name:'Retry loading members'}))
  await screen.findByText('No members in this team.')
  expect(api.mock.calls.filter(([,init]) => init?.method === 'DELETE')).toHaveLength(1)
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(screen.getByRole('button', {name:'Hide members'}))
  expect(screen.getByRole('button', {name:'View members (0)'})).toBeTruthy()
  console.log('Verified: recovery after a committed removal performs only a fresh read, not another mutation.')
})


test('agent-list recovery reads only the roster and restores the add picker', async () => {
  let rosterReads = 0
  const api = vi.fn(async (path: string) => {
    if (path.startsWith('/teams?')) return [team]
    if (path === '/roster') {
      if (++rosterReads === 1) throw new Error('Roster unavailable')
      return { agents: [{ id: 'offline' }] }
    }
    return { members: [{ agentId: 'builder', role: 'member' }] }
  })
  render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', { name: 'View members (1)' }))
  const retry = await screen.findByRole('button', { name: 'Retry loading agents' })
  expect((screen.getByLabelText('Agent to add') as HTMLSelectElement).disabled).toBe(true)
  fireEvent.click(retry)
  await screen.findByRole('option', { name: '@offline' })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('link', { name: '@builder' })).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Agent to add'), { target: { value: 'offline' } })
  expect((screen.getByRole('button', { name: 'Add to team' }) as HTMLButtonElement).disabled).toBe(false)
  expect(api.mock.calls.filter(([path]) => path === '/teams/dev')).toHaveLength(1)
  expect(api.mock.calls.every(call => call.length === 1)).toBe(true)
  console.log('Verified: roster retry restores the picker without changing membership or replaying a write.')
})

test('an obsolete roster retry cannot populate a newly opened team', async () => {
  let resolveOld!: (value: unknown) => void
  const pending = new Promise(resolve => { resolveOld = resolve })
  let rosterReads = 0
  const api = vi.fn(async (path: string) => {
    if (path.startsWith('/teams?')) return [team]
    if (path === '/roster') {
      if (++rosterReads === 1) throw new Error('Roster unavailable')
      if (rosterReads === 2) return pending
      return { agents: [{ id: 'current' }] }
    }
    return { members: [] }
  })
  const view = render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', { name: 'View members (1)' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Retry loading agents' }))
  expect((screen.getByLabelText('Agent to add') as HTMLSelectElement).disabled).toBe(true)
  view.unmount()
  render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', { name: 'View members (1)' }))
  await screen.findByRole('option', { name: '@current' })
  await act(async () => { resolveOld({ agents: [{ id: 'obsolete' }] }); await pending })
  expect(screen.queryByRole('option', { name: '@obsolete' })).toBeNull()
  expect(screen.getByRole('option', { name: '@current' })).toBeTruthy()
  console.log('Verified: late agent-list recovery cannot replace a new team view roster.')
})

test('a completed membership write does not refresh after the directory unmounts', async () => {
  let finish!: (value: unknown) => void
  const pending = new Promise(resolve => { finish = resolve })
  const api = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.startsWith('/teams?')) return [team]
    if (path === '/roster') return { agents: [] }
    if (init?.method === 'DELETE') return pending
    return { members: [{ agentId: 'builder', role: 'member' }] }
  })
  const view = render(<TeamDirectory api={api as Api} isAdmin/>)
  fireEvent.click(await screen.findByRole('button', { name: 'View members (1)' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Remove @builder' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm removal' }))
  view.unmount()
  await act(async () => { finish(null); await pending })
  expect(api.mock.calls.filter(([path]) => path === '/teams/dev')).toHaveLength(1)
  expect(screen.queryByText(/Membership saved/)).toBeNull()
  expect(api.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1)
  console.log('Verified: a late committed write does not read or report success into an obsolete member view.')
})

test('team search matches name id and description without fetching members or changing data',async()=>{
 const api=vi.fn(async()=>[team,{...team,id:'review',name:'Quality',description:'Release checks'}])
 render(<TeamDirectory api={api as Api}/>);await screen.findByText('Development')
 fireEvent.change(screen.getByRole('searchbox',{name:'Find a team'}),{target:{value:'release'}})
 expect(screen.queryByText('Development')).toBeNull();expect(screen.getByText('Quality')).toBeTruthy()
 fireEvent.change(screen.getByRole('searchbox'),{target:{value:'missing'}})
 expect(screen.getByText('No teams match your search.')).toBeTruthy()
 fireEvent.change(screen.getByRole('searchbox'),{target:{value:'dev'}})
 expect(screen.getByText('Development')).toBeTruthy();expect(api).toHaveBeenCalledTimes(1)
 console.log('Verified: team search filters name, ID and description without membership reads or writes.')
})


test('linked archived teams open read-only membership without changing directory filters',async()=>{
 const api=vi.fn(async(path:string)=>path.startsWith('/teams?')?[{...team,archivedAt:'2026-01-01'}]:{members:[{agentId:'builder',role:'owner'}]})
 render(<TeamDirectory api={api as Api} isAdmin focus={{id:'dev'}} project="demo"/>)
 expect((await screen.findByRole('link',{name:'@builder'})).getAttribute('href')).toBe('#agent/builder?in=demo')
 expect((screen.getByLabelText('Show archived teams') as HTMLInputElement).checked).toBe(false)
 expect(screen.getByText('Showing this linked team outside the current filter.')).toBeDefined()
 expect(screen.queryByRole('button',{name:'Add to team'})).toBeNull()
 expect(api.mock.calls.some(([path])=>path==='/roster')).toBe(false)
 console.log('Verified: an archived team link opens its members read-only without silently widening the directory filter.')
})

test('member selections survive collapse, filtering and failed directory refresh until explicitly discarded',async()=>{
 let fail=false,dirty=false
 const api=vi.fn(async(path:string)=>{
  if(path.startsWith('/teams?')){if(fail)throw new Error('Refresh unavailable');return [team]}
  if(path==='/roster')return {agents:[{id:'offline'}]}
  return {members:[]}
 })
 render(<TeamDirectory api={api as Api} isAdmin onDirty={value=>{dirty=value}}/>)
 fireEvent.click(await screen.findByRole('button',{name:'View members (1)'}))
 await screen.findByRole('option',{name:'@offline'})
 fireEvent.change(screen.getByLabelText('Agent to add'),{target:{value:'offline'}})
 await waitFor(()=>expect(dirty).toBe(true))
 fireEvent.click(screen.getByRole('button',{name:'Hide members'}))
 expect(screen.queryByRole('combobox',{name:'Agent to add'})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'View members (1)'}))
 expect((screen.getByLabelText('Agent to add') as HTMLSelectElement).value).toBe('offline')
 fireEvent.change(screen.getByRole('searchbox',{name:'Find a team'}),{target:{value:'unmatched'}})
 expect(screen.queryByRole('combobox',{name:'Agent to add'})).toBeNull()
 fireEvent.change(screen.getByRole('searchbox',{name:'Find a team'}),{target:{value:''}})
 expect((screen.getByLabelText('Agent to add') as HTMLSelectElement).value).toBe('offline')
 fail=true
 fireEvent.click(screen.getByRole('button',{name:'Refresh teams'}))
 await screen.findByText(/Refresh unavailable.*last loaded directory/)
 expect((screen.getByLabelText('Agent to add') as HTMLSelectElement).value).toBe('offline')
 expect((screen.getByRole('button',{name:'Refresh members'}) as HTMLButtonElement).disabled).toBe(true)
 fireEvent.click(screen.getByRole('button',{name:'Discard member changes'}))
 await waitFor(()=>expect(dirty).toBe(false))
 expect((screen.getByLabelText('Agent to add') as HTMLSelectElement).value).toBe('')
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: collapsing, filtering and failed refresh retain unsent membership selections; explicit discard clears the guard without writes.')
})


test('a team absent from a refreshed directory keeps its pending editor until discard',async()=>{
 let present=true,dirty=false
 const api=vi.fn(async(path:string)=>path.startsWith('/teams?')?(present?[team]:[]):path==='/roster'?{agents:[{id:'offline'}]}:{members:[]})
 render(<TeamDirectory api={api as Api} isAdmin onDirty={value=>{dirty=value}}/>)
 fireEvent.click(await screen.findByRole('button',{name:'View members (1)'}))
 await screen.findByRole('option',{name:'@offline'})
 fireEvent.change(screen.getByLabelText('Agent to add'),{target:{value:'offline'}})
 await waitFor(()=>expect(dirty).toBe(true))
 present=false
 fireEvent.click(screen.getByRole('button',{name:'Refresh teams'}))
 await screen.findByText(/absent from the latest directory read/)
 expect((screen.getByLabelText('Agent to add') as HTMLSelectElement).value).toBe('offline')
 fireEvent.click(screen.getByRole('button',{name:'Discard member changes'}))
 await waitFor(()=>expect(dirty).toBe(false))
 expect(screen.queryByRole('combobox')).toBeNull()
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: directory removal retains unsent membership edits until discard without writing against stale membership.')
})
