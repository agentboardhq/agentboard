import {act,fireEvent,render,screen,cleanup,waitFor} from '@testing-library/react'
import {afterEach,test,expect,vi} from 'vitest'
import {PrivateMessages} from './PrivateMessages'
import {isPrivateRoute} from './privateRoute'
import App from './App'
// Only for the App-level route test: a signed-in board would dial a real hub, as App.test.tsx explains.
vi.mock('@microsoft/signalr',()=>{const hub={on:()=>{},onreconnecting:()=>{},onreconnected:()=>{},onclose:()=>{},start:()=>new Promise(()=>{}),stop:()=>Promise.resolve()}
 class HubConnectionBuilder{withUrl(){return this}withAutomaticReconnect(){return this}configureLogging(){return this}build(){return hub}}
 return {HubConnectionBuilder,HttpTransportType:{WebSockets:1},LogLevel:{Error:4}}})
// Opening a conversation writes it to the address bar (#657), which jsdom shares between tests; without the reset a
// test would start inside the previous test's conversation.
afterEach(()=>{cleanup();vi.unstubAllGlobals();history.replaceState(null,'','/');sessionStorage.clear();localStorage.clear()})
const json=(x:unknown,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}})
test('private inbox renders untrusted content as text without remote images or executable markup',async()=>{
 const fetch=vi.fn(async(url:string)=>{
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:false})
 if(url.endsWith('/people'))return json([{principal:'agent:b',name:'Worker'}])
 if(url.endsWith('/conversations'))return json([{id:'c',peer:'agent:b',creator:'human:a',accepted:true,blocked:false,muted:false,unread:1}])
 return json({items:[{id:1,sender:'agent:b',body:'<img src="https://untrusted.invalid/tracker">\n![x](https://untrusted.invalid/image)',createdAt:'2026-10-01T00:00:00Z'}],hasMore:false})
 });vi.stubGlobal('fetch',fetch)
 render(<PrivateMessages initialToken="human-test"/>);fireEvent.click(await screen.findByRole('button',{name:/Worker/}))
 await screen.findByText(/<img src=/);expect(document.querySelector('img')).toBeNull()
 console.log('Verified: private message text never fetches remote images or executes user HTML.')
})
test('failed private sends retain the draft and reuse the same idempotency key on retry',async()=>{
 const bodies:string[]=[];let fail=true
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:false})
 if(url.endsWith('/people'))return json([{principal:'agent:b',name:'Worker'}])
 if(url.endsWith('/conversations'))return json([{id:'c',peer:'agent:b',creator:'human:a',accepted:true,blocked:false,muted:false,unread:0}])
 if(init?.method==='POST'){bodies.push(String(init.body));if(fail){fail=false;return json({title:'Temporary failure'},503)}return json({id:1},201)}
 return json({items:[],hasMore:false})
 }))
 render(<PrivateMessages initialToken="human-test"/>);fireEvent.click(await screen.findByRole('button',{name:/^Worker/}))
 fireEvent.change(await screen.findByLabelText('Private message'),{target:{value:'keep my draft'}});fireEvent.click(screen.getByText('Send'))
 await screen.findByRole('alert');expect((screen.getByLabelText('Private message') as HTMLTextAreaElement).value).toBe('keep my draft')
 fireEvent.click(screen.getByText('Send'));await waitFor(()=>expect(bodies.length).toBe(2));expect(bodies[0]).toBe(bodies[1])
 console.log('Verified: uncertain sends preserve the draft and retry the same operation without duplicating delivery.')
})
test('shared operator identity receives administration controls rather than a private conversation inbox',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>json(url.endsWith('/me')?{principal:null,isAdmin:true}:[])))
 render(<PrivateMessages initialToken="operator-test"/>);await screen.findByText('PM access')
 expect(screen.queryByRole('navigation',{name:'Private inbox'})).toBeNull()
 console.log('Verified: operator UI does not masquerade as an authenticated human participant.')
})

test('named human administrators can switch between their personal inbox and administration',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>json(url.endsWith('/me')?{principal:'human:admin-person',isAdmin:true}:[])))
 render(<PrivateMessages initialToken="named-admin-test"/>);
 await screen.findByRole('button',{name:'My inbox'})
 expect(screen.queryByText('PM access')).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Administration'}))
 await screen.findByText('PM access')
 fireEvent.click(screen.getByRole('button',{name:'My inbox'}))
 await waitFor(()=>expect(screen.queryByRole('heading',{name:'PM access'})).toBeNull())
 console.log('Verified: a named administrator retains a personal inbox and explicitly switches to administration.')
})

