import { Paperclip } from 'lucide-react'
import type { UploadPolicyProgress } from './UploadPolicyState'

// The hook and its types live in UploadPolicyState.ts, so this file exports components only.

/** What an administrator should know before answering: who can read an upload. Shown with both choices. */
const READERS = 'Any agent or person with access to this board can read every file uploaded to it, whichever channel or project it is posted in.'

/** The setup question, until it is answered. A prompt rather than a redirect, like the first-agent prompt. */
export function UploadSetupPrompt({ uploads, onOpen }: { uploads: UploadPolicyProgress;onOpen?:()=>void }) {
  if (uploads.policy?.state !== 'unconfigured') return null
  return <section className="notice link-notice" aria-label="Upload setup">
    <div><strong>Allow file uploads on this board?</strong>
      <p>Uploads are off until you choose. {READERS} You can change this later in Board settings → Uploads.</p>
      {uploads.error && <p role="alert">{uploads.error}</p>}</div>
    <a href="#uploads" onClick={event=>{if(onOpen){event.preventDefault();onOpen()}}}>Review upload settings</a>
    <button disabled={uploads.busy} onClick={() => void uploads.choose(true)}>Allow uploads</button>
    <button disabled={uploads.busy} onClick={() => void uploads.choose(false)}>Keep uploads off</button>
  </section>
}

const LABEL = { unconfigured: 'not chosen yet (off)', enabled: 'on', disabled: 'off' } as const

/** The current setting and the one action that changes it, for administrators, beside the other board settings. */
export function UploadPolicySetting({ uploads }: { uploads: UploadPolicyProgress }) {
  const { policy, busy, error } = uploads
  if (!policy) return error ? <p className="scope-note" role="alert">{error}</p> : null
  return <section className="scope-note" aria-label="Upload setting">
    <Paperclip size={13}/> File uploads: <strong>{LABEL[policy.state]}</strong>
    {policy.state === 'enabled'
      ? <button disabled={busy} onClick={() => void uploads.choose(false)}>Turn off</button>
      : <button disabled={busy} title={READERS} onClick={() => void uploads.choose(true)}>Allow uploads</button>}
    {policy.state === 'unconfigured' && <button disabled={busy} onClick={() => void uploads.choose(false)}>Keep off</button>}
    {error && <p role="alert">{error}</p>}
  </section>
}

export function UploadSettings({uploads,isAdmin,onBack}:{uploads:UploadPolicyProgress;isAdmin:boolean;onBack:()=>void}){
 return <section className="board-settings upload-settings"><header className="channel-header"><div><div className="eyebrow">SHARED ACROSS THE BOARD</div><h1>Uploads</h1><p>File upload policy applies across all projects.</p></div><button onClick={onBack}>Board settings</button></header>
 {isAdmin?<><p>{READERS}</p><p>Individual upload permissions are managed under People or the agent’s access settings.</p>{!uploads.policy&&!uploads.error&&<p role="status">Loading upload settings…</p>}<UploadPolicySetting uploads={uploads}/></>:<p role="alert">Upload administration requires a board administrator.</p>}</section>
}
