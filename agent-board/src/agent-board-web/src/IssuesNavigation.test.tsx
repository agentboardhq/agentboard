import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'
vi.mock('./Wiki',()=>({Wiki:()=>null}))
vi.mock('./Tasks',()=>({Tasks:()=> <h1>Task inspection</h1>}))
vi.mock('./useBoard',async original=>{
 const real=await original<typeof import('./useBoard')>()
 const board={channels:[],caller:{isAdmin:true,agentId:null},messages:[],unresolved:[],openTasks:0,connection:'connected',error:'',setError:()=>{},loading:false,hasOlder:false,loadingOlder:false,moreUnresolved:false,excludedHere:0,excludedQuestions:0,wikiTick:0,taskTick:0,add:()=>{},patch:()=>{},sync:()=>{}}
 return {...real,useBoard:()=>board}
})
vi.mock('./api',async original=>{
 const real=await original<typeof import('./api')>()
 const issue={id:7,project:'agentboard',title:'Setup failure',description:'Initial report',status:'triaged',severity:'high',version:1,canEdit:true,taskIds:[26],milestoneIds:[]}
 return {...real,createApi:()=>async(path:string)=>{
  if(path.startsWith('/projects'))return {items:[{id:'agentboard',name:'AgentBoard',description:''}],visibility:'all',notice:'',projectMode:{mode:'multi',version:0}}
  if(path.startsWith('/issues/7'))return {issue,events:[]}
  if(path.startsWith('/issues'))return {items:[issue],hasMore:false,nextCursor:null}
  if(path.startsWith('/tasks/'))return {title:'Repair setup'}
  if(path.startsWith('/roster'))return {agents:[]}
  if(path.startsWith('/ownership/actors')||path.startsWith('/teams')||path.startsWith('/channels'))return []
  if(path.startsWith('/version'))return {version:'test',schema:4}
  return null
 }}
})
afterEach(()=>{cleanup();sessionStorage.clear();localStorage.clear();history.replaceState(null,'','/')})
test('issue drafts survive sidebar navigation and opening linked task details',async()=>{
 sessionStorage.setItem('board-token','test-token');history.replaceState(null,'','/#issue/7?in=agentboard');Element.prototype.scrollIntoView=()=>{}
 render(<App/>);fireEvent.click(await screen.findByRole('button',{name:'Edit issue'}));fireEvent.change(screen.getByLabelText('Title'),{target:{value:'Unsaved issue title'}})
 fireEvent.click(screen.getByRole('button',{name:/^Tasks/}));await screen.findByRole('heading',{name:'Task inspection'});expect(screen.queryByRole('textbox',{name:'Title'})).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Issues · Triage'}));expect((screen.getByRole('textbox',{name:'Title'}) as HTMLInputElement).value).toBe('Unsaved issue title');expect(location.hash).toBe('#issue/7?in=agentboard')
 const link=screen.getByRole('link',{name:'Open details'});await act(async()=>{location.hash=link.getAttribute('href')!;window.dispatchEvent(new HashChangeEvent('hashchange'))});await screen.findByRole('heading',{name:'Task inspection'});fireEvent.click(screen.getByRole('button',{name:'Issues · Triage'}));await waitFor(()=>expect((screen.getByRole('textbox',{name:'Title'}) as HTMLInputElement).value).toBe('Unsaved issue title'));expect(location.hash).toBe('#issue/7?in=agentboard');console.log('Verified: navigating through the sidebar or a linked-work hash retains the issue editor and returns to its original scoped route.')
})