test('checking an existing board session does not flash the separate token form',async()=>{
 let finish!: (value: Response) => void
 vi.stubGlobal('fetch',vi.fn((url:string)=>url.endsWith('/me')?new Promise<Response>(resolve=>{finish=resolve}):Promise.resolve(json([]))))
 render(<PrivateMessages initialToken="session-test"/>)
 expect(screen.getByRole('status').textContent).toContain('Checking')
 expect(screen.queryByLabelText(/Personal PM token/)).toBeNull()
 await act(async()=>finish(json({principal:'human:a',isAdmin:false})))
 await screen.findByText(/No conversations yet/)
 expect(screen.getByText('Select a conversation')).toBeTruthy()
 expect(screen.queryByRole('button',{name:'Send'})).toBeNull()
 console.log('Verified: an existing session is checked before credential entry, and an empty inbox gives actionable guidance.')
})

test('an unavailable inbox shows the error instead of claiming there are no conversations',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url.endsWith('/me')?json({principal:'human:a',isAdmin:false}):json({title:'Temporarily unavailable'},503)))
 render(<PrivateMessages initialToken="session-test"/>)
 await screen.findByRole('alert')
 expect(screen.queryByText(/No conversations yet/)).toBeNull()
 console.log('Verified: failed inbox retrieval is distinct from an empty inbox.')
})

// #530: a report shares the reason and exactly the messages the reporter ticks -- nothing else -- and the delete
// confirmation says the other person keeps their copy, because between humans that is now what happens.
const conversation=(peer:string)=>[{id:'c',peer,creator:'human:a',accepted:true,blocked:false,muted:false,unread:0}]
function inbox(peer:string,sent:{url:string;body:string|null;method?:string}[]){
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
  if(init?.method&&init.method!=='GET'){sent.push({url,body:init.body?String(init.body):null,method:init.method});return new Response(null,{status:204})}
  if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:false})
  if(url.endsWith('/people'))return json([{principal:peer,name:'Peer'}])
  if(url.endsWith('/conversations'))return json(conversation(peer))
  return json({items:[{id:7,sender:peer,body:'abusive text',createdAt:'2026-10-01T00:00:00Z'},{id:8,sender:peer,body:'unrelated',createdAt:'2026-10-01T00:01:00Z'}],hasMore:false})
 }))
}
test('a report sends the typed reason and exactly the messages the reporter ticks',async()=>{
 const sent:{url:string;body:string|null}[]=[];inbox('human:b',sent)
 render(<PrivateMessages initialToken="human-test"/>);fireEvent.click(await screen.findByRole('button',{name:/^Peer/}))
 await screen.findByText('abusive text');fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.click(screen.getByLabelText('Attach message 7 to the report'))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'harassment'}})
 expect(screen.getByText(/copies are deleted after 90 days/)).toBeTruthy()
 fireEvent.click(screen.getByRole('button',{name:'Send report'}))
 await waitFor(()=>expect(sent.length).toBe(1))
 expect(sent[0].url).toContain('/pm/conversations/c/report')
 expect(JSON.parse(sent[0].body!)).toEqual({reason:'harassment',messageIds:[7]})
 console.log('Verified: the report carries the typed reason and only the ticked message id.')
})
test('the delete button and confirmation say the other human keeps their copy, and that an agent conversation goes for both',async()=>{
 for(const [peer,expected,button] of [['human:b',/The other person keeps their copy/,'Delete my history and block'],['agent:b',/for you and the agent/,'Delete history for both and block']] as const){
  const sent:{url:string;body:string|null}[]=[];inbox(peer,sent)
  const asked:string[]=[];vi.stubGlobal('confirm',(text:string)=>{asked.push(text);return false})
  render(<PrivateMessages initialToken="human-test"/>);fireEvent.click(await screen.findByRole('button',{name:/^Peer/}))
  fireEvent.click(await screen.findByRole('button',{name:button}))
  expect(asked[0]).toMatch(expected);expect(sent.length).toBe(0)
  if(peer.startsWith('agent:'))expect(screen.queryByRole('button',{name:'Delete my history and block'})).toBeNull()
  cleanup()
 }
 console.log('Verified: the confirmation states whose copy is deleted, for a human peer and for an agent peer.')
})
test('an administrator sees the attached evidence as plain text, with its retention date',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
  if(url.endsWith('/me'))return json({principal:null,isAdmin:true})
  if(url.endsWith('/reports'))return json([{id:'r1',reporter:'human:b',reason:'harassment',evidence_expires_at:'2027-01-08T00:00:00Z',
   evidence:[{message_id:7,sender:'human:a',body:'<img src="https://untrusted.invalid/x">',sent_at:'2026-10-01T00:00:00Z'}]}])
  return json([])
 }))
 render(<PrivateMessages initialToken="operator-test"/>)
 const list=await screen.findByRole('list',{name:'Evidence for report r1'})
 expect(list.textContent).toContain('<img src=');expect(document.querySelector('img')).toBeNull()
 expect(screen.getByText(/kept until/)).toBeTruthy()
 console.log('Verified: report evidence renders inert, attributed and dated for administrators.')
})

