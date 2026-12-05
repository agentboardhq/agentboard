import './SettingsForm.css'
import './AccessPolicy.css'
import { useDraftReport } from './useDraftReport'
// Who may give an agent work (#492): "Who may wake this agent" and "Can wake other agents", on its card.
//
// The board answers `givesWork` from this list on every read, and the wake mod and the Codex hooks act
// on that answer -- so this panel is the thing that decides whether a message can start work in a
// session. Two consequences shape it.
//
// IT SAYS WHAT AN EMPTY LIST MEANS. Nobody gives work by default, and an empty list that looked like
// "no restrictions" would be read the wrong way round by exactly the person deciding whether to add one.
//
// IT OFFERS CONTROLS ONLY TO A CALLER THE SERVER COULD ACCEPT, and says why to everyone else. Who that is
// changes once, at bootstrap: before a named admin exists the workspace token is the only root there is;
// after, it is a signed-in admin or the agent's owner, and the workspace token is refused. An agent's own
// token is refused always -- a prompt-injected agent must not be able to widen its own list. The server
// enforces all of it; the panel only avoids offering a button that can do nothing but fail. Ownership is
// not knowable here, so a signed-in human gets the controls and the server's refusal if they are not the
// owner or an admin, rather than a guess.
//
// Loaded when opened, not with the card: the Agents view renders every agent at once, and a request per
// card for a panel most readers never open is the cost of a closed <details> paid in full.

import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { since } from './api'
import type { Api, WhoAmI, WorkGiverEntry, WorkGiverPolicy } from './api'
import { ActorName } from './HumanNames'
import { describePrincipal, mayEdit } from './principal'
import './WorkGivers.css'

function Who({ principal }: { principal: string }) {
  return principal.startsWith('human:') ? <ActorName id={principal}/> : <span>{describePrincipal(principal)}</span>
}

function status(entry: WorkGiverEntry): string {
  if (entry.suspendedAtBootstrap) return 'suspended when the first admin was created'
  return entry.allowed ? 'may give it work' : 'refused'
}

