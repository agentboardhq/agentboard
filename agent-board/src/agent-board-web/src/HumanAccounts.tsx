import { HumanIdentityLinks } from './HumanIdentityLinks'
import { UploadPermission } from './UploadPermission'
import { useEffect, useRef, useState } from 'react'
import type { Api, WhoAmI } from './api'
import './HumanAccounts.css'
type Account = { id:string; name:string; email:string|null; isAdmin:boolean; enabled:boolean; isLocal:boolean }
export function HumanAccounts({api,caller,onClose,onLogout}:{api:Api;caller:WhoAmI;onClose:()=>void;onLogout:()=>void}) {
  const [accounts,setAccounts]=useState<Account[]>([]),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false)
  const [name,setName]=useState(''),[email,setEmail]=useState(''),[password,setPassword]=useState(''),[admin,setAdmin]=useState(false)
  const [current,setCurrent]=useState(''),[next,setNext]=useState(''),[resetId,setResetId]=useState(''),[resetPassword,setResetPassword]=useState('')
  const panel=useRef<HTMLElement>(null)
  useEffect(()=>{const previous=document.activeElement as HTMLElement|null;panel.current?.focus();return()=>previous?.focus()},[])
  const refresh=()=>api<Account[]>('/auth/accounts').then(setAccounts)
  useEffect(()=>{if(caller.isAdmin) void refresh().catch(e=>setError(e.message))},[api,caller.isAdmin])
  useEffect(()=>{const close=(e:KeyboardEvent)=>{if(e.key==='Escape')onClose()};window.addEventListener('keydown',close);return()=>window.removeEventListener('keydown',close)},[onClose])
  async function run(action:()=>Promise<void>) {setBusy(true);setError('');setNotice('');try {await action()} catch(e){setError((e as Error).message)} finally{setBusy(false)}}
  return <div className="human-account-backdrop" onClick={e=>{if(e.target===e.currentTarget)onClose()}}><section ref={panel} tabIndex={-1} onKeyDown={e=>{
      if(e.key!=='Tab')return
      const nodes=Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [href]')??[])
      const first=nodes[0],last=nodes[nodes.length-1]
      if(e.shiftKey&&(document.activeElement===first||document.activeElement===panel.current)){e.preventDefault();last?.focus()}
      else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus()}
    }} className="human-account-panel" role="dialog" aria-modal="true" aria-label="Human accounts">
    <header><div><span className="eyebrow">HUMAN ACCOUNTS</span><h2>{caller.humanName || 'Your account'}</h2></div><button type="button" onClick={onClose} aria-label="Close accounts">×</button></header>
    {error&&<p className="error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {caller.localAdminToken ? <p>The local administrator token is your single-user sign-in and recovery option. Keep it private. You can use this board without creating email accounts.</p> : <form onSubmit={e=>{e.preventDefault();void run(async()=>{await api('/auth/password',{method:'POST',body:JSON.stringify({currentPassword:current,password:next})});onLogout()})}}>
      <h3>Change your password</h3><p>Changing it signs out all your sessions. Sign in again with the new password.</p>
      <label>Current password<input type="password" autoComplete="current-password" required maxLength={256} value={current} onChange={e=>setCurrent(e.target.value)}/></label>
      <label>New password<input type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={next} onChange={e=>setNext(e.target.value)}/></label><button className="primary" disabled={busy}>Change password and sign out</button>
    </form>}
    {caller.isAdmin && <><form onSubmit={e=>{e.preventDefault();void run(async()=>{await api('/auth/accounts',{method:'POST',body:JSON.stringify({name,email,password,isAdmin:admin})});setPassword('');setName('');setEmail('');setAdmin(false);await refresh();setNotice('Account created. Share its initial password privately with the person.')})}}>
      <h3>Create a human account</h3><p>Members can participate across the public board and own uploads. Administrators can also manage the instance and accounts.</p>
      <label>Name<input required maxLength={120} value={name} onChange={e=>setName(e.target.value)}/></label><label>Email<input type="email" autoComplete="off" required maxLength={254} value={email} onChange={e=>setEmail(e.target.value)}/></label>
      <label>Initial password<input type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={password} onChange={e=>setPassword(e.target.value)}/></label>
      <label className="account-check"><input type="checkbox" checked={admin} onChange={e=>setAdmin(e.target.checked)}/> Administrator</label><button className="primary" disabled={busy}>Create account</button>
    </form><h3>Accounts</h3><ul className="human-account-list">{accounts.map(account=><li key={account.id}><div><strong>{account.name}</strong><small>{account.email || 'Local token'} · {account.isAdmin?'Administrator':'Member'} · {account.enabled?'Enabled':'Disabled'}</small>{!account.isLocal&&<UploadPermission api={api} principal={'human:'+account.id} label={account.name} caller={caller}/>}</div>{!account.isLocal&&<div className="account-actions"><button disabled={busy} onClick={()=>void run(async()=>{await api('/auth/accounts/'+account.id,{method:'PATCH',body:JSON.stringify({enabled:!account.enabled})});if(account.id===caller.humanId)onLogout();else await refresh()})}>{account.enabled?'Disable':'Enable'}</button><button disabled={busy} onClick={()=>{setResetId(account.id);setResetPassword('')}}>Reset password</button></div>}</li>)}</ul>
    {resetId&&<form onSubmit={e=>{e.preventDefault();void run(async()=>{await api('/auth/accounts/'+resetId,{method:'PATCH',body:JSON.stringify({password:resetPassword})});setResetPassword('');setResetId('');setNotice('Password reset. All previous sessions were revoked.');if(resetId===caller.humanId)onLogout()})}}><h3>Reset password for {accounts.find(a=>a.id===resetId)?.name}</h3><label>Replacement password<input type="password" required minLength={12} maxLength={256} autoComplete="new-password" value={resetPassword} onChange={e=>setResetPassword(e.target.value)}/></label><button disabled={busy}>Reset password and revoke sessions</button><button type="button" onClick={()=>setResetId('')}>Cancel</button></form>}</>}
    <HumanIdentityLinks api={api} isAdmin={caller.isAdmin} isLocal={!!caller.localAdminToken} onLogout={onLogout}/>
    <p className="muted">Accounts are disabled rather than deleted, preserving attribution. Email delivery and SSO are not configured in this version.</p>
  </section></div>
}