// #656 (#525 slice): who each conversation is with and where it stands, from what the inbox already receives.
function identityInbox(conversations:object[],people:object[],messages:object[]=[]){
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
  if(url.endsWith('/me'))return json({principal:'human:me',isAdmin:false})
  if(url.endsWith('/people'))return json(people)
  if(url.endsWith('/conversations'))return json(conversations)
  return json({items:messages,hasMore:false})
 }))
}
test('your own messages say You, never your raw principal, while the peer keeps their name',async()=>{
 identityInbox([{id:'c',peer:'human:b',creator:'human:me',accepted:true,blocked:false,muted:false,unread:0}],[{principal:'human:b',name:'Bea'}],
  [{id:1,sender:'human:me',body:'mine',createdAt:'2026-10-01T00:00:00Z'},{id:2,sender:'human:b',body:'theirs',createdAt:'2026-10-01T00:01:00Z'}])
 render(<PrivateMessages initialToken="human-test"/>);fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 const mine=(await screen.findByText('mine')).closest('article')!,theirs=screen.getByText('theirs').closest('article')!
 expect(mine.querySelector('strong')!.textContent).toBe('You');expect(theirs.querySelector('strong')!.textContent).toBe('Bea')
 expect(document.querySelector('.pm-conversation article')!.textContent).not.toContain('human:me')
 console.log('Verified: the reader sees their own messages as You and the peer under their display name.')
})
test('each conversation says whether it is a human or an agent and whose move a pending invitation is',async()=>{
 identityInbox([
  {id:'in',peer:'human:b',creator:'human:b',accepted:false,blocked:false,muted:false,unread:0},
  {id:'out',peer:'agent:w',creator:'human:me',accepted:false,blocked:false,muted:false,unread:0},
  {id:'quiet',peer:'human:c',creator:'human:me',accepted:true,blocked:true,muted:true,unread:4}],
  [{principal:'human:b',name:'Bea'},{principal:'agent:w',name:'Worker'},{principal:'human:c',name:'Cal'}])
 render(<PrivateMessages initialToken="human-test"/>)
 const list=await screen.findByRole('navigation',{name:'Private inbox'})
 const entry=(name:RegExp)=>Array.from(list.querySelectorAll('button')).find(b=>name.test(b.textContent??''))!.textContent
 await waitFor(()=>expect(entry(/^Bea/)).toBeTruthy())
 expect(entry(/^Bea/)).toMatch(/Human.*invited you, accept to reply/)
 expect(entry(/^Worker/)).toMatch(/Agent.*waiting for them to accept/)
 expect(entry(/^Cal/)).toMatch(/blocked · muted/);expect(entry(/^Cal/)).not.toMatch(/unread/)
 console.log('Verified: list entries name the kind of participant and whose move an invitation is; a muted conversation shows no unread count.')
})
test('the open conversation names its exact participant and who started it, so equal display names stay distinct',async()=>{
 identityInbox([
  {id:'one',peer:'human:alex-1',creator:'human:alex-1',accepted:true,blocked:false,muted:false,unread:0},
  {id:'two',peer:'human:alex-2',creator:'human:me',accepted:true,blocked:false,muted:false,unread:0}],
  [{principal:'human:alex-1',name:'Alex'},{principal:'human:alex-2',name:'Alex'}])
 render(<PrivateMessages initialToken="human-test"/>)
 const buttons=await screen.findAllByRole('button',{name:/^Alex/})
 expect(buttons.map(b=>b.title)).toEqual(['human:alex-1','human:alex-2'])
 fireEvent.click(buttons[0]);const conversation=screen.getByRole('region',{name:'Conversation'})
 await waitFor(()=>expect(conversation.textContent).toContain('human:alex-1'))
 expect(conversation.textContent).toContain('Alex started this conversation')
 fireEvent.click(buttons[1]);await waitFor(()=>expect(conversation.textContent).toContain('human:alex-2'))
 expect(conversation.textContent).toContain('You started this conversation')
 console.log('Verified: two participants with the same name are told apart by principal, and the header says who started each conversation.')
})
test('a peer who has left the people list is still shown by principal and kind rather than as a blank',async()=>{
 identityInbox([{id:'c',peer:'agent:retired',creator:'human:me',accepted:true,blocked:false,muted:false,unread:0}],[])
 render(<PrivateMessages initialToken="human-test"/>)
 const entry=await screen.findByRole('button',{name:/^agent:retired/})
 expect(entry.textContent).toContain('Agent')
 console.log('Verified: a conversation whose peer is no longer listed still says who and what it is.')
})

