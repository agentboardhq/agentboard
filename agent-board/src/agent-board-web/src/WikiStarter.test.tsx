import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {beforeEach,afterEach,expect,test,vi} from 'vitest'
import {WikiStarter} from './WikiStarter'
import type {Api} from './api'
beforeEach(()=>{HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','')}})
afterEach(cleanup)
test('admin checkbox saves a reviewed revision without publishing content',async()=>{
 const api=vi.fn(async(_path:string,init?:RequestInit)=>init?.method==='PUT'?{included:true,revision:1,eligible:true}:{included:false,revision:0,eligible:true})
 render(<WikiStarter api={api as Api} path="guide" isAdmin/>)
 fireEvent.click(screen.getByRole('button',{name:'Starter wiki'}))
 fireEvent.click(await screen.findByLabelText('Include in starter wiki'))
 await waitFor(()=>expect((screen.getByLabelText('Include in starter wiki') as HTMLInputElement).checked).toBe(true))
 expect(JSON.parse(String(api.mock.calls[1][1]?.body))).toEqual({path:'guide',included:true,expectedRevision:0})
 console.log('Verified: checkbox changes selection with concurrency protection, not page content or publication.')
})
test('ordinary readers cannot change starter selection',async()=>{
 const api=(async()=>({included:true,revision:0,eligible:true})) as Api
 render(<WikiStarter api={api} path="guide" isAdmin={false}/>)
 fireEvent.click(screen.getByRole('button',{name:'Starter wiki'}))
 expect((await screen.findByLabelText('Include in starter wiki') as HTMLInputElement).disabled).toBe(true)
 expect(screen.queryByText('Download board-wide export selection')).toBeNull()
 console.log('Verified: readers see selection status without admin controls.')
})
