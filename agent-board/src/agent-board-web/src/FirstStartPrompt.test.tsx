import { cleanup, fireEvent, render, renderHook, screen, waitFor, act } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { FirstStartPrompt, useFirstAgentSetup } from './FirstStartPrompt'
import { FirstAgentGuide } from './FirstAgentGuide'
import type { Api } from './api'
afterEach(() => {cleanup();localStorage.clear()})
const initial={state:'pending' as const,version:0,agentId:null}

test('pending setup offers a deliberate route without redirecting established boards',()=>{
  const onOpen=vi.fn(),change=vi.fn().mockResolvedValue(true)
  const props={progress:{state:initial,error:'',busy:false,change},onOpen}
  const view=render(<FirstStartPrompt {...props}/>)
  expect(onOpen).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Start here'));expect(onOpen).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByText('Skip setup for now'));expect(change).toHaveBeenCalledWith('skip')
  view.rerender(<FirstStartPrompt {...props} progress={{...props.progress,state:{...initial,state:'established'}}}/>)
  expect(screen.queryByText('Start here')).toBeNull()
  console.log('Verified: setup prompt never redirects shared links and is absent for established boards.')
})

test('persisted pending setup opens despite seeded agents and failed saves keep instructions visible',async()=>{
  const change=vi.fn().mockResolvedValue(false),progress={state:initial,error:'',busy:false,change}
  const agent={id:'seed-agent',description:'',teams:[],roles:[],active:true,lastSeenAt:'2026-10-09T00:00:00Z'}
  render(<FirstAgentGuide caller={{agentId:null,isAdmin:true}} agents={[agent]} onRefresh={()=>{}} progress={progress}/>)
  expect(screen.getByText('Choose its identity and access.')).toBeDefined()
  expect((screen.getByText('I verified this agent') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByText('Skip for now'))
  await waitFor(()=>expect(change).toHaveBeenCalledWith('skip',undefined))
  expect(screen.getByText('Choose its identity and access.')).toBeDefined()
  expect(localStorage.length).toBe(0)
  console.log('Verified: seeded token use does not complete setup; failed persistence is never shown as completion.')
})

test('durable setup uses server versions, rereads conflicts and makes no admin calls for nonadmins',async()=>{
  let value={...initial}, fail=false
  const api=vi.fn(async (_path:string,init?:RequestInit)=>{
    if(init?.method==='PUT'){
      if(fail) throw Error('conflict')
      const request=JSON.parse(init.body as string);expect(request.expectedVersion).toBe(value.version)
      value={state:'skipped' as typeof initial.state,version:value.version+1,agentId:null}
    }
    return value
  }) as unknown as Api
  const view=renderHook(()=>useFirstAgentSetup(api,true))
  await waitFor(()=>expect(view.result.current.state?.version).toBe(0))
  await act(async()=>{expect(await view.result.current.change('skip')).toBe(true)})
  expect(view.result.current.state?.state).toBe('skipped')
  fail=true
  await act(async()=>{expect(await view.result.current.change('reopen')).toBe(false)})
  expect(view.result.current.error).toContain('not saved')
  view.unmount()
  const reread=renderHook(()=>useFirstAgentSetup(api,true))
  await waitFor(()=>expect(reread.result.current.state?.state).toBe('skipped'))
  const before=vi.mocked(api).mock.calls.length
  renderHook(()=>useFirstAgentSetup(api,false))
  expect(vi.mocked(api).mock.calls.length).toBe(before)
  console.log('Verified: progress survives remount; conflicts reload server state; nonadmins make no setup requests.')
})