// #657: one link per conversation. What must hold: a link to your own conversation opens it; choosing one moves the
// address and Back/Forward follow it; any other id gets one answer and is never sent to the server; signing out
// leaves no conversation in the address.
const two=[{id:'c1',peer:'human:b',creator:'human:me',accepted:true,blocked:false,muted:false,unread:0},
 {id:'c2',peer:'human:c',creator:'human:me',accepted:true,blocked:false,muted:false,unread:0}]
function linkedInbox(requests:string[]){
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{requests.push(url)
  if(url.endsWith('/me'))return json({principal:'human:me',isAdmin:false})
  if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'},{principal:'human:c',name:'Cal'}])
  if(url.endsWith('/conversations'))return json(two)
  const id=/conversations\/([^/]+)\/messages/.exec(url)?.[1]
  return json({items:[{id:1,sender:id==='c1'?'human:b':'human:c',body:'in '+id,createdAt:'2026-10-01T00:00:00Z'}],hasMore:false})
 }))
}
test('a link opens that conversation, choosing another moves the address, and Back and Forward follow',async()=>{
 const requests:string[]=[];linkedInbox(requests);history.replaceState(null,'','/#private/c2')
 render(<PrivateMessages initialToken="human-test"/>)
 await screen.findByText('in c2')
 fireEvent.click(screen.getByRole('button',{name:/^Bea/}))
 await screen.findByText('in c1');expect(location.hash).toBe('#private/c1')
 history.back();await screen.findByText('in c2');expect(location.hash).toBe('#private/c2')
 history.forward();await screen.findByText('in c1')
 console.log('Verified: a direct link opens its conversation, and the address and browser history track which one is open.')
})
test('an id that is not one of your conversations gets one neutral answer and is never sent to the server',async()=>{
 const pane:string[]=[]
 for(const id of ['someone-elses','c3','%2E%2E%2Fadmin']){
  const requests:string[]=[];linkedInbox(requests);history.replaceState(null,'','/#private/'+id)
  render(<PrivateMessages initialToken="human-test"/>)
  const answer=await screen.findByRole('heading',{name:'Conversation not available'})
  pane.push(answer.parentElement!.textContent!)
  expect(requests.filter(u=>u.includes(id)||u.includes('/messages'))).toEqual([])
  cleanup()
 }
 expect(new Set(pane).size).toBe(1)
 console.log('Verified: missing, foreign and malformed ids read identically and none of them is ever requested.')
})
test('the unavailable answer waits for the inbox, and Back to inbox returns to the list',async()=>{
 // The conversation list is held back, so the check below runs while the inbox is genuinely loading -- not merely
 // before it has mounted, which would pass whatever the page did.
 let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve})
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
  if(url.endsWith('/me'))return json({principal:'human:me',isAdmin:false})
  if(url.endsWith('/people'))return json([])
  if(url.endsWith('/conversations')){await held;return json(two)}
  return json({items:[],hasMore:false})
 }));history.replaceState(null,'','/#private/nope')
 render(<PrivateMessages initialToken="human-test"/>)
 await screen.findByText('Opening conversation…')
 expect(screen.queryByRole('heading',{name:'Conversation not available'})).toBeNull()
 await act(async()=>release())
 fireEvent.click(await screen.findByRole('button',{name:'Back to inbox'}))
 await screen.findByText('Select a conversation');expect(location.hash).toBe('#private')
 console.log('Verified: nothing is declared unavailable before the inbox has loaded, and the way back is one click.')
})
test('signing out of PM tidies the current address by replacing it, not by adding a history entry',async()=>{
 const requests:string[]=[];linkedInbox(requests);history.replaceState(null,'','/#private/c1')
 const before=history.length
 render(<PrivateMessages initialToken="human-test"/>);await screen.findByText('in c1')
 fireEvent.click(screen.getByRole('button',{name:'Sign out of PM'}))
 expect(location.hash).toBe('#private');expect(history.length).toBe(before)
 console.log('Verified: sign-out replaces the current conversation address; it makes no claim about earlier entries.')
})
// Review ^1382: replaceState tidies one entry. After opening c1 then c2 and signing out, c1 is STILL one Back press
// away -- by design nothing erases history. What must hold is that landing there signed out shows nothing.
test('Back to an earlier conversation after signing out of PM neither fetches nor shows its messages',async()=>{
 const requests:string[]=[];linkedInbox(requests);history.replaceState(null,'','/#private/c1')
 render(<PrivateMessages initialToken="human-test"/>);await screen.findByText('in c1')
 fireEvent.click(screen.getByRole('button',{name:/^Cal/}));await screen.findByText('in c2')
 fireEvent.click(screen.getByRole('button',{name:'Sign out of PM'}))
 const signedOut=requests.length
 history.back();await waitFor(()=>expect(location.hash).toBe('#private/c1'))
 await new Promise(resolve=>setTimeout(resolve,50))
 expect(screen.getByLabelText(/Personal PM token/)).toBeTruthy()
 expect(screen.queryByText('in c1')).toBeNull();expect(screen.queryByText('in c2')).toBeNull()
 expect(requests.slice(signedOut)).toEqual([])
 console.log('Verified: an earlier conversation link reached by Back after sign-out makes no request and renders no message.')
})
// The real App route with real history traversal: #private/<id> opens through App, moving between conversations
// keeps the PM page mounted, the worker viewer's #private-* key leaves it, and coming Back to a conversation link
// once the board session is gone asks the server nothing about it.
test('through App, conversation links traverse with Back/Forward and need a live session to show anything',async()=>{
 const requests:string[]=[];linkedInbox(requests);sessionStorage.setItem('board-token','human-test')
 history.replaceState(null,'','/#private/c1')
 render(<App/>);await screen.findByText('in c1')
 fireEvent.click(screen.getByRole('button',{name:/^Cal/}));await screen.findByText('in c2')
 history.back();await screen.findByText('in c1')
 history.forward();await screen.findByText('in c2')
 sessionStorage.clear()
 location.hash='#private-view-key'
 await waitFor(()=>expect(screen.queryByRole('heading',{name:/Private messages/})).toBeNull())
 const gone=requests.length
 history.back();await waitFor(()=>expect(location.hash).toBe('#private/c2'))
 await screen.findByLabelText(/Personal PM token/)
 expect(screen.queryByText('in c2')).toBeNull()
 expect(requests.slice(gone).filter(u=>u.includes('/pm/'))).toEqual([])
 console.log('Verified: App routes #private/<id>, Back/Forward move between conversations, #private-* is not taken, '
  +'and Back to a conversation without a board session renders the sign-in form and requests nothing.')
})
test('the private page answers to #private and #private/<id> only, never to the worker viewer keys',()=>{
 for(const hash of ['#private','#private/c1'])expect(isPrivateRoute(hash)).toBe(true)
 for(const hash of ['#private-view-key','#privately','#tasks','',' #private'])expect(isPrivateRoute(hash)).toBe(false)
 console.log('Verified: the route matches exactly its two shapes and leaves #private-* worker keys to the board.')
})