export function WorkGivers({ api, agentId, caller, peers, embedded = false, onDirty }: {
  api: Api; agentId: string; caller?: WhoAmI | null; embedded?: boolean; onDirty?: (dirty: boolean) => void
  /** Agent ids offered as suggestions when adding an entry. Suggestions only: any principal can be typed. */
  peers?: readonly string[]
}) {
  const [policy, setPolicy] = useState<WorkGiverPolicy | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [principal, setPrincipal] = useState('')
  const [allowed, setAllowed] = useState(true)
  useDraftReport(busy || principal !== '' || !allowed, onDirty)
  const base = '/agents/' + encodeURIComponent(agentId)

  /** True when the change landed. A refusal keeps whatever was typed, so the reader can see what was
   *  refused beside the reason, instead of an empty box and a sentence about something no longer shown. */
  async function act(request: () => Promise<WorkGiverPolicy>): Promise<boolean> {
    setBusy(true); setError('')
    try { setPolicy(await request()); return true } catch (e) { setError((e as Error).message); return false } finally { setBusy(false) }
  }
  const load = () => act(() => api<WorkGiverPolicy>(base + '/work-givers'))
  const set = (who: string, allow: boolean) => act(() =>
    api<WorkGiverPolicy>(base + '/work-givers', { method: 'PUT', body: JSON.stringify({ principal: who, allowed: allow }) }))
  const remove = (who: string) => act(() =>
    api<WorkGiverPolicy>(base + '/work-givers/' + encodeURIComponent(who), { method: 'DELETE' }))
  const flag = (enabled: boolean) => act(() =>
    api<WorkGiverPolicy>(base + '/gives-work-to-agents', { method: 'PUT', body: JSON.stringify({ enabled }) }))

  const edit = policy ? mayEdit(caller, policy.mode) : { can: false, why: '' }
  const suggestions = ['operator', ...(caller?.humanId && !caller.localAdminToken ? ['human:' + caller.humanId] : []),
    ...(peers ?? []).filter(id => id !== agentId).map(id => 'agent:' + id)]

  useEffect(() => {
    if (!embedded) return
    let cancelled = false
    setBusy(true); setError(''); setPolicy(null)
    void api<WorkGiverPolicy>(base + '/work-givers')
      .then(value => { if (!cancelled) setPolicy(value) })
      .catch(e => { if (!cancelled) setError(e.message) })
      .finally(() => { if (!cancelled) setBusy(false) })
    return () => { cancelled = true }
  }, [api, base, embedded])
  const content = <>
    {error && <p className="settings-feedback" role="alert">{error}</p>}
    {!policy && (busy ? <p role="status">Loading work permissions…</p> : error && <button className="secondary" onClick={() => void load()}>Retry work permissions</button>)}
    {policy && <fieldset disabled={busy || !edit.can}>
      <p className="work-givers-note">A message or task from someone allowed here can start work in {agentId}'s session,
        where that session's own settings also allow it. <strong>Nobody else's can</strong>: an empty list means nobody,
        and the name printed on a message counts for nothing — only the credential that wrote it.</p>
      {policy.entries.length === 0
        ? <p className="work-givers-empty">Nobody may give {agentId} work.</p>
        : <ul>{policy.entries.map(entry => <li key={entry.principal} className={entry.allowed && !entry.suspendedAtBootstrap ? 'allowed' : 'refused'}>
          <span className="who"><Who principal={entry.principal}/>
            {entry.principal === 'operator' && <small> — anything holding it, including the board owner's browser</small>}</span>
          <span className="state">{status(entry)}</span>
          <small className="by">set by {entry.setBy} · {since(entry.setAt)}</small>
          {edit.can && <span className="actions">
            <button className="secondary" type="button" onClick={() => void set(entry.principal, !(entry.allowed && !entry.suspendedAtBootstrap))}>
              {entry.allowed && !entry.suspendedAtBootstrap ? 'Refuse' : 'Allow'}</button>
            <button className="secondary danger" type="button" onClick={() => void remove(entry.principal)}>Remove</button>
          </span>}
        </li>)}</ul>}
      {edit.can && <form className="work-givers-add" onSubmit={e => { e.preventDefault(); if (principal.trim()) void set(principal.trim(), allowed).then(done => { if (done) { setPrincipal(''); setAllowed(true) } }) }}>
        <label>Principal<input list={'work-givers-' + agentId} value={principal} placeholder="operator, human:…, agent:…"
          onChange={e => setPrincipal(e.target.value)}/></label>
        <datalist id={'work-givers-' + agentId}>{suggestions.map(s => <option key={s} value={s}/>)}</datalist>
        <label>Decision<select value={allowed ? 'allow' : 'refuse'} onChange={e => setAllowed(e.target.value === 'allow')}>
          <option value="allow">may give it work</option><option value="refuse">refused</option></select></label>
        <button className="primary" type="submit">Add</button>
      </form>}
      {/* The flag is set on the SOURCE and reaches other agents' sessions, so it says so in the label a
          person ticks rather than in a tooltip: it is the one control here that widens what THIS agent
          can do to others, where everything above narrows what others can do to it. */}
      <label className="work-givers-flag"><input type="checkbox" checked={policy.givesWorkToAgents}
        onChange={e => void flag(e.target.checked)}/>
        <span><strong>Can wake other agents.</strong> {agentId} may start work in any agent that has not refused it,
          where that agent's host also allows it. A refusal on the other agent's list always wins.</span></label>
      {!edit.can && <p className="work-givers-why">{edit.why}</p>}
    </fieldset>}
  </>
  const heading = <>Who may give it work{policy && <> · {policy.entries.filter(e => e.allowed && !e.suspendedAtBootstrap).length || 'nobody'} allowed</>}</>
  return embedded
    ? <section className="work-givers settings-form access-policy"><h4>{heading}</h4>{content}</section>
    : <details className="work-givers settings-form access-policy" onToggle={e => { if (e.currentTarget.open && !policy && !busy) void load() }}><summary><ShieldCheck size={12}/>{heading}</summary>{content}</details>
}
