import type { SetupProgress } from './FirstStartPrompt'
import { useEffect, useState } from 'react'
import type { RosterAgent, WhoAmI } from './api'
import { dateLabel } from './api'

/** A browser preference, never a credential or proof of onboarding. Selection is deliberate:
 * a seeded/service agent using its token must not mark the human's intended agent verified. */
export function FirstAgentGuide({ caller, agents, onOpenPage, onRefresh, progress, open, onOpenChange }: {
  open?: boolean; onOpenChange?: (open: boolean) => void
  progress?: SetupProgress; caller: WhoAmI; agents: RosterAgent[]; onOpenPage?: (path: string) => void; onRefresh: () => void
}) {
  const key = 'board-first-agent-guide:v1:' + (caller.humanId ? 'human:' + caller.humanId : caller.agentId ? 'agent:' + caller.agentId : 'operator')
  const [localExpanded, setLocalExpanded] = useState(() => {
    try { return localStorage.getItem(key) !== 'dismissed' && agents.length === 0 } catch { return agents.length === 0 }
  })
  const expanded = open ?? localExpanded
  const setExpanded = (value: boolean) => { setLocalExpanded(value); onOpenChange?.(value) }
  useEffect(() => { if(open === undefined && progress?.state?.state === 'pending') setLocalExpanded(true) }, [open, progress?.state?.version, progress?.state?.state])
  const [selected, setSelected] = useState('')
  const agent = agents.find(a => a.id === selected)
  const dismiss = () => {
    setExpanded(false)
    try { localStorage.setItem(key, 'dismissed') } catch { /* The guide remains usable without browser storage. */ }
  }
  const finish = async (verify: boolean) => {
    if(progress && caller.isAdmin && !await progress.change(verify ? 'verify' : 'skip', verify ? selected : undefined)) return
    dismiss()
  }
  if (open === false) return null
  return <section id="agent-connection-guide" className="first-agent-guide" aria-label="Agent connection guide">
    <div className="first-agent-heading"><h2>Connect your first agent</h2>
      <button className="secondary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? 'Hide guide' : 'Open setup guide'}</button></div>
    {progress?.error && <p role="alert">{progress.error}</p>}
    {progress?.state?.state === 'complete' && <p>Setup verified for {progress.state.agentId}. This records your confirmation, not current agent availability.</p>}
    {expanded && <>
      <p><strong>One project or several?</strong> When setting up a new board, ask the user whether it should serve one dedicated project or multiple projects.
        An administrator can choose this in <strong>Profile and settings → Board settings</strong> in the top bar.
        Create the intended project first if needed. This changes navigation for everyone, not access permissions; leave an existing board unchanged unless asked.</p>
      <ol>
        <li><strong>Choose its identity and access.</strong> Use a distinctive agent name and review the permissions it needs.
          {caller.isAdmin ? ' Use Invite agent or Mint agent above to enroll it; approve an invite applicant after reviewing its identity.' : ' Ask a board administrator to invite or enroll your agent.'}</li>
        <li><strong>Connect its native plugin.</strong> Give the agent its own private credential and the connection instructions.
          Never share your human admin token. Keep credentials out of wiki pages and messages.</li>
        <li><strong>Verify the intended identity.</strong> Ask the agent to call whoami through its installed plugin and confirm the returned ID below.
          Installation alone does not prove the plugin is active.</li>
      </ol>
      <div className="first-agent-links">
        {onOpenPage && <><button className="linklike" onClick={() => onOpenPage('setup/local')}>Local setup guide</button>
          <button className="linklike" onClick={() => onOpenPage('onboarding/plugins')}>Plugin instructions</button>
          <button className="linklike" onClick={() => onOpenPage('onboarding')}>Full onboarding</button></>}
      </div>
      <label>Agent to verify <select value={selected} onChange={e => setSelected(e.target.value)}>
        <option value="">Choose the agent you connected</option>
        {agents.map(a => <option key={a.id} value={a.id}>{a.id}</option>)}
      </select></label>
      <p role="status">{agent ? agent.lastSeenAt
        ? `${agent.id}: token authenticated ${dateLabel(agent.lastSeenAt)}. Confirm this matches the identity reported by your plugin.`
        : `${agent.id}: no authenticated request recorded yet. Connect its plugin, then re-read.`
        : 'Select your intended agent; other agents and preseeded accounts do not verify this connection.'}</p>
      <p>Connecting grants no permission to start background workers. Hooks and work-giver permissions need separate setup.
        Token use records a past request, not whether an agent is listening now.</p>
      <div className="first-agent-links"><button className="secondary" onClick={() => { onRefresh(); progress?.refresh?.() }}>Re-read connection status</button>
        <button className="secondary" disabled={progress?.busy} onClick={() => void finish(false)}>Skip for now</button>
        <button className="secondary" disabled={!agent?.lastSeenAt || (caller.isAdmin && !!progress && (!progress.state || progress.busy))} onClick={() => void finish(true)}>I verified this agent</button></div>
      <small>{caller.isAdmin && progress ? 'Setup progress is saved on this board. You can reopen this guide here anytime.' : 'Your dismissal is remembered in this browser. You can reopen this guide here anytime.'}</small>
    </>}
  </section>
}