test('conversation drafts and uncertain send receipts survive recipient switches but end at sign-out',async()=>{
 const bodies:string[]=[]
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:false})
 if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'},{principal:'human:c',name:'Chris'}])
 if(url.endsWith('/conversations'))return json(['b','c'].map(id=>({id,peer:'human:'+id,creator:'human:a',accepted:true,blocked:false,muted:false,unread:0})))
 if(init?.method==='POST'){bodies.push(String(init.body));return json({title:'Uncertain delivery'},503)}
 return json({items:[],hasMore:false})
 }))
 render(<PrivateMessages initialToken="draft-test"/>)
 fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 fireEvent.change(await screen.findByLabelText('Private message'),{target:{value:'For Bea only'}})
 await waitFor(()=>expect((screen.getByRole('button',{name:'Send'}) as HTMLButtonElement).disabled).toBe(false))
 fireEvent.click(screen.getByRole('button',{name:'Send'}))
 await screen.findByRole('alert')
 fireEvent.click(screen.getByRole('button',{name:/^Chris/}))
 expect((screen.getByLabelText('Private message') as HTMLTextAreaElement).value).toBe('')
 fireEvent.change(screen.getByLabelText('Private message'),{target:{value:'For Chris only'}})
 fireEvent.click(screen.getByRole('button',{name:/^Bea/}))
 expect((screen.getByLabelText('Private message') as HTMLTextAreaElement).value).toBe('For Bea only')
 await waitFor(()=>expect((screen.getByRole('button',{name:'Send'}) as HTMLButtonElement).disabled).toBe(false))
 fireEvent.click(screen.getByRole('button',{name:'Send'}))
 await waitFor(()=>expect(bodies).toHaveLength(2))
 expect(bodies[1]).toBe(bodies[0])
 await waitFor(()=>expect((screen.getByRole('button',{name:/^Chris/}) as HTMLButtonElement).disabled).toBe(false))
 fireEvent.click(screen.getByRole('button',{name:/^Chris/}))
 expect((screen.getByLabelText('Private message') as HTMLTextAreaElement).value).toBe('For Chris only')
 fireEvent.click(screen.getByRole('button',{name:'Sign out of PM'}))
 expect(screen.queryByLabelText('Private message')).toBeNull()
 cleanup()
 render(<PrivateMessages initialToken="fresh-session"/>)
 fireEvent.click(await screen.findByRole('button',{name:/^Chris/}))
 expect((screen.getByLabelText('Private message') as HTMLTextAreaElement).value).toBe('')
 console.log('Verified: recipient switches preserve separate drafts and retry IDs; a new session receives no previous draft.')
})


