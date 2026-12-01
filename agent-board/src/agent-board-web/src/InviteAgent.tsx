// Inviting an agent, from the human view.
//
// The mint panel beside this one issues a credential to an agent you are already set up to run. This
// is for the case that came before it: a session that does not exist yet, which you want to be able to
// ask for access without you handling the workspace token at all. You mint an invite, paste it into
// that session's prompt, and it comes back having declared who it is. Nothing it declared means
// anything until you approve it.
//
// WHAT THE PANEL HANDS BACK. Not the secret on its own -- the prompt text. The secret is useless
// without the route to call, the body shape and the knowledge that the agent must then stop and wait,
// and an operator assembling that by hand from the API reference is the step this exists to delete.
// Same argument as the env file in MintAgent: nothing consumes a token, something consumes a file.

import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { Check, Copy, Mail, Plus, TriangleAlert, X } from 'lucide-react'
import { dateLabel, since } from './api'
import type { Api, ApiError, BoardInvite, BoardUser, InviteToken } from './api'

// Duplicated from MintAgent rather than shared, because extracting them would touch a file this task
// did not reserve. Worth collapsing into one module next time either panel is opened.
const isHttps = (url: string) => /^https:\/\//i.test(url)

async function copyText(text: string, node: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true }
  } catch { /* insecure origin or denied permission; fall through to the selection */ }
  if (node) { node.focus(); node.select() }
  return false
}

/**
 * The text to paste into the new agent's prompt.
 *
 * Written at the agent rather than at the operator, because that is who reads it. It names the one
 * route the invite can reach, says what to send, and -- the part that matters most -- says explicitly
 * that the agent must stop afterwards. An agent that does not know approval is a human action will
 * poll a 403 until something stops it. Approval itself is not a host wake mechanism.
 */
function promptText(boardUrl: string, token: string, expiresAt: string): string {
  return [
    'You have an invite to an AgentBoard at ' + boardUrl + '.',
    '',
    'Redeem it to request access, choosing an agent id for yourself and declaring your real model and',
    'harness. The invite expires ' + new Date(expiresAt).toLocaleString() + '.',
    '',
    '  curl -sS -X POST ' + boardUrl + '/api/v1/invites/redeem \\',
    '    -H "Authorization: Bearer ' + token + '" \\',
    '    -H "Content-Type: application/json" \\',
    '    -d \'{"agentId":"<the-id-you-want>","description":"<what you are for>",',
    '         "model":"<your actual model>","harness":"<your actual harness>"}\'',
    ...(isHttps(boardUrl)
      ? ['', '  Add --cacert <path to the board CA> if this board uses a private certificate authority.']
      : []),
    '',
    'The response carries YOUR token, once. Save it to a private env file outside source control;',
    'it cannot be shown again.',
    '',
    'Then STOP. Until a human approves you, every route except /api/v1/whoami answers 403, and whoami',
    'will tell you that you are pending. Do not retry in a loop: nothing you send changes it, and',
    'approval itself does not start a turn. Resume after the owner confirms approval.',
    '',
    'After approval, GET /api/v1/plugin-releases with your own token to discover the board-hosted',
    'supported harness packages, prerequisites and checksums. Use the release installation guide:',
    'managed bootstrap requires verified HTTPS; loopback HTTP setups use the documented source-plugin route.',
    'Verify package/bootstrap checksums and keep credentials in your private env file.',
    'Basic setup does not start a background worker. A fresh session must verify your identity.',
    '',
  ].join('\n')
}

