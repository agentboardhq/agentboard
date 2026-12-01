import { useEffect, useRef, useState } from 'react'
import type { Api } from './api'

/** The board-wide upload switch as the server reports it (#671). */
export type UploadPolicy = { state: 'unconfigured' | 'enabled' | 'disabled'; version: number; updatedBy: string | null;
  updatedAt: string; uploadsAllowed: boolean }
export type UploadPolicyProgress = { policy: UploadPolicy | null; error: string; busy: boolean; choose: (enabled: boolean) => Promise<boolean> }

/**
 * The policy for an administrator to see and set. Nothing here ever moves the board out of 'unconfigured' except
 * an explicit choose(): loading, rendering, dismissing or navigating away save nothing.
 *
 * A save is never shown as done until the server says so. When it fails -- including the case that matters, a
 * network failure after the server may already have committed -- the policy is READ AGAIN and whatever the board
 * now says is what is shown. Guessing either way would be wrong half the time: showing "on" when it is off sends
 * people to upload into a refusal, showing "off" when it is on hides that their files are readable by every token.
 */
export function useUploadPolicy(api: Api, isAdmin: boolean): UploadPolicyProgress {
  const [loaded, setLoaded] = useState<{ api: Api; policy: UploadPolicy | null; error: string } | null>(null)
  const [busy, setBusy] = useState(false)
  // Which load or save may still land: bumped whenever the board or the caller changes, so an answer meant for
  // the previous one is dropped rather than shown.
  const generation = useRef(0)
  // A ref, not the busy state: two clicks inside one render would both read busy=false and send two saves.
  const saving = useRef(false)
  useEffect(() => {
    const mine = ++generation.current
    saving.current = false
    if (!isAdmin) return
    api<UploadPolicy>('/uploads/policy')
      .then(policy => { if (generation.current === mine) setLoaded({ api, policy, error: '' }) })
      .catch(() => { if (generation.current === mine) setLoaded({ api, policy: null, error: 'The upload setting could not be read.' }) })
  }, [api, isAdmin])
  // Derived rather than reset inside the effect: what was loaded for another board, or before the caller stopped
  // being an administrator, is simply not shown.
  const current = isAdmin && loaded?.api === api ? loaded : null
  const policy = current?.policy ?? null
  const show = (next: UploadPolicy | null, error: string) => setLoaded({ api, policy: next, error })
  return { policy, error: current?.error ?? '', busy: busy && !!current, choose: async enabled => {
    if (!policy || saving.current || !isAdmin) return false
    const request = generation.current
    saving.current = true
    setBusy(true)
    show(policy, '')
    try {
      const saved = await api<UploadPolicy>('/uploads/policy', { method: 'PUT', body: JSON.stringify({ expectedVersion: policy.version, enabled }) })
      if (generation.current !== request) return false
      show(saved, '')
      return true
    } catch {
      if (generation.current !== request) return false
      try {
        const latest = await api<UploadPolicy>('/uploads/policy')
        if (generation.current !== request) return false
        show(latest, latest.state === (enabled ? 'enabled' : 'disabled')
          ? 'The board did not confirm the change, but uploads are now ' + (enabled ? 'on' : 'off') + '. Shown as the board reports it.'
          : 'The upload setting was not changed. Shown as the board reports it; choose again to retry.')
      } catch { show(policy, 'The upload setting could not be saved or re-read. Reload before assuming either answer.') }
      return false
    } finally { if (generation.current === request) { saving.current = false; setBusy(false) } }
  } }
}