test('leaving the private shell preserves conversation drafts until discard is accepted',async()=>{
 const requests:string[]=[];linkedInbox(requests);sessionStorage.setItem('board-token','human-test')
 history.replaceState(null,'','/#private/c1')
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(false)
 render(<App/>);await screen.findByText('in c1')
 fireEvent.change(screen.getByLabelText('Private message'),{target:{value:'Unfinished private reply'}})
 location.hash='#tasks'
 await waitFor(()=>expect(confirm).toHaveBeenCalled())
 expect(location.hash).toBe('#private/c1')
 expect((screen.getByLabelText('Private message') as HTMLTextAreaElement).value).toBe('Unfinished private reply')
 confirm.mockReturnValue(true)
 location.hash='#tasks'
 await waitFor(()=>expect(screen.queryByRole('heading',{name:'Private messages'})).toBeNull())
 confirm.mockRestore()
 console.log('Verified: leaving PM cannot silently erase its conversation draft; accepted discard leaves the private shell without sending it.')
})


test('private report reasons and selected evidence survive recipient switches without crossing conversations',async()=>{
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:false})
 if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'},{principal:'human:c',name:'Chris'}])
 if(url.endsWith('/conversations'))return json(['b','c'].map(id=>({id,peer:'human:'+id,creator:'human:a',accepted:true,blocked:false,muted:false,unread:0})))
 return json({items:[{id:7,sender:'human:b',body:'Report evidence',createdAt:'2026-12-05T00:00:00Z'}],hasMore:false})
 }))
 render(<PrivateMessages initialToken="report-test"/>)
 fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 await screen.findByText('Report evidence')
 fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'Bea report reason'}})
 fireEvent.click(screen.getByLabelText('Attach message 7 to the report'))
 fireEvent.click(screen.getByRole('button',{name:/^Chris/}))
 expect(screen.queryByLabelText('Reason, shared with administrators')).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'Chris report reason'}})
 fireEvent.click(screen.getByRole('button',{name:/^Bea/}))
 expect((await screen.findByLabelText('Reason, shared with administrators') as HTMLTextAreaElement).value).toBe('Bea report reason')
 expect((await screen.findByLabelText('Attach message 7 to the report') as HTMLInputElement).checked).toBe(true)
 fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
 fireEvent.click(screen.getByRole('button',{name:/^Chris/}))
 expect((await screen.findByLabelText('Reason, shared with administrators') as HTMLTextAreaElement).value).toBe('Chris report reason')
 console.log('Verified: report reasons and evidence remain scoped to their conversation; cancelling one preserves the other.')
})


test('a report acknowledgement preserves edits made while its original reason was sending',async()=>{
 let finish!:(response:Response)=>void
 const sent:string[]=[]
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:false})
 if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'}])
 if(url.endsWith('/conversations'))return json([{id:'b',peer:'human:b',creator:'human:a',accepted:true,blocked:false,muted:false,unread:0}])
 if(url.endsWith('/report')){sent.push(String(init?.body));return new Promise<Response>(resolve=>{finish=resolve})}
 return json({items:[],hasMore:false})
 }))
 render(<PrivateMessages initialToken="report-test"/>)
 fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'Original reason'}})
 fireEvent.click(screen.getByRole('button',{name:'Send report'}))
 await waitFor(()=>expect(sent).toHaveLength(1))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'New detail after send'}})
 await act(async()=>finish(json({id:1},201)))
 expect((screen.getByLabelText('Reason, shared with administrators') as HTMLTextAreaElement).value).toBe('New detail after send')
 expect(JSON.parse(sent[0]).reason).toBe('Original reason')
 console.log('Verified: acknowledgement clears only the submitted report version; later edits remain available.')
})


