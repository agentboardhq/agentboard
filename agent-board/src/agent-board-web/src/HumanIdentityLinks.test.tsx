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


test('sponsorship save stays acknowledged through failed read retries without replaying the mapping',async()=>{
 let reads=0,writes=0
 const api=vi.fn(async(path:string,init?:RequestInit)=>{
  if(init){writes++;return {}}
  if(path==='/auth/legacy-users'){
   if(++reads===2||reads===3)throw Error('Mappings unavailable')
   return [{id:'legacy',name:'Legacy sponsor',humanId:null,version:reads===1?1:2,agentCount:1}]
  }
  return [{id:'pat',name:'Pat',enabled:true}]
 })
 render(<HumanIdentityLinks api={api as Api} isAdmin isLocal scope="administration" onLogout={()=>{}}/>)
 await screen.findByRole('option',{name:'Legacy sponsor · legacy · 1 agents'})
 fireEvent.change(screen.getByLabelText('Legacy sponsor'),{target:{value:'legacy'}})
 fireEvent.change(screen.getByLabelText('Verified account'),{target:{value:'pat'}})
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Reviewed sponsor'}})
 fireEvent.click(screen.getByText('Save sponsorship mapping'))
 await screen.findByText('Mappings unavailable')
 expect(screen.getByText(/Sponsorship mapping saved/)).toBeTruthy()
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('')
 fireEvent.change(screen.getByLabelText('Reason'),{target:{value:'Next reason'}})
 fireEvent.click(screen.getByText('Reload identity links'))
 await waitFor(()=>expect(reads).toBe(3))
 await screen.findByText('Mappings unavailable')
 expect(screen.getByText(/Sponsorship mapping saved/)).toBeTruthy()
 fireEvent.click(screen.getByText('Reload identity links'))
 await waitFor(()=>expect(screen.queryByText('Mappings unavailable')).toBeNull())
 expect((screen.getByLabelText('Reason') as HTMLInputElement).value).toBe('Next reason')
 expect(writes).toBe(1)
 console.log('Verified: mapping acknowledgement precedes reads and survives retries while recovery preserves unrelated input and never repeats the PUT.')
})

test('initial inbox read failure recovers by reading without submitting proof',async()=>{
 const api=vi.fn().mockRejectedValueOnce(Error('Inbox unavailable')).mockResolvedValue({inboxId:'native',linked:false,version:3,name:'Pat',nativeInboxUsed:false})
 render(<HumanIdentityLinks api={api as Api} isAdmin={false} isLocal={false} scope="personal" onLogout={()=>{}}/>)
 await screen.findByText('Inbox unavailable')
 expect(screen.queryByLabelText('Legacy personal PM token')).toBeNull()
 fireEvent.click(screen.getByText('Reload identity links'))
 await screen.findByLabelText('Legacy personal PM token')
 expect(api.mock.calls.every(call=>call.length===1)).toBe(true)
 console.log('Verified: inbox read failure offers a GET-only retry without inventing state or submitting credentials.')
})
