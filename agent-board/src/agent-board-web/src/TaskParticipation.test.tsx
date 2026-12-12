import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Api, BoardTask } from './api'
import { TaskParticipation, TaskParticipationSummary, type Participation } from './TaskParticipation'
import { TaskBoard } from './TaskBoard'
afterEach(cleanup)
test('board cards show collaborators and lead while retaining one task and one effort estimate', () => {
  const task={id:936,title:'Collaborative work',channel:'engineering',state:'open',storedState:'open',estimatedWorkHours:2.5,
    participantActorIds:['agent-one','agent-two','agent-three','agent-four'],participantTeamIds:['design'],participationLeadActorId:'agent-one'} as BoardTask
  render(<TaskBoard tasks={[task]} selectedId={null} onSelect={vi.fn()}/>)
  expect(screen.getAllByRole('button',{name:'Open task #936: Collaborative work'})).toHaveLength(1)
  expect(screen.getAllByText('Estimated effort: 2.5 work hours')).toHaveLength(1)
  expect(screen.getByText(/Lead:/)).toBeTruthy()
  expect(screen.getByText(/Participating teams: &design/)).toBeTruthy()
  expect(screen.getByText(/\+1 more/)).toBeTruthy()
  console.log('Verified: collaboration summaries retain one card and one task-level estimate without manufacturing per-person allocations.')
})
test('unassigned legacy tasks show no fabricated participant summary', () => {
  const {container}=render(<TaskParticipationSummary task={{id:48} as BoardTask}/>)
  expect(container.textContent).toBe('')
  console.log('Verified: absent participation fields remain empty instead of treating historical executors as participants.')
})
const record: Participation = { taskId: 936, version: 3, actorIds: ['person'], teamIds: ['design'], leadActorId: 'person', canEdit: true,
  effectiveActors: [{ actorId: 'person', name: 'Alex', kind: 'human', active: true, explicit: true, teamIds: ['design'] }] }
function mock(save = vi.fn().mockResolvedValue({ ...record, version: 4 })) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') return save(JSON.parse(String(init.body)))
    if (path === '/ownership/actors') return [{ id: 'person', name: 'Alex', kind: 'human' }, { id: 'agent', name: 'Worker', kind: 'agent' }]
    if (path.startsWith('/teams')) return [{ id: 'design', name: 'Design', archivedAt: null }]
    return record
  }) as unknown as Api
}
test('participant editor preserves the reviewed draft and version after a rejected save', async () => {
  const save=vi.fn().mockRejectedValue(new Error('Participation changed. Reload before replacing it.')),dirty=vi.fn()
  render(<TaskParticipation api={mock(save)} taskId={936} onDirty={dirty}/>)
  fireEvent.click(await screen.findByText('Edit participants'))
  fireEvent.click(await screen.findByLabelText('Worker · agent'))
  fireEvent.change(screen.getByLabelText('Reason for participation change'),{target:{value:'Add worker'}})
  fireEvent.click(screen.getByText('Save participants'))
  await screen.findByRole('alert')
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0][0]).toMatchObject({expectedVersion:3,actorIds:['person','agent'],teamIds:['design'],leadActorId:'person',reason:'Add worker'})
  expect((screen.getByLabelText('Worker · agent') as HTMLInputElement).checked).toBe(true)
  expect((screen.getByLabelText('Reason for participation change') as HTMLInputElement).value).toBe('Add worker')
  expect(dirty).toHaveBeenLastCalledWith(true)
  console.log('Verified: conflicts retain the reviewed participant draft/version and do not retry the write.')
})
test('removing the accountable lead sends an explicit null and empty participant sets', async () => {
  const save=vi.fn().mockResolvedValue({...record,actorIds:[],teamIds:[],leadActorId:null,effectiveActors:[],version:4}),dirty=vi.fn(),refresh=vi.fn()
  render(<TaskParticipation api={mock(save)} taskId={936} onDirty={dirty} onSaved={refresh}/>)
  fireEvent.click(await screen.findByText('Edit participants'))
  fireEvent.click(await screen.findByLabelText('Alex · person'))
  fireEvent.click(screen.getByLabelText('Design · design'))
  fireEvent.change(screen.getByLabelText('Reason for participation change'),{target:{value:'Clear selections'}})
  fireEvent.click(screen.getByText('Save participants'))
  await screen.findByText('No participants selected.')
  expect(save.mock.calls[0][0]).toMatchObject({actorIds:[],teamIds:[],leadActorId:null,expectedVersion:3})
  await waitFor(()=>expect(dirty).toHaveBeenLastCalledWith(false))
  expect(refresh).toHaveBeenCalledTimes(1)
  console.log('Verified: clearing participants and the lead is explicit and releases the dirty guard only after success.')
})
test('participants without edit authority see sources but no editing control', async () => {
  const api=vi.fn().mockResolvedValue({...record,canEdit:false}) as unknown as Api
  render(<TaskParticipation api={api} taskId={936} onDirty={vi.fn()}/>)
  await screen.findByText('Alex',{selector:'strong'})
  expect(screen.queryByText('Edit participants')).toBeNull()
  expect(screen.getByText(/follows current membership/)).toBeTruthy()
  console.log('Verified: readers see collaboration provenance without an edit affordance.')
})