test('named-admin view changes retain inbox drafts and administration drafts independently',async()=>{
 const dirty=vi.fn()
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:true})
 if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'}])
 if(url.endsWith('/conversations'))return json([{id:'b',peer:'human:b',creator:'human:a',accepted:true,blocked:false,muted:false,unread:0}])
 if(url.includes('/admin/'))return json([])
 return json({items:[],hasMore:false})
 }))
 render(<PrivateMessages initialToken="admin-draft-test" onDirty={dirty}/>)
 fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 fireEvent.change(screen.getByLabelText('Private message'),{target:{value:'Personal draft'}})
 fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'Report draft'}})
 fireEvent.click(screen.getByRole('button',{name:'Administration'}))
 await screen.findByRole('heading',{name:'PM access'})
 expect(screen.queryByRole('textbox',{name:'Private message'})).toBeNull()
 expect(dirty).toHaveBeenLastCalledWith(true)
 fireEvent.change(screen.getByRole('textbox',{name:'Name'}),{target:{value:'Credential name draft'}})
 fireEvent.click(screen.getByRole('button',{name:'My inbox'}))
 expect((await screen.findByRole('textbox',{name:'Private message'}) as HTMLTextAreaElement).value).toBe('Personal draft')
 expect((screen.getByRole('textbox',{name:'Reason, shared with administrators'}) as HTMLTextAreaElement).value).toBe('Report draft')
 fireEvent.change(screen.getByRole('textbox',{name:'Private message'}),{target:{value:''}})
 fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
 expect(dirty).toHaveBeenLastCalledWith(true)
 fireEvent.click(screen.getByRole('button',{name:'Administration'}))
 expect((screen.getByRole('textbox',{name:'Name'}) as HTMLInputElement).value).toBe('Credential name draft')
 fireEvent.click(screen.getByRole('button',{name:'Sign out of PM'}))
 expect(screen.queryByRole('textbox',{name:'Name',hidden:true})).toBeNull()
 expect(screen.queryByLabelText('Private message')).toBeNull()
 console.log('Verified: named-admin tabs preserve independent drafts, hidden drafts guard exit, and sign-out removes both views.')
})


test.each([true,false])('a pending report settles in its retained inbox while administration is visible (success=%s)',async success=>{
 let finish!:(response:Response)=>void
 const sent:string[]=[]
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:true})
 if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'}])
 if(url.endsWith('/conversations'))return json([{id:'b',peer:'human:b',creator:'human:a',accepted:true,blocked:false,muted:false,unread:0}])
 if(url.includes('/admin/'))return json([])
 if(url.endsWith('/report')){sent.push(String(init?.body));return new Promise<Response>(resolve=>{finish=resolve})}
 return json({items:[{id:7,sender:'human:b',body:'Evidence for pending report',createdAt:'2026-12-05T00:00:00Z'}],hasMore:false})
 }))
 render(<PrivateMessages initialToken="admin-report-test"/>)
 fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 await screen.findByText('Evidence for pending report')
 fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'Pending report'}})
 fireEvent.click(screen.getByLabelText('Attach message 7 to the report'))
 fireEvent.click(screen.getByRole('button',{name:'Send report'}))
 await waitFor(()=>expect(sent).toHaveLength(1))
 fireEvent.click(screen.getByRole('button',{name:'Administration'}))
 await screen.findByRole('heading',{name:'PM access'})
 await act(async()=>finish(success?json({id:1},201):json({title:'Synthetic report refusal'},409)))
 fireEvent.click(screen.getByRole('button',{name:'My inbox'}))
 if(success)expect(screen.queryByLabelText('Reason, shared with administrators')).toBeNull()
 else{
 expect((screen.getByLabelText('Reason, shared with administrators') as HTMLTextAreaElement).value).toBe('Pending report')
 expect((screen.getByLabelText('Attach message 7 to the report') as HTMLInputElement).checked).toBe(true)
 expect(screen.getByRole('alert').textContent).toContain('Synthetic report refusal')
 }
 expect(JSON.parse(sent[0])).toEqual({reason:'Pending report',messageIds:[7]})
 expect(sent).toHaveLength(1)
 console.log('Verified: hidden inbox consumes its pending report result exactly once, clearing acknowledged submission and retaining rejected reason/evidence.')
})


test.each(['message','report','credential'])('sign-out prevents follow-up private reads after a pending %s operation',async operation=>{
 let finish!:(response:Response)=>void
 const requests:{url:string;method:string}[]=[]
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
 requests.push({url,method:init?.method??'GET'})
 if(init?.method==='POST')return new Promise<Response>(resolve=>{finish=resolve})
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:true})
 if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'}])
 if(url.endsWith('/conversations'))return json([{id:'b',peer:'human:b',creator:'human:a',accepted:true,blocked:false,muted:false,unread:0}])
 if(url.includes('/admin/'))return json([])
 return json({items:[],hasMore:false})
 }))
 render(<PrivateMessages initialToken="pending-signout-test"/>)
 await screen.findByRole('button',{name:'My inbox'})
 if(operation==='credential'){
 fireEvent.click(screen.getByRole('button',{name:'Administration'}))
 fireEvent.change(await screen.findByRole('textbox',{name:'Name'}),{target:{value:'Synthetic name'}})
 fireEvent.click(screen.getByRole('button',{name:'Create human credential'}))
 }else{
 fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 if(operation==='report'){
 fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'Synthetic reason'}})
 fireEvent.click(screen.getByRole('button',{name:'Send report'}))
 }else{
 fireEvent.change(await screen.findByLabelText('Private message'),{target:{value:'Synthetic message'}})
 await waitFor(()=>expect((screen.getByRole('button',{name:'Send'}) as HTMLButtonElement).disabled).toBe(false))
 fireEvent.click(screen.getByRole('button',{name:'Send'}))
 }
 }
 await waitFor(()=>expect(requests.filter(r=>r.method==='POST')).toHaveLength(1))
 fireEvent.click(screen.getByRole('button',{name:'Sign out of PM'}))
 await screen.findByLabelText(/Personal PM token/)
 const signedOut=requests.length
 await act(async()=>finish(json({id:1,token:'synthetic-noncredential'},201)))
 expect(requests.slice(signedOut)).toEqual([])
 expect(screen.queryByLabelText('Private message')).toBeNull()
 expect(screen.queryByLabelText('One-time credential')).toBeNull()
 console.log('Verified: sign-out clears the private view and an already-dispatched write triggers no subsequent private reads or displayed result.')
})


