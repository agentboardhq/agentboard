import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {afterEach,expect,test,vi} from 'vitest'
import type {Api} from './api'
import {HumanIdentityLinks} from './HumanIdentityLinks'
afterEach(cleanup)
test('adopting an inbox sends proof only to the link endpoint and signs out the revoked session',async()=>{
 const call=vi.fn(async(_path:string,init?:RequestInit)=>init?{signInAgain:true}:{inboxId:'native',linked:false,version:3,name:'Pat',nativeInboxUsed:false}),logout=vi.fn()
 render(<HumanIdentityLinks api={call as Api} isAdmin={false} isLocal={false} onLogout={logout}/>)
 fireEvent.change(await screen.findByLabelText('Legacy personal PM token'),{target:{value:'pmh_test-only'}})
 fireEvent.click(screen.getByRole('button',{name:'Link this inbox and sign out'}))
 await waitFor(()=>expect(logout).toHaveBeenCalledOnce())
 expect(call).toHaveBeenCalledWith('/auth/inbox-link',{method:'POST',body:JSON.stringify({token:'pmh_test-only',expectedVersion:3})})
 expect((screen.getByLabelText('Legacy personal PM token') as HTMLInputElement).value).toBe('')
 console.log('Verified: explicit inbox proof uses the reviewed version, clears the secret and leaves the revoked session.')
})
test('a used native inbox does not offer credential adoption that would hide existing conversations',async()=>{
 const call=vi.fn(async()=>({inboxId:'native',linked:false,version:0,name:'Pat',nativeInboxUsed:true}))
 render(<HumanIdentityLinks api={call as Api} isAdmin={false} isLocal={false} onLogout={()=>{}}/>)
 await screen.findByText(/already contains conversations/)
 expect(screen.queryByLabelText('Legacy personal PM token')).toBeNull()
 console.log('Verified: used account inboxes cannot be displaced through the linking UI.')
})
