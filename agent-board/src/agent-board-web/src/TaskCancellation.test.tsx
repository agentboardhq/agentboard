import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {afterEach,beforeEach,expect,test,vi} from 'vitest'
import {TaskCancellation} from './TaskCancellation'
import type {Api,BoardTask} from './api'
const task=(id:number,parentId:number|null=null,storedState='open')=>({id,parentId,title:'Task '+id,storedState,state:storedState,assignee:null}) as BoardTask
beforeEach(()=>{HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','')};HTMLDialogElement.prototype.close=function(){this.removeAttribute('open')}})
afterEach(cleanup)
test('impact traversal includes grandchildren beyond completed ancestors and pages without inheriting task filters',async()=>{
 const paths:string[]=[]
 const api=(async(path:string)=>{paths.push(path);if(path==='/tasks/1')return task(1);const q=new URLSearchParams(path.split('?')[1]);const parent=Number(q.get('parent'));const after=Number(q.get('afterId'));return {items:parent===1?(after?[task(3,1)]:[task(2,1,'done')]):parent===2?[task(4,2)]:[],hasMore:parent===1&&!after,nextCursor:2}}) as Api
 const confirm=vi.fn(async()=>null),close=vi.fn()
 render(<TaskCancellation api={api} task={task(1)} active onConfirm={confirm} onClose={close}/> )
 expect((screen.getByRole('button',{name:'Cancel task and active descendants'}) as HTMLButtonElement).disabled).toBe(true)
 await screen.findByText('2 active descendants will also be cancelled.')
 expect(screen.getByText(/#4 — Task 4/)).toBeTruthy()
 expect(screen.getByText('1 completed or already cancelled descendants will be kept.')).toBeTruthy()
 expect(paths.every(path=>!/[?&](state|channel|assignee|rootsOnly)=/.test(path))).toBe(true)
 fireEvent.click(screen.getByRole('button',{name:'Cancel task and active descendants'}))
 await waitFor(()=>expect(close).toHaveBeenCalledOnce())
 expect(confirm).toHaveBeenCalledOnce()
 console.log('Verified: complete paginated descendant impact crosses terminal ancestors and excludes only terminal states from affected work.')
})
test.each(['failure','truncated','excluded','cycle'])('an incomplete %s preview cannot authorize cancellation',async(mode)=>{
 const api=(async(path:string)=>{if(path==='/tasks/1')return task(1);if(mode==='failure')throw Error('Read failed');return {items:mode==='cycle'?[task(1,1)]:[],hasMore:mode==='truncated',nextCursor:0,scope:{excludedMatches:mode==='excluded'?1:0}}}) as Api
 const confirm=vi.fn(async()=>null)
 render(<TaskCancellation api={api} task={task(1)} active onConfirm={confirm} onClose={()=>{}}/>)
 await screen.findByRole('alert')
 expect((screen.getByRole('button',{name:'Cancel task and active descendants'}) as HTMLButtonElement).disabled).toBe(true)
 fireEvent.click(screen.getByRole('button',{name:'Cancel task and active descendants'}))
 expect(confirm).not.toHaveBeenCalled()
 console.log('Verified: incomplete '+mode+' preview is explicit and cancellation stays disabled.')
})
test('failed cancellation keeps the review open and requires a fresh preview before retry',async()=>{
 const api=vi.fn(async(path:string)=>path==='/tasks/1'?task(1):({items:[],hasMore:false,nextCursor:0})) as Api
 const confirm=vi.fn(async()=> 'Cancellation conflict'),close=vi.fn()
 render(<TaskCancellation api={api} task={task(1)} active onConfirm={confirm} onClose={close}/>)
 await screen.findByText('0 active descendants will also be cancelled.')
 fireEvent.click(screen.getByRole('button',{name:'Cancel task and active descendants'}))
 await screen.findByText('Cancellation conflict')
 expect(close).not.toHaveBeenCalled()
 expect((screen.getByRole('button',{name:'Cancel task and active descendants'}) as HTMLButtonElement).disabled).toBe(true)
 fireEvent.click(screen.getByRole('button',{name:'Refresh preview'}))
 await screen.findByText('0 active descendants will also be cancelled.')
 expect(confirm).toHaveBeenCalledOnce()
 console.log('Verified: a failed cancellation retains the modal and refreshing its impact never repeats the mutation.')
})

test('oversized descendant sets and already closed roots never enable cancellation',async()=>{
 const api=(async(path:string)=>path==='/tasks/1'?task(1):{items:Array.from({length:201},(_,i)=>task(i+2,1)),hasMore:false,nextCursor:0}) as Api
 const confirm=vi.fn(async()=>null)
 const view=render(<TaskCancellation api={api} task={task(1)} active onConfirm={confirm} onClose={()=>{}}/>)
 await screen.findByText(/exceeds 200 descendants/)
 expect((screen.getByRole('button',{name:'Cancel task and active descendants'}) as HTMLButtonElement).disabled).toBe(true)
 view.unmount()
 render(<TaskCancellation api={(async()=>task(1,null,'cancelled')) as Api} task={task(1)} active onConfirm={confirm} onClose={()=>{}}/>)
 await screen.findByText(/is now cancelled and cannot be cancelled/)
 expect(confirm).not.toHaveBeenCalled()
 console.log('Verified: bounded previews and refreshed terminal roots cannot authorize a cancellation or replay an uncertain earlier request.')
})