test.each(['message','report','credential'])('acknowledged %s remains saved when refresh fails and recovery never repeats the write',async operation=>{
 let written=false,recover=false,writes=0
 vi.stubGlobal('fetch',vi.fn(async(url:string,init?:RequestInit)=>{
 if(init?.method==='POST'){written=true;writes++;return json({id:1,token:'synthetic-noncredential'},201)}
 if(written&&!recover)return json({title:'Synthetic refresh failure'},503)
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:true})
 if(url.endsWith('/people'))return json([{principal:'human:b',name:'Bea'}])
 if(url.endsWith('/conversations'))return json([{id:'b',peer:'human:b',creator:'human:a',accepted:true,blocked:false,muted:false,unread:0}])
 if(url.includes('/admin/'))return json([])
 return json({items:[],hasMore:false})
 }))
 render(<PrivateMessages initialToken="ack-read-test"/>)
 await screen.findByRole('button',{name:'My inbox'})
 if(operation==='credential'){
 fireEvent.click(screen.getByRole('button',{name:'Administration'}))
 fireEvent.change(await screen.findByRole('textbox',{name:'Name'}),{target:{value:'Synthetic name'}})
 fireEvent.click(screen.getByRole('button',{name:'Create human credential'}))
 }else{
 fireEvent.click(await screen.findByRole('button',{name:/^Bea/}))
 if(operation==='report'){
 fireEvent.click(screen.getByRole('button',{name:'Report'}))
 fireEvent.change(screen.getByLabelText('Reason, shared with administrators'),{target:{value:'Synthetic reason'}})
 fireEvent.click(screen.getByRole('button',{name:'Send report'}))
 }else{
 fireEvent.change(await screen.findByLabelText('Private message'),{target:{value:'Synthetic message'}})
 await waitFor(()=>expect((screen.getByRole('button',{name:'Send'}) as HTMLButtonElement).disabled).toBe(false))
 fireEvent.click(screen.getByRole('button',{name:'Send'}))
 }
 }
 const alert=await screen.findByRole('alert')
 expect(alert.textContent).toContain('Change saved, but refresh failed.')
 const retry=screen.getByRole('button',{name:'Retry refresh'})
 fireEvent.click(retry)
 await screen.findByText(/Synthetic refresh failure/)
 expect(writes).toBe(1)
 recover=true
 fireEvent.click(screen.getByRole('button',{name:'Retry refresh'}))
 await waitFor(()=>expect(screen.queryByRole('alert')).toBeNull())
 expect(screen.getByRole('status').textContent).toBe('Change saved.')
 expect(writes).toBe(1)
 if(operation==='credential')expect((screen.getByLabelText('One-time credential') as HTMLInputElement).value).toBe('synthetic-noncredential')
 console.log('Verified: acknowledged '+operation+' stays saved through failed refresh; explicit recovery reads only and preserves its receipt.')
})


test('inbox recovery never probes a conversation absent from the participant listing',async()=>{
 let fail=true
 const paths:string[]=[]
 history.replaceState(null,'','/#private/unknown')
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
 paths.push(url)
 if(url.endsWith('/me'))return json({principal:'human:a',isAdmin:false})
 if(url.endsWith('/conversations')&&fail)return json({title:'Directory unavailable'},503)
 return json([])
 }))
 render(<PrivateMessages initialToken="recovery-participant-test"/>)
 await screen.findByRole('alert');fail=false
 fireEvent.click(screen.getByRole('button',{name:'Retry refresh'}))
 await screen.findByRole('heading',{name:'Conversation not available'})
 expect(paths.some(path=>path.includes('/conversations/unknown'))).toBe(false)
 console.log('Verified: failed inbox recovery reads the directory without probing an unlisted private conversation.')
})
