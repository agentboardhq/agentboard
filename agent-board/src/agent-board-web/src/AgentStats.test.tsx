import {render,screen,fireEvent,cleanup} from '@testing-library/react'
import {test,expect,vi,afterEach} from 'vitest'
import {AgentStats} from './AgentStats'
import type {AgentActivity} from './observed'
import type {BoardTask,Message} from './api'
afterEach(cleanup)
test('statistics filter actors, distinguish completion and disclose partial history',()=>{
 const back=vi.fn(),open=vi.fn()
 const agent={id:'one',held:[],lapsed:[],roster:null,lastWriteAt:null,declared:null} as unknown as AgentActivity
 const messages=[{sender:'one',kind:'update'},{sender:'other',kind:'message'}] as Message[]
 const tasks=[{id:1,title:'Mine',createdBy:'one',closedBy:'other',state:'done'},{id:2,title:'Completed by me',createdBy:'other',closedBy:'one',state:'done'}] as BoardTask[]
 render(<AgentStats agent={agent} messages={messages} tasks={tasks} scan={{messages:2,complete:false,oldestAt:null}} onBack={back} onOpenTask={open}/>)
 expect(screen.getByLabelText('update messages').getAttribute('value')).toBe('1')
 expect(screen.queryByLabelText('message messages')).toBeNull()
 expect(screen.getByText(/bounded history/)).toBeTruthy()
 expect(screen.getByText(/Missing usage is unknown/)).toBeTruthy()
 fireEvent.click(screen.getByText('#2 Completed by me'));expect(open).toHaveBeenCalledWith(2)
 fireEvent.click(screen.getByText('Back to agents'));expect(back).toHaveBeenCalled()
 console.log('Verified: agent statistics isolate actors and disclose incomplete history and unknown usage.')
})
