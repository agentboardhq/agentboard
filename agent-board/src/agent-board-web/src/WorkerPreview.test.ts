import { readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { fireEvent } from '@testing-library/dom'
const root=resolve(process.cwd(),'../../integrations/codex-plugin/agentboard/assets')
afterEach(()=>{window.dispatchEvent(new Event('pagehide'));vi.clearAllTimers();vi.useRealTimers();vi.unstubAllGlobals();document.body.replaceChildren()})

test('worker previews bridge hover gaps, support keyboard scrolling, refresh current details and retain finished task references without duplicates',async()=>{
  vi.useFakeTimers()
  history.replaceState(null,'','/?worker=current&view=handled#private-view-key')
  document.body.innerHTML=readFileSync(join(root,'live-view.html'),'utf8')
  const state={agent:'worker',mode:'execute',attempts:1,limit:3,reports_pending:0,status:'Stopped',observed_at:1,has_more:false,
    board_url:'https://board.example.test',live_previews:true,requests:[{id:22,sender:'coordinator',status:'completed',body:'Finished task',references:[],created_at:1,
      run:{status:'completed',started_at:1,ended_at:2,task_snapshot:{id:7,title:'Saved title',body:'Saved body',state:'done'},items:[]}}]}
  const fetch=vi.fn(async(input:string)=>{
    if(input.startsWith('/api/events?')) await new Promise(resolve=>setTimeout(resolve,2000))
    return {ok:true,json:async()=>input.startsWith('/api/preview')?{title:'Fresh title',detail:'Current detail',observed:2}:state}
  })
  vi.stubGlobal('fetch',fetch)
  vi.stubGlobal('renderMarkdown',(n:HTMLElement,value:string)=>{n.textContent=value})
  window.eval(readFileSync(join(root,'live-view.js'),'utf8'))
  await vi.advanceTimersByTimeAsync(0)
  expect(document.querySelectorAll('#request > .ref-group')).toHaveLength(2)
  let anchor=document.querySelectorAll<HTMLElement>('#request > .ref-group')[1]
  fireEvent.mouseEnter(anchor)
  await vi.advanceTimersByTimeAsync(0)
  expect(document.querySelector('.reference-preview strong')?.textContent).toBe('Fresh title')
  expect(fetch.mock.calls.some(([u])=>u.includes('kind=task')&&u.includes('target=7'))).toBe(true)
  expect(document.querySelector('.reference-preview a')?.getAttribute('href')).toBe('https://board.example.test/#task/7')
  expect(document.querySelector('.reference-preview a')?.getAttribute('href')).not.toContain('private-view-key')
  fireEvent.mouseLeave(anchor)
  await vi.advanceTimersByTimeAsync(200)
  const panel=document.querySelector<HTMLElement>('.reference-preview')!
  fireEvent.mouseEnter(panel)
  fireEvent.scroll(panel)
  await vi.advanceTimersByTimeAsync(2200)
  expect(document.querySelector('.reference-preview')).toBe(panel)
  expect(document.querySelectorAll('#request > .ref-group')).toHaveLength(2)
  fireEvent.mouseLeave(panel)
  await vi.advanceTimersByTimeAsync(301)
  expect(document.querySelector('.reference-preview')).toBeNull()
  await vi.advanceTimersByTimeAsync(2000)
  expect(document.querySelectorAll('#request > .ref-group')).toHaveLength(2)
  anchor=document.querySelectorAll<HTMLElement>('#request > .ref-group')[1]
  const details=anchor.querySelector('button')!
  fireEvent.click(details,{detail:0})
  await vi.advanceTimersByTimeAsync(0)
  expect(document.activeElement?.getAttribute('role')).toBe('region')
  fireEvent.keyDown(document,{key:'Escape'})
  expect(document.querySelector('.reference-preview')).toBeNull()
  expect(document.activeElement).toBe(details)
  expect(details.getAttribute('aria-expanded')).toBe('false')
  console.log('Verified: finished snapshot task links remain deduplicated; hover transit and panel scroll retain previews; leaving closes; keyboard entry/Escape restores focus; fresh reads never put the viewer key in board URLs.')
})
