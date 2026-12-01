import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'

export type SetupState = { state: 'pending'|'skipped'|'complete'|'established'; version: number; agentId: string|null }
export type SetupProgress = { state: SetupState|null; error: string; busy: boolean; refresh?: () => void;
  change: (action: 'skip'|'verify'|'reopen', agentId?: string) => Promise<boolean> }

export function useFirstAgentSetup(api: Api, isAdmin: boolean): SetupProgress {
  const [state, setState] = useState<SetupState|null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const generation = useRef(0)
  const saving = useRef(false)
  useEffect(() => {
    let live = true
    generation.current++; saving.current=false
    setState(null); setError(''); setBusy(false)
    if (isAdmin) api<SetupState>('/first-agent-setup').then(s => { if(live) setState(s) })
      .catch(() => { if(live) setError('Setup progress is unavailable. The Agents setup guide is still available.') })
    return () => { live = false; generation.current++ }
  }, [api, isAdmin, refreshKey])
  return { state, error, busy, refresh: () => setRefreshKey(v => v + 1), change: async (action, agentId) => {
    if(!state || saving.current || !isAdmin) return false
    const requestGeneration = generation.current
    saving.current=true
    setBusy(true); setError('')
    try {
      const saved = await api<SetupState>('/first-agent-setup', {method:'PUT',body:JSON.stringify({expectedVersion:state.version,action,...(agentId ? {agentId} : {})})})
      if(generation.current !== requestGeneration) return false
      setState(saved)
      return true
    } catch {
      if(generation.current !== requestGeneration) return false
      setError('Setup progress was not saved. Re-read the selected agent and try again.')
      try { const latest=await api<SetupState>('/first-agent-setup'); if(generation.current === requestGeneration) setState(latest) } catch { /* Keep the error visible; no optimistic completion. */ }
      return false
    } finally { if(generation.current === requestGeneration) { saving.current=false; setBusy(false) } }
  } }
}

/** A prompt rather than a redirect preserves shared deep links and unsaved work. */
export function FirstStartPrompt({ progress, onOpen }: { progress: SetupProgress; onOpen: () => void }) {
  if(progress.state?.state !== 'pending') return null
  return <section className="notice link-notice" aria-label="First agent setup">
    <div><strong>Welcome to AgentBoard</strong><p>Connect your first agent: choose an identity, set up its plugin and verify its connection.</p>
      {progress.error && <p role="alert">{progress.error}</p>}</div>
    <button onClick={onOpen}>Start here</button>
    <button disabled={progress.busy} onClick={() => void progress.change('skip')}>Skip setup for now</button>
  </section>
}
