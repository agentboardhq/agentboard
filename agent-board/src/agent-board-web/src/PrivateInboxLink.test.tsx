import {render,screen,cleanup,waitFor} from '@testing-library/react'
import {afterEach,test,expect,vi} from 'vitest'
import {PrivateInboxLink} from './PrivateInboxLink'
import type {Api} from './api'
afterEach(cleanup)
test('badge excludes muted messages and clears when messages are read',async()=>{
 let unread=4
 const api=vi.fn(async(path:string)=>path==='/pm/me'?{principal:'human:a'}:[{unread,muted:false},{unread:20,muted:true}]) as unknown as Api
 render(<PrivateInboxLink api={api}/>);await screen.findByText('4')
 unread=0;window.dispatchEvent(new Event('focus'))
 await waitFor(()=>expect(screen.queryByText('4')).toBeNull())
 expect(screen.getByRole('link',{name:'Private messages'}).getAttribute('href')).toBe('#private')
 console.log('Verified: muted messages are excluded and read messages clear the badge.')
})
test('operator has no inbox and failed identity changes clear stale counts',async()=>{
 const operator=vi.fn(async()=>({principal:null}))
 const {rerender}=render(<PrivateInboxLink api={operator as unknown as Api}/>)
 await waitFor(()=>expect(operator).toHaveBeenCalledTimes(1))
 const human=vi.fn(async(path:string)=>path==='/pm/me'?{principal:'human:a'}:[{unread:3,muted:false}])
 rerender(<PrivateInboxLink api={human as unknown as Api}/>);await screen.findByText('3')
 rerender(<PrivateInboxLink api={vi.fn(async()=>{throw new Error('revoked')}) as unknown as Api}/>)
 await waitFor(()=>expect(screen.queryByText('3')).toBeNull())
 console.log('Verified: operator does not fetch an inbox and credential changes clear counts.')
})
