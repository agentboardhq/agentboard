import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { Agents } from './Agents'
import type { Api, WhoAmI } from './api'

vi.mock('./AssistantSessions',()=>({AssistantSessions:({initialAgent,onLegacy}:{initialAgent:string;onLegacy:()=>void})=><section aria-label="Assistant fixture"><span>{initialAgent}</span><button onClick={onLegacy}>Legacy monitor</button></section>}))
vi.mock('./WorkerMonitor',()=>({WorkerMonitor:({agentId,onAssistant}:{agentId:string;onAssistant:()=>void})=><section aria-label="Monitor fixture"><span>{agentId}</span><button onClick={onAssistant}>Return to chats</button></section>}))
afterEach(cleanup)

test('legacy monitor choice stays with its worker and returning to chats preserves the selected identity',async()=>{
 const api=(async(path:string)=>{
  if(path.startsWith('/roster'))return {agents:[],activeWithinMinutes:30}
  if(path.startsWith('/tasks')||path.startsWith('/messages'))return {items:[],hasMore:false,hasOlder:false}
  return []
 }) as Api
 const props={api,token:'fixture',caller:{isAdmin:true,agentId:null} as WhoAmI,focus:null,onOpenTask:()=>{}}
 const view=render(<Agents {...props} workerId="codex-worker-one"/>)
 fireEvent.click(screen.getByRole('button',{name:'Legacy monitor'}))
 expect((await screen.findByRole('region',{name:'Monitor fixture'})).textContent).toContain('codex-worker-one')
 fireEvent.click(screen.getByRole('button',{name:'Return to chats'}))
 expect(screen.getByRole('region',{name:'Assistant fixture'}).textContent).toContain('codex-worker-one')
 fireEvent.click(screen.getByRole('button',{name:'Legacy monitor'}))
 view.rerender(<Agents {...props} workerId="codex-worker-two"/>)
 expect(screen.getByRole('region',{name:'Assistant fixture'}).textContent).toContain('codex-worker-two')
 expect(screen.queryByRole('region',{name:'Monitor fixture'})).toBeNull()
 console.log('Verified: returning from the monitor keeps the worker identity; routing to another worker opens its chats instead of inheriting the previous monitor choice.')
})
