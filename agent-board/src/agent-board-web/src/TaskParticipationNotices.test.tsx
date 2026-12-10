import { afterEach, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Api } from './api'
import { TaskParticipationNotices } from './TaskParticipationNotices'
afterEach(cleanup)
const notice={id:12,taskId:936,taskTitle:'Collaboration',reason:'You were added',occurredAt:'2026-11-13T01:00:00Z'}

test('participation notices acknowledge only the selected event and never claim work',async()=>{
  const calls:{path:string;init?:RequestInit}[]=[],open=vi.fn()
  const api=(async(path:string,init?:RequestInit)=>{
    calls.push({path,init})
    return init?{acknowledged:true}:{items:[notice],nextCursor:12,hasMore:false}
  }) as Api
  render(<TaskParticipationNotices api={api} onOpenTask={open}/>)
  expect(calls).toHaveLength(0)
  fireEvent.click(screen.getByText('Participation notices'))
  fireEvent.click(await screen.findByText('#936 · Collaboration'))
  expect(open).toHaveBeenCalledWith(936,'Collaboration')
  fireEvent.click(screen.getByLabelText('Mark notice 12 seen'))
  await screen.findByText('No unseen participation notices.')
  expect(calls.filter(c=>c.init)).toEqual([{path:'/tasks/participation-notices/12/acknowledge',init:{method:'POST',body:'{}'}}])
  console.log('Verified: notice navigation and personal acknowledgement issue no task claim or assignment request.')
})

test('a failed acknowledgement retains its notice without automatic write retries and pagination preserves older items',async()=>{
  let writes=0
  const api=(async(path:string,init?:RequestInit)=>{
    if(init){writes++;throw new Error('Receipt refused')}
    return path.includes('afterId=12')?{items:[{...notice,id:13,reason:'Another change'}],nextCursor:13,hasMore:false}
      :{items:[notice],nextCursor:12,hasMore:true}
  }) as Api
  render(<TaskParticipationNotices api={api}/>)
  fireEvent.click(screen.getByText('Participation notices'))
  fireEvent.click(await screen.findByLabelText('Mark notice 12 seen'))
  await screen.findByText('Receipt refused')
  expect(writes).toBe(1);expect(screen.getByLabelText('Mark notice 12 seen')).toBeTruthy()
  fireEvent.click(screen.getByText('Load more notices'))
  await screen.findByLabelText('Mark notice 13 seen')
  expect(screen.getByLabelText('Mark notice 12 seen')).toBeTruthy()
  console.log('Verified: refused acknowledgements stay visible without replay, and cursor paging retains the earlier notices.')
})

test('a late notice page from the previous project cannot replace the new project inbox',async()=>{
  let finish!:(value:unknown)=>void
  const oldApi=vi.fn(()=>new Promise(resolve=>{finish=resolve})) as unknown as Api
  const newApi=vi.fn().mockResolvedValue({items:[],nextCursor:0,hasMore:false}) as unknown as Api
  const {rerender}=render(<TaskParticipationNotices api={oldApi}/>)
  fireEvent.click(screen.getByText('Participation notices'))
  await waitFor(()=>expect(oldApi).toHaveBeenCalledTimes(1))
  rerender(<TaskParticipationNotices api={newApi}/>)
  await screen.findByText('No unseen participation notices.')
  await act(async()=>finish({items:[notice],nextCursor:12,hasMore:false}))
  expect(screen.queryByText('#936 · Collaboration')).toBeNull()
  console.log('Verified: stale project notice reads cannot overwrite the current project inbox.')
})
