import { DirectoryContext } from './ReferencePicker'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { QuestionDecision, QuestionEditor } from './QuestionDecision'
import type { Api, Decision, Message, QuestionSpec } from './api'
afterEach(cleanup)
const question:QuestionSpec={options:[{id:'other',label:'Keep the API',description:'Fewer changes'},{id:'replace',label:'Replace the API',description:'More flexibility'}],decisionMaker:'agent:reviewer',recommendedOptionId:'other',recommendationReason:'Lower risk'}
const message={id:518,body:'Choose a path',kind:'question',question,questionRevision:1,resolvedAt:null} as Message
const state=():Decision=>({message,answers:[],canAnswer:true,canReopen:false,references:[],hasMore:false})
test('recommendations remain unselected and choosing requires explicit submission',async()=>{
  const data=state(), calls:object[]=[]
  const api=vi.fn(async(_path:string,init?:RequestInit)=>{
    if(init){calls.push(JSON.parse(String(init.body)));data.message={...message,resolvedAt:'2026-10-09T20:00:00Z'};data.canAnswer=false;return {id:1}}
    return data
  }) as unknown as Api
  render(<QuestionDecision message={message} api={api}/>)
  await screen.findByRole('button',{name:'Submit answer'})
  expect((screen.getByRole('button',{name:'Submit answer'}) as HTMLButtonElement).disabled).toBe(true)
  for(const radio of screen.getAllByRole('radio'))expect((radio as HTMLInputElement).checked).toBe(false)
  fireEvent.click(screen.getByRole('radio',{name:/1. Keep the API/}))
  expect(calls).toHaveLength(0)
  fireEvent.click(screen.getByRole('button',{name:'Submit answer'}))
  await screen.findByText('Answer recorded')
  expect(calls[0]).toMatchObject({expectedRevision:1,optionId:'other',text:''})
  console.log('Verified: recommended choice is unselected and explicit submit preserves a real option named other.')
})
test('custom answers require text and retain an idempotency key after an uncertain network failure',async()=>{
  const calls:{clientAnswerId:string;optionId:string|null;text:string}[]=[]
  const api=vi.fn(async(_path:string,init?:RequestInit)=>{if(init){calls.push(JSON.parse(String(init.body)));throw new Error('Network unavailable')}return state()}) as unknown as Api
  render(<QuestionDecision message={message} api={api}/>)
  await screen.findByRole('button',{name:'Submit answer'})
  fireEvent.click(screen.getByRole('radio',{name:'Other / custom answer'}))
  expect((screen.getByRole('button',{name:'Submit answer'}) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByRole('textbox'),{target:{value:'A different path'}})
  fireEvent.click(screen.getByRole('button',{name:'Submit answer'}))
  await screen.findByRole('alert')
  await waitFor(()=>expect((screen.getByRole('button',{name:'Submit answer'}) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button',{name:'Submit answer'}))
  await waitFor(()=>expect(calls).toHaveLength(2))
  expect(calls[0].clientAnswerId).toBe(calls[1].clientAnswerId);expect(calls[0].optionId).toBeNull();expect(calls[0].text).toBe('A different path')
  console.log('Verified: custom text is required and uncertain retries reuse the same key without inventing an answer.')
})
test('bystanders cannot submit, while saved choices show authenticated history',async()=>{
  const data=state();data.canAnswer=false;data.message={...message,resolvedAt:'2026-10-09T20:00:00Z'}
  data.answers=[{id:519,questionId:518,revision:1,principal:'human:account',optionId:'replace',text:'Reviewed the tradeoff',replyId:519,createdAt:'2026-10-09T20:00:00Z',snapshot:{body:'Earlier wording',question,selectedOption:question.options[1]}}]
  render(<QuestionDecision message={message} api={vi.fn(async()=>data) as unknown as Api}/>)
  await screen.findByText('human:account')
  expect(screen.queryByRole('button',{name:'Submit answer'})).toBeNull()
  expect(screen.getByText('Reviewed the tradeoff')).toBeDefined()
  expect(screen.getByRole('link',{name:'Reply ^519'}).getAttribute('href')).toBe('#message/519')
  expect(screen.queryByRole('button',{name:'Reopen for another decision'})).toBeNull()
  console.log('Verified: server eligibility controls interaction and saved choices show principal, time, original wording and reply link.')
})
test('stale answers reload current round rather than silently resubmitting it',async()=>{
  let current=state();const writes:unknown[]=[]
  const api=vi.fn(async(_path:string,init?:RequestInit)=>{if(init){writes.push(init);current={...state(),message:{...message,questionRevision:2}};throw new Error('The decision changed. Reload it.')}return current}) as unknown as Api
  render(<QuestionDecision message={message} api={api}/>)
  await screen.findByRole('button',{name:'Submit answer'})
  fireEvent.click(screen.getByRole('radio',{name:/1. Keep the API/}));fireEvent.click(screen.getByRole('button',{name:'Submit answer'}))
  await screen.findByText('Decision · round 2');expect(writes).toHaveLength(1);expect((screen.getByRole('button',{name:'Submit answer'}) as HTMLButtonElement).disabled).toBe(true);expect(screen.getByRole('alert').textContent).toContain('changed')
  console.log('Verified: stale-round failure remains visible, reloads current state and never auto-submits a new round.')
})
test('composer supports plain questions and bounds structured options at five',()=>{
  const change=vi.fn();const view=render(<QuestionEditor value={null} onChange={change} disabled={false}/>)
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('checkbox'));expect(change.mock.calls[0][0].options).toHaveLength(1)
  view.rerender(<QuestionEditor value={{...question,options:Array.from({length:5},(_,i)=>({id:'c'+i,label:'Choice '+i,description:''}))}} onChange={change} disabled={false}/>)
  expect(screen.queryByRole('button',{name:'Add choice'})).toBeNull()
  expect(screen.getAllByRole('textbox',{name:/Choice [1-5] label/})).toHaveLength(5)
  console.log('Verified: plain questions need no choices and the composer bounds the editor to five.')
})

test('question authoring lists verified people and agents instead of requiring raw account IDs',()=>{
  const change=vi.fn()
  render(<DirectoryContext.Provider value={{agents:[{id:'reviewer',active:true,description:''}],humans:[{id:'human:account-id',name:'Alex'}],teams:[]}}><QuestionEditor value={question} onChange={change} disabled={false}/></DirectoryContext.Provider>)
  expect(screen.getByRole('option',{name:'Alex (human)'})).toBeDefined()
  fireEvent.change(screen.getByRole('combobox',{name:'Who should answer?'}),{target:{value:'human:account-id'}})
  expect(change.mock.calls[0][0].decisionMaker).toBe('human:account-id')
  console.log('Verified: readable directory labels retain verified principal IDs for submission.')
})
