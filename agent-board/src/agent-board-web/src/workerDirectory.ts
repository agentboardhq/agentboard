import { useEffect, useState } from 'react'
import type { Api } from './api'

export function useWorkerDirectory(api: Api, agents: string[], enabled: boolean) {
  const [known, setKnown] = useState<{ api: Api; ids: Set<string> } | null>(null)
  const key = JSON.stringify(agents)
  useEffect(() => {
    setKnown(null)
    if (!enabled) return
    let active = true, pending = false
    const ids = JSON.parse(key) as string[]
    async function read() {
      if (pending) return
      pending = true
      const found = new Set<string>()
      // Worker identity requires runtime evidence, never a name or a claimed model.
      // Limit reads against the existing per-agent admin endpoint on large boards.
      for (let i = 0; active && i < ids.length; i += 4) {
        const rows = await Promise.allSettled(ids.slice(i, i + 4).map(async id => {
          const row = await api<{agentId: string; snapshot: unknown}>('/agents/' + encodeURIComponent(id) + '/worker-status')
          if (row.agentId === id && row.snapshot) found.add(id)
        }))
        void rows
      }
      if (active) setKnown({api, ids: found})
      pending = false
    }
    void read()
    const timer = setInterval(() => { if (!document.hidden) void read() }, 60000)
    return () => { active = false; clearInterval(timer) }
  }, [api, key, enabled])
  return enabled && known?.api === api ? known.ids : new Set<string>()
}
