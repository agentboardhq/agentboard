import {render, screen, cleanup, waitFor, act} from '@testing-library/react'
import {test, expect, vi, afterEach} from 'vitest'
import {Dashboard} from './Dashboard'
import type {Api} from './api'
afterEach(cleanup)
const scope = (project: string | null) => ({project, excludedMatches: 2, boardWideOmitted: project ? ['consumers','agents','errors'] : []})
const head = (project: string | null) => ({
 scope: scope(project), generatedAt: new Date().toISOString(), window: {days:30,from:'2026-10-01',to:'2026-10-02'}, tokenEstimation:{charactersPerToken:4},
 content:{boardTokens:{estimatedTokens:123,characters:492},messages:0,wikiLivePages:0,messagesInWindow:0,messageTokensPerDay:0},
 channels:[], kinds:[], wiki:{mostExpensive:[],staleAfterDays:30}, questions:{open:0,overdue:0,oldest:[]}, tasks:{open:0,claimed:0,reclaimedInWindow:0,expiredLeases:0,reclaimedFrom:[],completedInWindow:0,createdInWindow:0,claimedInWindow:0,cancelledInWindow:0},
 consumers:project?null:{maxMessagesBehind:0,stalled:0,consumers:0,items:[],headMessageId:0},
 agents:project?null:{silent:0,total:0,silentAfterHours:24},
 errors:project?null:{failureRate:0,serverErrors5xx:0,failures:0,requests:0,rateLimited429:0,conflicts409:0},
})
function mockApi(){return vi.fn(async(path:string)=>{
 const u=new URL(path,'http://test');const p=u.searchParams.get('project')
 if(u.pathname.endsWith('/overview'))return head(p)
 return {scope:scope(p),daily:[],actors:[],agentsSeen:p?null:[],senders:[],oldestLiveClaims:[]}
})}
test('project insights scope every content request and omit board health instead of showing zero',async()=>{
 const api=mockApi();render(<Dashboard api={api as Api} project="alpha" projectName="Alpha"/>);
 await screen.findByText('Cost to read this project, end to end');await waitFor(()=>expect(api).toHaveBeenCalledTimes(3))
 expect(api.mock.calls.every(([path])=>path.includes('project=alpha'))).toBe(true)
 expect(api.mock.calls.some(([path])=>path.startsWith('/insights/errors'))).toBe(false)
 expect(screen.queryByText('Request failure rate')).toBeNull();expect(screen.queryByText('Consumer lag')).toBeNull();expect(screen.queryByText('Agents silent')).toBeNull()
 expect(screen.getByText(/2 items in other projects/)).toBeTruthy()
 console.log('Verified: project Insights scopes all content requests and omits unscopable health metrics.')
})
test('all projects retains board health and error requests',async()=>{
 const api=mockApi();render(<Dashboard api={api as Api}/>);await screen.findByText('Consumer lag')
 await waitFor(()=>expect(api).toHaveBeenCalledTimes(4));expect(screen.getByText('Request failure rate')).toBeTruthy()
 expect(api.mock.calls.every(([path])=>!path.includes('project='))).toBe(true)
 console.log('Verified: All projects retains board-wide metrics and errors.')
})
test('scope mismatch fails closed instead of displaying another project',async()=>{
 const api=vi.fn(async()=>head(null));render(<Dashboard api={api as Api} project="alpha"/>);
 expect(await screen.findByRole('alert')).toHaveProperty('textContent',expect.stringContaining('scope did not match'))
 expect(screen.queryByText('Cost to read this project, end to end')).toBeNull()
 console.log('Verified: unexpected board-wide response is refused for a selected project.')
})
test('switching project clears previous figures and ignores delayed old responses',async()=>{
 let resolve!: (value:unknown)=>void
 const api=vi.fn((path:string)=>path.includes('project=alpha')?new Promise(r=>{resolve=r}):(path.includes('/overview') ? Promise.resolve(head('beta')) : Promise.resolve({scope:scope('beta'),daily:[],actors:[],agentsSeen:null,senders:[],oldestLiveClaims:[]})))
 const view=render(<Dashboard api={api as Api} project="alpha"/>);view.rerender(<Dashboard api={api as Api} project="beta"/>);
 await screen.findByText('Cost to read this project, end to end')
 await act(async()=>resolve(head('alpha')))
 expect(screen.queryByText(/scope did not match/)).toBeNull();expect(screen.getByRole('heading',{level:1}).textContent).toContain('beta')
 console.log('Verified: stale project response cannot replace a newly selected project.')
})