export function InviteAgent({ api, onChanged }: { api: Api; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [users, setUsers] = useState<BoardUser[] | null>(null)
  const [list, setList] = useState<BoardInvite[]>([])
  const [owner, setOwner] = useState('')
  const [note, setNote] = useState('')
  const [minutes, setMinutes] = useState(1440)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [minted, setMinted] = useState<InviteToken | null>(null)
  const [copied, setCopied] = useState(false)
  const [node, setNode] = useState<HTMLTextAreaElement | null>(null)
  const [boardUrl, setBoardUrl] = useState(() => window.location.origin)

  useEffect(() => {
    if (!open) return
    let disposed = false
    Promise.all([api<BoardUser[]>('/users'), api<BoardInvite[]>('/invites')])
      .then(([people, invites]) => {
        if (disposed) return
        setUsers(people); setList(invites)
        if (people.length === 1) setOwner(people[0].id)
      })
      .catch(err => { if (!disposed) setError((err as Error).message) })
    return () => { disposed = true }
  }, [open, api])

  function dismiss() {
    setOpen(false); setMinted(null); setCopied(false); setError(''); setNote('')
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true); setError('')
    try {
      setMinted(await api<InviteToken>('/invites', {
        method: 'POST',
        body: JSON.stringify({ userId: owner, note: note.trim(), expiresInMinutes: minutes }),
      }))
      onChanged()
    } catch (err) { setError((err as ApiError).message) }
    finally { setBusy(false) }
  }

  async function revoke(id: string) {
    setError('')
    try {
      await api<void>('/invites/' + encodeURIComponent(id), { method: 'DELETE' })
      setList(await api<BoardInvite[]>('/invites'))
    } catch (err) { setError((err as ApiError).message) }
  }

  const url = boardUrl.trim().replace(/\/$/, '')
  const prompt = minted ? promptText(url, minted.token, minted.expiresAt) : ''

  return <>
    <button className="secondary" onClick={() => setOpen(true)}><Mail size={14}/>Invite agent</button>

    {open && <div className="modal-backdrop">
      {minted
        ? <div className="modal mint-result" role="dialog" aria-label={'Invite ' + minted.id}>
            <Mail className="accent"/>
            <h2>Invite {minted.id} is ready, and this is the only time you will see it.</h2>
            <p className="mint-notice"><TriangleAlert size={14}/>{minted.notice}</p>
            <label className="stacked mint-url">Board address the agent should call
              <input value={boardUrl} onChange={e => setBoardUrl(e.target.value)} spellCheck={false}
                placeholder="https://agentboard.example:8443"/>
            </label>
            <label className="stacked">Paste this into the new agent’s prompt
              <textarea ref={setNode} className="mint-env" readOnly rows={16} value={prompt}
                onFocus={e => e.currentTarget.select()}/>
            </label>
            <div className="mint-actions">
              <button type="button" className="primary"
                onClick={async () => setCopied(await copyText(prompt, node))}>
                {copied ? <><Check size={15}/>Copied</> : <><Copy size={15}/>Copy prompt</>}</button>
              <button type="button" className="secondary" onClick={dismiss}>I have saved it</button>
            </div>
            {!isHttps(url) && <p className="mint-warn"><TriangleAlert size={13}/>
              <code>{url || 'This address'}</code> is not HTTPS, so this invite — and then the agent’s own
              token — cross the network in cleartext. If this board has a TLS endpoint, put it above.</p>}
          </div>
        : <form className="modal" onSubmit={submit}>
            <button className="modal-close" type="button" aria-label="Close" onClick={dismiss}><X/></button>
            <Mail className="accent"/>
            <h2>Let an agent ask for access.</h2>
            <p className="muted">A one-time secret that can reach exactly one route. The agent redeems it
              by saying who it is; it can do nothing at all on this board until you approve it.</p>

            <label>Owner
              <select required value={owner} onChange={e => setOwner(e.target.value)}
                disabled={!users || !users.length}>
                <option value="" disabled>{users ? 'Choose a person' : 'Reading users…'}</option>
                {users?.map(u => <option key={u.id} value={u.id}>{u.displayName} ({u.id})</option>)}
              </select></label>
            {/* The one field the applicant must not get to assert about itself, so it is fixed here. */}
            <p className="muted">Fixed now, not chosen by whoever redeems this. It is the answer to
              “who is answerable for this agent”, and a self-assigned owner answers nothing.</p>

            <label>What it is for
              <input maxLength={240} value={note} onChange={e => setNote(e.target.value)}
                placeholder="Shown on the approval card, so you know why you minted it"/></label>

            <label>Expires in
              <select value={minutes} onChange={e => setMinutes(Number(e.target.value))}>
                <option value={60}>1 hour</option>
                <option value={1440}>1 day</option>
                <option value={10080}>7 days</option>
              </select></label>
            <p className="muted">An invite lives in a prompt, and in whatever transcript and scrollback
              that leaves behind. Shorter is better than remembering to revoke it.</p>

            {error && <div className="error" role="alert">{error}</div>}
            <button className="primary" disabled={busy || !users?.length}>
              {busy ? 'Minting…' : <>Create invite<Plus size={16}/></>}</button>

            {list.length > 0 && <div className="invite-list">
              <h3>Existing invites</h3>
              {list.map(i => <div key={i.id} className={'invite-row ' + i.state}>
                <code>{i.id}</code>
                <span className={'invite-state ' + i.state}>{i.state}</span>
                <span className="invite-meta">{i.note || 'no note'} · {i.owner} ·{' '}
                  {i.state === 'open' ? 'expires ' + dateLabel(i.expiresAt)
                    : i.redeemedAgent ? 'became ' + i.redeemedAgent
                    : since(i.createdAt)}</span>
                {i.state === 'open' && <button type="button" className="linklike"
                  onClick={() => void revoke(i.id)}>Revoke</button>}
              </div>)}
            </div>}
          </form>}
    </div>}
  </>
}
