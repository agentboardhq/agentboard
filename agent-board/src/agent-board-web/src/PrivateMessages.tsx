import {useDraftReport} from './useDraftReport'
import { ArrowLeft, LockKeyhole } from 'lucide-react'
import { ThemePicker } from './Theme'
import {useEffect,useMemo,useRef,useState} from 'react'
import {createApi,newId} from './api'
import type {Api} from './api'
import './PrivateMessages.css'
import {conversationFromHash,hashForConversation} from './privateRoute'
type Identity={principal:string|null;isAdmin:boolean}
type Conversation={id:string;peer:string;creator:string;accepted:boolean;blocked:boolean;muted:boolean;unread:number}
type Message={id:number;sender:string;body:string;createdAt:string}
type Person={principal:string;name:string}
/** What a reporter chose to show an administrator (#530): copied when the report was filed, served until it expires. */
type Evidence={message_id:number;sender:string;body:string;sent_at:string}
type Report={id:string;reason:string;reporter:string;evidence?:Evidence[];evidence_expires_at?:string|null}
/** Human or agent, read from the principal itself: the server writes the kind into it, so this needs no lookup and
 *  stays true for a peer who has since left the people list -- the one case a display name cannot cover. */
const kindOf=(p:string)=>p.startsWith('agent:')?'Agent':p.startsWith('human:')?'Human':'Unknown'
/** Where a conversation stands, from the reader's side. "Pending" alone did not say whose move it was, which is the
 *  only thing a reader of a pending invitation needs to know. */
function standing(c:Conversation,me:string){const s:string[]=[]
 if(!c.accepted)s.push(c.creator===me?'waiting for them to accept':'invited you, accept to reply')
 if(c.blocked)s.push('blocked');if(c.muted)s.push('muted');else if(c.unread>0)s.push(c.unread+' unread')
 return s}
