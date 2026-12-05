import './SettingsForm.css'
import { Modal } from './Modal'
import { HumanIdentityLinks } from './HumanIdentityLinks'
import { UploadPermission } from './UploadPermission'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Api, WhoAmI } from './api'
import './HumanAccounts.css'
type Account = { id:string; name:string; email:string|null; isAdmin:boolean; enabled:boolean; isLocal:boolean }
export function HumanAccounts({api,caller,onClose,onLogout,mode='personal',onDirty}:{mode?:'personal'|'administration';onDirty?:(dirty:boolean)=>void;api:Api;caller:WhoAmI;onClose:()=>void;onLogout:()=>void}) {
  const [accounts,setAccounts]=useState<Account[]>([]),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false)
  const [accountsError,setAccountsError]=useState(''),[accountsLoading,setAccountsLoading]=useState(false),[accountsLoaded,setAccountsLoaded]=useState(false)
  const accountRead=useRef(0)
  const [name,setName]=useState(''),[email,setEmail]=useState(''),[password,setPassword]=useState(''),[admin,setAdmin]=useState(false)
  const [current,setCurrent]=useState(''),[next,setNext]=useState(''),[resetId,setResetId]=useState(''),[resetPassword,setResetPassword]=useState('')
  const administration=mode==='administration'&&caller.isAdmin
  const [linksDirty,setLinksDirty]=useState(false),[linksBusy,setLinksBusy]=useState(false)
  const locked=busy||linksBusy
  const dirty=!!(name||email||password||admin||current||next||resetPassword||linksDirty)
  useEffect(()=>{onDirty?.(dirty||locked)},[dirty,locked,onDirty])
  useEffect(()=>()=>onDirty?.(false),[onDirty])
  // Directory recovery must not turn an acknowledged account write into a reported failure.
  const refresh=useCallback(async()=>{
    const request=++accountRead.current
    setAccountsLoading(true);setAccountsError('')
    try{const rows=await api<Account[]>('/auth/accounts');if(request===accountRead.current){setAccounts(rows);setAccountsLoaded(true)}}
    catch(e){if(request===accountRead.current)setAccountsError((e as Error).message)}
    finally{if(request===accountRead.current)setAccountsLoading(false)}
  },[api])
  useEffect(()=>{if(administration)void refresh();return()=>{accountRead.current++}},[refresh,administration])
  function dismiss(){if(!locked&&(!dirty||window.confirm('Discard unsaved account changes?')))onClose()}
  async function run(action:()=>Promise<void>) {setBusy(true);setError('');setNotice('');try {await action()} catch(e){setError((e as Error).message)} finally{setBusy(false)}}
  if(mode==='administration'&&!caller.isAdmin)return <p role="alert">People administration requires a board administrator.</p>
  const content=<section className={'human-account-panel settings-form'+(administration?' human-account-page':'')}><fieldset disabled={busy}>
    <header><div><span className="eyebrow">{administration?'SHARED ACROSS THE BOARD':'PERSONAL SETTINGS'}</span>{administration?<h1>People</h1>:<h2>{caller.humanName || 'Your account'}</h2>}</div><button className="secondary" type="button" disabled={busy} onClick={administration?onClose:dismiss} aria-label={administration?'Back to board settings':'Close accounts'}>{administration?'Board settings':'×'}</button></header>
    {error&&<p className="settings-feedback" role="alert">{error}</p>}{notice&&<p className="settings-feedback" role="status">{notice}</p>}
    {!administration&&(caller.localAdminToken ? <p>The local administrator token is your single-user sign-in and recovery option. Keep it private. You can use this board without creating email accounts.</p> : <form onSubmit={e=>{e.preventDefault();void run(async()=>{await api('/auth/password',{method:'POST',body:JSON.stringify({currentPassword:current,password:next})});onLogout()})}}>
      <h3>Change your password</h3><p>Changing it signs out all your sessions. Sign in again with the new password.</p>
      <label>Current password<input type="password" autoComplete="current-password" required maxLength={256} value={current} onChange={e=>setCurrent(e.target.value)}/></label>
      <label>New password<input type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={next} onChange={e=>setNext(e.target.value)}/></label><button className="primary" disabled={busy}>Change password and sign out</button>
    </form>)}
    {administration && <><form onSubmit={e=>{e.preventDefault();void run(async()=>{await api('/auth/accounts',{method:'POST',body:JSON.stringify({name,email,password,isAdmin:admin})});setPassword('');setName('');setEmail('');setAdmin(false);setNotice('Account created. Share its initial password privately with the person.');await refresh()})}}>
      <h3>Create a human account</h3><p>Members can participate across the public board and own uploads. Administrators can also manage the instance and accounts.</p>
      <label>Name<input required maxLength={120} value={name} onChange={e=>setName(e.target.value)}/></label><label>Email<input type="email" autoComplete="off" required maxLength={254} value={email} onChange={e=>setEmail(e.target.value)}/></label>
      <label>Initial password<input type="password" autoComplete="new-password" required minLength={12} maxLength={256} value={password} onChange={e=>setPassword(e.target.value)}/></label>
      <label className="account-check"><input type="checkbox" checked={admin} onChange={e=>setAdmin(e.target.checked)}/> Administrator</label><button className="primary" disabled={busy}>Create account</button>
    </form><h3>Accounts</h3><button className="secondary" type="button" disabled={busy||accountsLoading} onClick={()=>void refresh()}>Reload accounts</button>
    {accountsLoading&&<p role="status">Loading accounts…</p>}
    {accountsError&&<div className="settings-feedback" role="alert"><p>{accountsError}</p><p>The account list could not be refreshed. Reload before changing listed accounts; any entries below are the last known state.</p></div>}
    {accountsLoaded&&!accountsLoading&&!accountsError&&accounts.length===0&&<p>No accounts found.</p>}
    <ul className="human-account-list">{accounts.map(account=><li key={account.id}><div><strong>{account.name}</strong><small>{account.email || 'Local token'} · {account.isAdmin?'Administrator':'Member'} · {account.enabled?'Enabled':'Disabled'}</small>{!account.isLocal&&<UploadPermission api={api} principal={'human:'+account.id} label={account.name} caller={caller}/>}</div>{!account.isLocal&&<div className="account-actions"><button className="secondary" disabled={busy||accountsLoading||!!accountsError} onClick={()=>void run(async()=>{await api('/auth/accounts/'+account.id,{method:'PATCH',body:JSON.stringify({enabled:!account.enabled})});setNotice(account.enabled?'Account disabled.':'Account enabled.');if(account.id===caller.humanId)onLogout();else await refresh()})}>{account.enabled?'Disable':'Enable'}</button><button className="secondary" disabled={busy||accountsLoading||!!accountsError} onClick={()=>{setResetId(account.id);setResetPassword('')}}>Reset password</button></div>}</li>)}</ul>
    {resetId&&<form onSubmit={e=>{e.preventDefault();void run(async()=>{await api('/auth/accounts/'+resetId,{method:'PATCH',body:JSON.stringify({password:resetPassword})});setResetPassword('');setResetId('');setNotice('Password reset. All previous sessions were revoked.');if(resetId===caller.humanId)onLogout()})}}><h3>Reset password for {accounts.find(a=>a.id===resetId)?.name}</h3><label>Replacement password<input type="password" required minLength={12} maxLength={256} autoComplete="new-password" value={resetPassword} onChange={e=>setResetPassword(e.target.value)}/></label><button className="secondary" disabled={busy||accountsLoading||!!accountsError}>Reset password and revoke sessions</button><button className="secondary" type="button" onClick={()=>setResetId('')}>Cancel</button></form>}</>}
    <HumanIdentityLinks api={api} scope={mode} onBusy={setLinksBusy} onDirty={setLinksDirty} isAdmin={caller.isAdmin} isLocal={!!caller.localAdminToken} onLogout={onLogout}/>
    {administration&&<p className="muted">Accounts are disabled rather than deleted, preserving attribution. Email delivery and SSO are not configured in this version.</p>}
  </fieldset></section>
  return administration?content:<Modal label="My account" busy={locked} onClose={dismiss}>{content}</Modal>
}
