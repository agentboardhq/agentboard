import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {afterEach,expect,test,vi} from 'vitest'
import type {Api} from './api'
import {RelatedIssues} from './RelatedIssues'
afterEach(cleanup)

test('task and milestone backlinks query canonical relations and retain resolved issues',async()=>{
 const navigate=vi.fn(),report=vi.fn()
 const call=vi.fn(async(_path:string)=>({items:[{id:8,title:'Reported failure',status:'resolved',severity:'high',project:'demo'}],hasMore:false,nextCursor:8}))
 const view=render(<RelatedIssues api={call as Api} taskId={12} onNavigate={navigate} onReport={report}/> )
 const link=await screen.findByRole('link',{name:'Reported failure'})
 expect(call.mock.calls[0][0]).toContain('taskId=12')
 expect(link.getAttribute('href')).toBe('#issue/8?in=demo')
 fireEvent.click(link);expect(navigate).toHaveBeenCalledWith(expect.objectContaining({kind:'issue',target:'8'}))
 fireEvent.click(screen.getByText('Report or link an issue'));expect(report).toHaveBeenCalledOnce()
 view.rerender(<RelatedIssues api={call as Api} milestoneId={7}/>)
 await waitFor(()=>expect(call.mock.calls.some(([path])=>String(path).includes('milestoneId=7'))).toBe(true))
 console.log('Verified: issue backlinks use server task/milestone relations, show resolved reports and navigate to stable issue identity.')
})

test('a failed backlink read remains visible and can be retried',async()=>{
 const call=vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({items:[],hasMore:false,nextCursor:0})
 render(<RelatedIssues api={call as Api} taskId={12}/> )
 expect(await screen.findByRole('alert')).toHaveProperty('textContent',expect.stringContaining('Offline'))
 expect(screen.queryByText('No issues linked yet.')).toBeNull()
 fireEvent.click(screen.getByText('Retry linked issues'))
 await screen.findByText('No issues linked yet.')
 console.log('Verified: unavailable issue links are never presented as an empty relation.')
})
