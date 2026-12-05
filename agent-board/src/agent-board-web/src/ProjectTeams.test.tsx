import {afterEach,expect,test,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {ProjectTeams} from './ProjectTeams'
import type {Api} from './api'
afterEach(cleanup)
const teams=[{id:'one',name:'One',memberCount:2,archivedAt:null},{id:'old',name:'Old',memberCount:1,archivedAt:'2026-01-01'}]
test('project team changes carry the read version and refresh after add and remove',async()=>{
 let ids:string[]=[],version=4
 const call=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init){const body=JSON.parse(init.body as string);expect(body.expectedVersion).toBe(version);version++;ids=body.linked?['one']:[];return {version}}
  return path.startsWith('/teams?')?teams:{version,teamIds:ids}
 })
 render(<ProjectTeams api={call as Api} project="p" isAdmin/>)
 await screen.findByText('No teams associated with this project.')
 expect(screen.queryByRole('option',{name:'Old (old)'})).toBeNull()
 fireEvent.change(screen.getByLabelText('Team'),{target:{value:'one'}})
 fireEvent.click(screen.getByRole('button',{name:'Add team to project'}))
 fireEvent.click(await screen.findByRole('button',{name:'Remove One from project'}))
 await screen.findByText('No teams associated with this project.')
 expect(version).toBe(6)
 console.log('Verified: association edits carry the current version and refresh; archived teams cannot be selected.')
})
test('uncertain save requires explicit refresh and never retries; read-only users cannot edit',async()=>{
 const call=vi.fn(async(path:string,init?:RequestInit)=>{if(init)throw new Error('Conflict');return path.startsWith('/teams?')?teams:{version:0,teamIds:['old']}})
 const view=render(<ProjectTeams api={call as Api} project="p" isAdmin/>)
 fireEvent.click(await screen.findByRole('button',{name:'Remove Old from project'}))
 await screen.findByRole('alert');expect(screen.queryByLabelText('Team')).toBeNull();expect(screen.queryByText('Project team change saved.')).toBeNull()
 await waitFor(()=>expect(call.mock.calls.filter(c=>c[1])).toHaveLength(1))
 fireEvent.click(screen.getByRole('button',{name:'Refresh teams'}));await screen.findByLabelText('Team')
 view.rerender(<ProjectTeams api={call as Api} project="p" isAdmin={false}/>)
 expect(screen.queryByLabelText('Team')).toBeNull();expect(screen.queryByRole('button',{name:'Remove Old from project'})).toBeNull()
 console.log('Verified: failures require a fresh read, never replay a write, and nonadmins have no mutation controls.')
})

 test('an acknowledged team change keeps its saved receipt through read-back failure and read-only recovery',async()=>{
 let saved=false,failRead=true
 const call=vi.fn(async(path:string,init?:RequestInit)=>{
 if(init){saved=true;return {version:1}}
 if(path.startsWith('/teams?'))return teams
 if(saved&&failRead)throw Error('Team read unavailable')
 return {version:saved?1:0,teamIds:saved?['one']:[]}
 })
 const view=render(<ProjectTeams api={call as Api} project="p" isAdmin/>)
 await screen.findByLabelText('Team');fireEvent.change(screen.getByLabelText('Team'),{target:{value:'one'}})
 fireEvent.click(screen.getByRole('button',{name:'Add team to project'}))
 await screen.findByText('Project team change saved.')
 expect((await screen.findByRole('alert')).textContent).toContain('Team read unavailable')
 expect(screen.queryByRole('button',{name:'Add team to project'})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Refresh teams'}));await screen.findByRole('alert')
 expect(screen.getByText('Project team change saved.')).toBeTruthy()
 failRead=false;fireEvent.click(screen.getByRole('button',{name:'Refresh teams'}));await screen.findByRole('button',{name:'Remove One from project'})
 expect(screen.getByText('Project team change saved.')).toBeTruthy()
 expect(call.mock.calls.filter(([,init])=>init)).toHaveLength(1)
 view.rerender(<ProjectTeams api={call as Api} project="next" isAdmin/>)
 await waitFor(()=>expect(call).toHaveBeenCalledWith('/projects/next/teams'));expect(screen.queryByText('Project team change saved.')).toBeNull()
 console.log('Verified: acknowledged team writes retain their receipt through failed and successful read-only refresh without replay.')
 })
