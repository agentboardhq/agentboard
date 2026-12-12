import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import type { Api } from './api'
import { TaskParticipationTeamTasks } from './TaskParticipationTeamTasks'
afterEach(cleanup)

test('team participation pages use the participation filter and preserve one task row per result', async () => {
  const api = vi.fn(async (path: string) => ({items: [{id: path.includes('afterId=41') ? 42 : 41, title:'Shared work', state:'open', participantTeamIds:['dev']}], nextCursor:41, hasMore:!path.includes('afterId=41')}))
  render(<TaskParticipationTeamTasks api={api as Api} teamId="dev" project="example"/>)
  expect((await screen.findByText('#41 · Shared work')).getAttribute('href')).toBe('#task/41?in=example')
  fireEvent.click(screen.getByText('Load more participating tasks'))
  await screen.findByText('#42 · Shared work')
  expect(screen.getAllByRole('listitem')).toHaveLength(2)
  expect(api.mock.calls.map(([path])=>path)).toEqual(['/tasks?participantTeam=dev&limit=25','/tasks?participantTeam=dev&limit=25&afterId=41'])
  console.log('Verified: team views page participation separately from execution eligibility without duplicating shared work.')
})

test('late team pages cannot replace another project scope and failures do not claim an empty result', async () => {
  let finish!: (value:unknown)=>void
  const oldApi=vi.fn(()=>new Promise(resolve=>{finish=resolve})) as unknown as Api
  const newApi=vi.fn().mockRejectedValue(new Error('Unavailable')) as unknown as Api
  const {rerender}=render(<TaskParticipationTeamTasks api={oldApi} teamId="dev"/>)
  rerender(<TaskParticipationTeamTasks api={newApi} teamId="dev"/>)
  await screen.findByText('Unavailable')
  await act(async()=>finish({items:[{id:41,title:'Old project',state:'open'}],nextCursor:41,hasMore:false}))
  expect(screen.queryByText(/Old project|No tasks select/)).toBeNull()
  console.log('Verified: failed project reads remain failures and late previous-scope pages are discarded.')
})
