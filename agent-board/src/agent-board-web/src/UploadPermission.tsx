import { useDraftReport } from './useDraftReport'
// Whether one agent or human may upload (#430), on its card: the board's effective answer, why, and -- for an
// administrator -- the control that changes it.
//
// IT LEADS WITH THE ANSWER, NOT THE SETTING. "inherit" tells a reader nothing on its own; "can upload while
// uploads are on for the board" does. The stored mode is shown beneath it, because that is what an
// administrator changes, and 'allow' says plainly that it changes nothing yet: an option that looked like a
// way past the board switch would be read the wrong way round by exactly the person relying on the switch.
//
// IT OFFERS THE CONTROL ONLY TO A CALLER THE SERVER COULD ACCEPT: an administrator that is not an agent, which
// is a signed-in admin or the workspace token. An agent is never an administrator, so it can read its own
// answer and is given nothing that can only fail. The server decides regardless.
//
// Loaded when opened, like the work-giver panel: the Agents view renders every card at once.

import { useEffect, useState } from 'react'
import { Upload } from 'lucide-react'
import { since } from './api'
import type { Api, IdentityUploadPolicy, WhoAmI } from './api'
import './UploadPermission.css'

function answer(p: IdentityUploadPolicy, label: string): string {
  if (p.reason === 'uploads-unconfigured') return `Uploads are off for the whole board until an administrator chooses, so ${label} cannot upload whatever its own setting says.`
  if (p.reason === 'uploads-disabled') return `Uploads are off for the whole board, so ${label} cannot upload whatever its own setting says.`
  if (p.reason === 'uploads-denied-for-identity') return `An administrator has turned uploads off for ${label}. Its existing attachments can still be opened.`
  return `${label} can upload while uploads are on for the board.`
}

const modes: Record<IdentityUploadPolicy['mode'], string> = {
  inherit: 'follow the board',
  allow: 'allow (no effect yet: it cannot override the board switch)',
  deny: 'deny',
}

export function UploadPermission({ api, principal, label, caller, embedded = false, onDirty }: {
  api: Api; principal: string; label: string; caller?: WhoAmI | null; embedded?: boolean; onDirty?: (dirty: boolean) => void
}) {
  const [policy, setPolicy] = useState<IdentityUploadPolicy | null>(null)
  const [choice, setChoice] = useState<IdentityUploadPolicy['mode']>('inherit')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useDraftReport(busy || (!!policy && choice !== policy.mode), onDirty)
  const path = '/uploads/policy/identities/' + encodeURIComponent(principal)
  const canEdit = caller?.isAdmin === true && !caller.agentId

  async function load(keepChoice = false) {
    const loaded = await api<IdentityUploadPolicy>(path)
    setPolicy(loaded); if (!keepChoice) setChoice(loaded.mode)
    return loaded
  }
  async function run(action: () => Promise<unknown>) {
    setBusy(true); setError('')
    try { await action() } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }
  // A refused save re-reads: after a 409 the stored version moved, and the panel must show what is true now
  // beside the reason, not the value it failed to replace.
  const save = () => run(async () => {
    try {
      const saved = await api<Omit<IdentityUploadPolicy, 'boardState' | 'uploadsAllowed' | 'reason'>>(path,
        { method: 'PUT', body: JSON.stringify({ expectedVersion: policy!.version, mode: choice }) })
      if (saved.mode !== choice) throw new Error('The server stored a different setting than the one chosen.')
      await load()
    } catch (e) { await load(true).catch(() => undefined); throw e }
  })

  useEffect(() => {
    if (!embedded) return
    let cancelled = false
    setBusy(true); setError(''); setPolicy(null)
    void api<IdentityUploadPolicy>(path)
      .then(value => { if (!cancelled) { setPolicy(value); setChoice(value.mode) } })
      .catch(e => { if (!cancelled) setError(e.message) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [api, path, embedded])
  const content = <>
    {error && <p role="alert">{error}</p>}
    {!policy && (busy ? <p role="status">Loading upload permissions…</p> : error && <button onClick={() => void run(() => load())}>Retry upload permissions</button>)}
    {policy && <div className="upload-permission-body">
      <p className={policy.uploadsAllowed ? 'upload-permission-answer' : 'upload-permission-answer refused'}>{answer(policy, label)}</p>
      <p className="upload-permission-mode">Its own setting: <strong>{modes[policy.mode]}</strong>
        {policy.updatedBy && <small> · set by {policy.updatedBy}{policy.updatedAt && <> · {since(policy.updatedAt)}</>}</small>}</p>
      {canEdit
        ? <form onSubmit={e => { e.preventDefault(); void save() }}>
          <label>Change to<select value={choice} disabled={busy} onChange={e => setChoice(e.target.value as IdentityUploadPolicy['mode'])}>
            {(Object.keys(modes) as IdentityUploadPolicy['mode'][]).map(m => <option key={m} value={m}>{modes[m]}</option>)}</select></label>
          <button type="submit" disabled={busy || choice === policy.mode}>Save</button>
        </form>
        : <p className="upload-permission-why">{caller?.agentId
          ? 'An agent token can read this but never change it, its own included. An administrator changes it.'
          : 'An administrator changes this.'}</p>}
    </div>}
  </>
  const heading = <>Uploads{policy && <> · {policy.uploadsAllowed ? 'allowed' : 'refused'}</>}</>
  return embedded
    ? <section className="upload-permission"><h4>{heading}</h4>{content}</section>
    : <details className="upload-permission" onToggle={e => { if (e.currentTarget.open && !policy && !busy) void run(() => load()) }}><summary><Upload size={12}/>{heading}</summary>{content}</details>
}