export function PrivateMessages({initialToken='',returnHref='#',onDirty}:{initialToken?:string;returnHref?:string;onDirty?:(dirty:boolean)=>void}) {
 const [token,setToken]=useState(initialToken),[entry,setEntry]=useState(''),[error,setError]=useState('')
 const [identity,setIdentity]=useState<Identity|null>(null),[busy,setBusy]=useState(false)
 const [adminView,setAdminView]=useState(false),[adminOpened,setAdminOpened]=useState(false),[checking,setChecking]=useState(!!initialToken)
 const [inboxDirty,setInboxDirty]=useState(false),[adminDirty,setAdminDirty]=useState(false)
 useDraftReport(inboxDirty||adminDirty||!!entry||busy,onDirty)
 const api=useMemo(()=>createApi(token),[token])
 useEffect(()=>{let live=true;setIdentity(null);setChecking(!!token);setError('');if(token)api<Identity>('/pm/me').then(x=>{if(live)setIdentity(x)}).catch(e=>{if(live)setError(e.message)}).finally(()=>{if(live)setChecking(false)});return()=>{live=false}},[api,token])
 return <main className="pm-shell"><header className="pm-header"><div><a className="pm-back" href={returnHref}><ArrowLeft size={16}/>Back to board</a><h1><LockKeyhole size={25}/>Private messages</h1></div><ThemePicker/></header>
 <p className="pm-intro">One-to-one human conversations and human-approved agent replies. Private messages are separate from public board routing.</p>
 {checking?<p className="pm-empty" role="status">Checking your private-message access…</p>:!identity?<form className="pm-signin" onSubmit={async e=>{e.preventDefault();setBusy(true);setError('');try{const x=await createApi(entry.trim())<Identity>('/pm/me');setToken(entry.trim());setIdentity(x);setEntry('')}catch(e){setError((e as Error).message)}finally{setBusy(false)}}}>
 <h2>Open your private inbox</h2><p>Have an email and password account? <a href="#">Sign in to the board</a>, then open Private messages. Use this form if you were given a separate personal PM token.</p><label>Personal PM token (or operator token for administration)<input type="password" autoComplete="off" required value={entry} onChange={e=>setEntry(e.target.value)}/></label><button disabled={busy}>Sign in</button></form>:
 <><div className="pm-identity"><p>Signed in as {identity.principal??'operator (administration only)'} <button onClick={()=>{setToken('');setIdentity(null);setAdminView(false);setAdminOpened(false);setError('')
  // Tidies the CURRENT address only. Conversations opened earlier are still in this tab's history, and nothing
  // here can or should erase browser history. What keeps their content back is authorization: a signed-out page
  // mounts no inbox and fetches nothing, whatever conversation id the address holds. This ends the PM session of
  // this page, not the board sign-in, which a page opened later in this browser picks up again.
  if(conversationFromHash(location.hash))history.replaceState(null,'',location.pathname+location.search+hashForConversation(''))}}>Sign out of PM</button></p></div>
 {identity.isAdmin&&identity.principal&&<nav aria-label="Private messaging view"><button aria-pressed={!adminView} onClick={()=>setAdminView(false)}>My inbox</button><button aria-pressed={adminView} onClick={()=>{setAdminOpened(true);setAdminView(true)}}>Administration</button></nav>}
 {/* Keep visited views mounted so switching tabs cannot discard drafts or detach an in-flight acknowledgement.
     Separate dirty reports prevent a clean visible view from masking work retained in the other one. */}
 {identity.principal&&<div hidden={adminView}><Inbox key={identity.principal} api={api} principal={identity.principal} onDirty={setInboxDirty}/></div>}
 {identity.isAdmin&&(!identity.principal||adminOpened)&&<div hidden={!!identity.principal&&!adminView}><PrivateAdmin key={identity.principal??'operator'} api={api} onDirty={setAdminDirty}/></div>}</>}
 {error&&<p className="pm-feedback" role="alert">{error}</p>}
 <footer>No end-to-end encryption. Server/database operators can access stored data. A separate PM token is kept only in this view’s memory. Board sign-in follows your browser sign-in preference. No attachments, forwarding, public previews or automatic worker dispatch.</footer></main>
}
function PrivateAdmin({api,onDirty}:{api:Api;onDirty?:(dirty:boolean)=>void}) {
 const live=useRef(true)
 // A dispatched write may still finish after sign-out; it must not start a fresh private read from the removed view.
 useEffect(()=>{live.current=true;return()=>{live.current=false}},[])
 const [humans,setHumans]=useState<{id:string;name:string;enabled:boolean}[]>([]),[agents,setAgents]=useState<{id:string;enabled:boolean}[]>([])
 const [reports,setReports]=useState<Report[]>([]),[name,setName]=useState(''),[secret,setSecret]=useState(''),[error,setError]=useState('')
 useDraftReport(!!name||!!secret,onDirty)
 async function refresh(){const [h,a,r]=await Promise.all([api<typeof humans>('/pm/admin/humans'),api<typeof agents>('/pm/admin/agents'),api<typeof reports>('/pm/admin/reports')]);setHumans(h);setAgents(a);setReports(r)}
 const [notice,setNotice]=useState('')
 async function act(fn:(save:Api)=>Promise<void>){
  setError('');let confirmed=false
  const save:Api=async<T,>(path:string,init?:RequestInit)=>{setNotice('');const result=await api<T>(path,init);confirmed=true;if(live.current)setNotice('Change saved.');return result}
  try{await fn(save);if(live.current)await refresh()}catch(e){if(live.current)setError((confirmed?'Change saved, but refresh failed. ':'')+(e as Error).message)}
 }
 useEffect(()=>{void act(async()=>{})},[api])
 return <section><h2>PM access</h2><p>Issue each human a separate credential and transfer it privately. This is a distinct PM identity; the shared operator credential cannot read inboxes.</p>
 <form onSubmit={e=>{e.preventDefault();void act(async(save)=>{const x=await save<{token:string}>('/pm/admin/humans',{method:'POST',body:JSON.stringify({name})});setSecret(x.token);setName('')})}}><label>Name<input required maxLength={120} value={name} onChange={e=>setName(e.target.value)}/></label><button>Create human credential</button></form>
 {secret&&<div><label>One-time credential<input readOnly type="password" value={secret}/></label><button onClick={()=>navigator.clipboard.writeText(secret).catch(()=>setError('Clipboard unavailable; select and copy the credential manually.'))}>Copy credential</button><button onClick={()=>setSecret('')}>Dismiss credential</button></div>}
 <ul>{humans.map(h=><li key={h.id}>{h.name} — {h.enabled?'enabled':'revoked'} <button onClick={()=>void act(async(save)=>{await save('/pm/admin/humans/'+h.id,{method:'DELETE'})})}>Revoke</button> <button onClick={()=>{if(confirm('Replace this personal credential? The old credential will stop working.'))void act(async(save)=>{const x=await save<{token:string}>('/pm/admin/humans/'+h.id+'/rotate',{method:'POST'});setSecret(x.token)})}}>Rotate</button></li>)}</ul>
 <h3>Agents allowed to receive PM invitations and reply</h3><ul>{agents.map(a=><li key={a.id}><label><input type="checkbox" checked={a.enabled} onChange={()=>void act(async(save)=>{await save('/pm/admin/agents/'+encodeURIComponent(a.id),{method:'PUT',body:JSON.stringify({enabled:!a.enabled})})})}/>{a.id}</label></li>)}</ul>
 <h3>Reports shared explicitly with the operator</h3>{reports.map(r=><div key={r.id} className="pm-report"><p>{r.reporter}: {r.reason}</p>
 {/* Shown as plain text, as in the inbox: evidence is the reported party's own words and is exactly as untrusted. */}
 {!!r.evidence?.length&&<><p className="pm-help">Messages the reporter chose to attach{r.evidence_expires_at?<>, kept until {new Date(r.evidence_expires_at).toLocaleDateString()}</>:null}:</p>
 <ul aria-label={'Evidence for report '+r.id}>{r.evidence.map(e=><li key={e.message_id}><strong>{e.sender}</strong> <time>{new Date(e.sent_at).toLocaleString()}</time><p className="pm-body">{e.body}</p></li>)}</ul></>}</div>)}{notice&&<p className="pm-feedback" role="status">{notice}</p>}{error&&<><p className="pm-feedback" role="alert">{error}</p><button onClick={()=>void act(async()=>{})}>Retry refresh</button></>}</section>
}
function Inbox({api,principal,onDirty}:{api:Api;principal:string;onDirty?:(dirty:boolean)=>void}) {
 const live=useRef(true)
 // Retained tabs remain live, but sign-out must end follow-up reads even when an earlier write finishes later.
 useEffect(()=>{live.current=true;return()=>{live.current=false}},[])
 const [conversations,setConversations]=useState<Conversation[]>([]),[people,setPeople]=useState<Person[]>([]),[recipient,setRecipient]=useState('')
 // The open conversation lives in the address bar (#657), so a reload, Back/Forward and a copied link all land on it.
 // Assigning location.hash pushes a history entry and fires hashchange, which is what keeps this state in step.
 const [selected,setSelectedState]=useState(()=>conversationFromHash(location.hash))
 useEffect(()=>{const follow=()=>setSelectedState(conversationFromHash(location.hash));window.addEventListener('hashchange',follow);return()=>window.removeEventListener('hashchange',follow)},[])
 function setSelected(id:string){const target=hashForConversation(id);if(location.hash!==target)location.hash=target;setSelectedState(id)}
 const [messages,setMessages]=useState<Message[]>([]),[more,setMore]=useState(false),[error,setError]=useState(''),[busy,setBusy]=useState(false)
 // Keep drafts and retry receipts together per conversation; switching recipients must not discard either.
 const [drafts,setDrafts]=useState<Record<string,string>>({})
 const draft=drafts[selected]??''
 function setDraft(value:string){setDrafts(old=>({...old,[selected]:value}))}
 const [loading,setLoading]=useState(true),[messageLoading,setMessageLoading]=useState(false)
 /** A report being written: its reason and the messages the reporter has ticked to attach. Nothing is attached
  *  unless it is ticked here -- the server copies exactly these ids and no others. */
 type ReportDraft={reason:string;chosen:number[]}
 const [reports,setReports]=useState<Record<string,ReportDraft>>({})
 const reporting=reports[selected]??null
 // A recipient change must not discard evidence selection or send a reason to a different conversation.
 function setReporting(value:ReportDraft|null){setReports(old=>{const next={...old};if(value)next[selected]=value;else delete next[selected];return next})}
 const generation=useRef(0), pending=useRef<Record<string,{body:string;requestId:string;conversation:string}>>({})
 useDraftReport(Object.values(drafts).some(Boolean)||busy||Object.keys(reports).length>0||!!recipient,onDirty)
 const current=conversations.find(c=>c.id===selected)
 // You are never in your own people list, so without the first case your own messages carried your raw principal.
 const label=(p:string)=>p===principal?'You':people.find(x=>x.principal===p)?.name??p
 async function refresh(){const [c,p]=await Promise.all([api<Conversation[]>('/pm/conversations'),api<Person[]>('/pm/people')]);setConversations(c);setPeople(p)}
 useEffect(()=>{let live=true;setLoading(true);const poll=()=>Promise.all([api<Conversation[]>('/pm/conversations'),api<Person[]>('/pm/people')]).then(([c,p])=>{if(live){setConversations(c);setPeople(p)}}).catch(e=>{if(live){setError(e.message);setMessages([])}}).finally(()=>{if(live)setLoading(false)});void poll();const timer=setInterval(poll,10000);return()=>{live=false;clearInterval(timer)}},[api])
 // ONLY a conversation the server listed for this reader is ever asked about. A link can name any id at all, and
 // fetching it would turn the client into a probe: a 403 against a 404 says whether someone else's conversation
 // exists. Not asking is what keeps every unavailable id -- missing, someone else's, malformed, older than the
 // newest 200 -- indistinguishable. The server's own participant check is unchanged and still applies.
 const listed=conversations.some(c=>c.id===selected)
 useEffect(()=>{const n=++generation.current;setMessages([]);setMore(false);setMessageLoading(listed);if(!listed)return;api<{items:Message[];hasMore:boolean}>('/pm/conversations/'+selected+'/messages').then(x=>{if(n===generation.current){setMessages(x.items);setMore(x.hasMore)}}).catch(e=>{if(n===generation.current)setError(e.message)}).finally(()=>{if(n===generation.current)setMessageLoading(false)});return()=>{generation.current++}},[api,selected,listed])
 const [notices,setNotices]=useState<Record<string,string>>({})
 // Keep acknowledgement separate from refresh: a failed read must never invite replay of a confirmed send.
 async function act(fn:(save:Api)=>Promise<void>){
  setBusy(true);setError('');let confirmed=false
  const save:Api=async<T,>(path:string,init?:RequestInit)=>{setNotices(old=>({...old,[selected]:''}));const result=await api<T>(path,init);confirmed=true;if(live.current)setNotices(old=>({...old,[selected]:'Change saved.'}));return result}
  try{await fn(save);if(live.current)await refresh()}catch(e){if(live.current)setError((confirmed?'Change saved, but refresh failed. ':'')+(e as Error).message)}finally{if(live.current)setBusy(false)}
 }
 async function loadNext(n=generation.current){if(n!==generation.current)return;const x=await api<{items:Message[];hasMore:boolean}>('/pm/conversations/'+selected+'/messages?after='+(messages.at(-1)?.id??0));if(n===generation.current){setMessages(old=>[...old,...x.items.filter(m=>!old.some(o=>o.id===m.id))]);setMore(x.hasMore)}}
 async function preference(save:Api,change:Partial<Conversation>,readThrough=0){if(!current)return;await save('/pm/conversations/'+selected+'/preferences',{method:'PUT',body:JSON.stringify({blocked:current.blocked,muted:current.muted,readThrough,...change})})}
 return <section className="pm-inbox"><p className="pm-help">Inbox shows the newest 200 conversations. Notifications are in-app counts only; muted conversations have no unread badge.</p>
 {principal.startsWith('human:')&&<form className="pm-invite" onSubmit={e=>{e.preventDefault();void act(async(save)=>{const x=await save<{id:string}>('/pm/conversations',{method:'POST',body:JSON.stringify({recipient})});setSelected(x.id)})}}><label>Start a conversation<select required value={recipient} onChange={e=>setRecipient(e.target.value)}><option value="">Choose a person or enabled agent</option>{people.map(p=><option key={p.principal} value={p.principal}>{p.name} ({p.principal.startsWith('human:')?'human':'agent'})</option>)}</select></label><button className="primary" disabled={busy||loading||!recipient}>Invite</button></form>}
 <div className="pm-columns"><nav aria-label="Private inbox"><h2>Conversations</h2>{loading?<p role="status">Loading conversations…</p>:conversations.length===0&&!error&&<p className="pm-empty">No conversations yet. {principal.startsWith('human:')?'Choose a person or enabled agent above to send an invitation.':'A human can invite you to a private conversation.'}</p>}{conversations.map(c=>{const state=standing(c,principal);return <button key={c.id} className="pm-thread" title={c.peer} disabled={busy} aria-pressed={selected===c.id} onClick={()=>setSelected(c.id)}>
 <span className="pm-thread-name">{label(c.peer)}</span> <span className="pm-kind">{kindOf(c.peer)}</span>{state.length>0&&<span className="pm-thread-state">{state.join(' · ')}</span>}</button>})}</nav>
 <section className="pm-conversation" aria-label="Conversation">{!current&&!selected&&<div className="pm-empty"><LockKeyhole size={28}/><h2>Select a conversation</h2><p>Open an inbox item to read or reply. An invitation must be accepted before messages can be sent.</p></div>}
 {!current&&selected&&loading&&<p className="pm-empty" role="status">Opening conversation…</p>}
 {/* One answer for every unavailable id, worded so it cannot confirm which reason applies. */}
 {/* Not while the inbox itself failed to load: then nothing is known, and the alert below says so. */}
 {!current&&selected&&!loading&&!error&&<div className="pm-empty pm-unavailable"><LockKeyhole size={28}/><h2>Conversation not available</h2><p>This link does not open one of your conversations. It may not exist, you may not be a participant, or it may be older than your 200 most recent conversations.</p><button onClick={()=>setSelected('')}>Back to inbox</button></div>}{current&&<><header className="pm-peer"><h2>{label(current.peer)} <span className="pm-kind">{kindOf(current.peer)}</span></h2>
 {/* The exact principal, because two people can share a display name and a peer who left the people list has none. */}
 <p className="pm-help"><code>{current.peer}</code> · {current.creator===principal?'You started this conversation':label(current.peer)+' started this conversation'}{standing(current,principal).length>0&&' · '+standing(current,principal).join(' · ')}</p></header>{!current.accepted&&(current.creator!==principal?<button disabled={busy} onClick={()=>void act(async(save)=>{await save('/pm/conversations/'+selected+'/accept',{method:'POST'})})}>Accept invitation</button>:<p>Waiting for recipient consent. No message content can be sent yet.</p>)}
 <div className="pm-actions"><button disabled={busy} onClick={()=>void act(save=>preference(save,{blocked:!current.blocked}))}>{current.blocked?'Unblock':'Block'}</button><button disabled={busy} onClick={()=>void act(save=>preference(save,{muted:!current.muted}))}>{current.muted?'Unmute':'Mute'}</button><button disabled={busy} onClick={()=>void act(save=>preference(save,{},messages.at(-1)?.id??0))}>Mark displayed messages read</button>
 <button disabled={busy} aria-pressed={!!reporting} onClick={()=>setReporting(reporting?null:{reason:'',chosen:[]})}>Report</button>
 {/* The confirmation says whose copy goes (#530): between humans only the deleter's, so the other person keeps
     what they hold -- including what they may have reported; with an agent, both, since the agent cannot delete. */}
 {principal.startsWith('human:')&&<button disabled={busy} onClick={()=>{if(confirm(current.peer.startsWith('agent:')
   ?'Permanently delete this conversation’s messages for you and the agent, and block new messages? Backups/previously delivered copies cannot be recalled.'
   :'Delete this conversation’s history for you and block new messages? The other person keeps their copy until they delete it too. Backups/previously delivered copies cannot be recalled.'))void act(async(save)=>{await save('/pm/conversations/'+selected,{method:'DELETE'});setMessages([])})}}>{current.peer.startsWith('agent:')?'Delete history for both and block':'Delete my history and block'}</button>}</div>
 {reporting&&<form className="pm-report-form" aria-label="Report this conversation" onSubmit={e=>{e.preventDefault();const report=reporting;void act(async(save)=>{await save('/pm/conversations/'+selected+'/report',{method:'POST',body:JSON.stringify({reason:report.reason,messageIds:report.chosen})});setReports(old=>{if(old[selected]!==report)return old;const next={...old};delete next[selected];return next})})}}>
 <label>Reason, shared with administrators<textarea required maxLength={2000} value={reporting.reason} onChange={e=>setReporting({...reporting,reason:e.target.value})}/></label>
 <p className="pm-help">Only this reason and the messages you tick below are shared, and only administrators can read them. Ticked messages are copied into the report, so deleting the conversation does not remove them; the copies are deleted after 90 days. {reporting.chosen.length} message{reporting.chosen.length===1?'':'s'} attached.</p>
 <button className="primary" disabled={busy||!reporting.reason.trim()}>Send report</button> <button type="button" onClick={()=>setReporting(null)}>Cancel</button></form>}
 {messageLoading?<p role="status">Loading messages…</p>:messages.length===0&&!error&&<p className="pm-empty">{current.accepted?'No messages yet. Write the first message below.':'Messages will appear here after the invitation is accepted.'}</p>}
 {messages.map(m=><article key={m.id}>{reporting&&<label className="pm-attach"><input type="checkbox" aria-label={'Attach message '+m.id+' to the report'} checked={reporting.chosen.includes(m.id)} disabled={!reporting.chosen.includes(m.id)&&reporting.chosen.length>=50} onChange={e=>setReporting({...reporting,chosen:e.target.checked?[...reporting.chosen,m.id]:reporting.chosen.filter(id=>id!==m.id)})}/>Attach</label>}<strong>{label(m.sender)}</strong> <time>{new Date(m.createdAt).toLocaleString()}</time><p className="pm-body">{m.body}</p></article>)}<button disabled={busy} onClick={()=>void act(()=>loadNext())}>{more?'Load next page':'Refresh messages'}</button>
 <form onSubmit={e=>{e.preventDefault();void act(async(save)=>{const n=generation.current;if(!pending.current[selected]||pending.current[selected].body!==draft)pending.current[selected]={body:draft,requestId:newId(),conversation:selected};const x=pending.current[selected];await save('/pm/conversations/'+selected+'/messages',{method:'POST',body:JSON.stringify({body:x.body,requestId:x.requestId})});delete pending.current[selected];setDraft('');await loadNext(n)})}}><label>Private message<textarea aria-label="Private message" disabled={busy} required maxLength={12000} value={draft} onChange={e=>setDraft(e.target.value)}/></label><button className="primary" disabled={busy||messageLoading||!current.accepted||current.blocked}>Send</button></form></>}</section></div>{notices[selected]&&<p className="pm-feedback" role="status">{notices[selected]}</p>}{error&&<><p className="pm-feedback" role="alert">{error}</p><button disabled={busy} onClick={()=>void act(async()=>{if(listed)await loadNext()})}>Retry refresh</button></>}</section>
}
