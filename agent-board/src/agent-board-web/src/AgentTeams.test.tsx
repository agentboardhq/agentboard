import {render,screen,fireEvent,waitFor,cleanup} from '@testing-library/react'
import {test,expect,vi,afterEach} from 'vitest'
import {AgentTeams} from './AgentTeams'
import type {Api} from './api'
afterEach(cleanup)
test('team changes use the selected agent and refresh confirmed membership',async()=>{
 const team={id:'dev',name:'Developers',archivedAt:null};let mine:typeof team[]=[]
 const api=vi.fn(async(path:string,init?:RequestInit)=>{if(init?.method){mine=init.method==='POST'?[team]:[];return {}}return path.includes('&agent=')?mine:[team]})
 render(<AgentTeams api={api as Api} agentId="worker" isAdmin onMembership={()=>{}}/>)
 await screen.findByText('No team memberships.')
 fireEvent.change(screen.getByLabelText('Team to add'),{target:{value:'dev'}});fireEvent.click(screen.getByText('Add to team'))
 await screen.findByText('Remove from Developers')
 expect(api).toHaveBeenCalledWith('/teams/dev/members',{method:'POST',body:JSON.stringify({agentId:'worker',role:'member'})})
 fireEvent.click(screen.getByText('Remove from Developers'));fireEvent.click(screen.getByText('Confirm removal'))
 await screen.findByText('No team memberships.')
 console.log('Verified: add/remove target the selected agent and refresh saved membership.')
})
test('readers cannot edit and uncertain writes require read recovery',async()=>{
 const team={id:'dev',name:'Developers',archivedAt:null}
 const api=vi.fn(async(path:string,init?:RequestInit)=>{if(init)throw new Error('offline');return path.includes('&agent=')?[]:[team]})
 const {rerender}=render(<AgentTeams api={api as Api} agentId="worker" isAdmin={false} onMembership={()=>{}}/>)
 await screen.findByText('No team memberships.');expect(screen.queryByText('Add to team')).toBeNull()
 rerender(<AgentTeams api={api as Api} agentId="worker" isAdmin onMembership={()=>{}}/>)
 fireEvent.change(screen.getByLabelText('Team to add'),{target:{value:'dev'}});fireEvent.click(screen.getByText('Add to team'))
 await screen.findByRole('alert');expect(screen.queryByText('Add to team')).toBeNull()
 fireEvent.click(screen.getByText('Refresh teams'));await screen.findByText('No team memberships.')
 await waitFor(()=>expect(api.mock.calls.filter(c=>c[1]?.method).length).toBe(1))
 console.log('Verified: readers have no mutations and recovery does not replay an uncertain write.')
})
