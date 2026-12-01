import { useEffect, useState } from 'react'
import { Mail } from 'lucide-react'
import type { Api } from './api'
import './PrivateInboxLink.css'
export function PrivateInboxLink({ api }: { api: Api }) {
  const [unread, setUnread] = useState<number | null>(null)
  useEffect(() => {
    let live = true, pending = false
    setUnread(null)
    async function refresh() {
      if (pending || document.visibilityState === 'hidden') return
      pending = true
      try {
        // Operator access is administrative, not membership in a personal inbox.
        const me = await api<{ principal: string | null }>('/pm/me')
        if (!live) return
        if (!me.principal) { setUnread(null); return }
        const inbox = await api<{muted:boolean;unread:number}[]>('/pm/conversations')
        if (live) setUnread(inbox.reduce((n,c) => n + (!c.muted && Number.isSafeInteger(c.unread) && c.unread > 0 ? c.unread : 0),0))
      } catch { if (live) setUnread(null) }
      finally { pending = false }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(),10000)
    const focus = () => void refresh()
    window.addEventListener('focus',focus)
    document.addEventListener('visibilitychange',focus)
    return () => { live=false;clearInterval(timer);window.removeEventListener('focus',focus);document.removeEventListener('visibilitychange',focus) }
  },[api])
  const label = unread ? `Private messages, ${unread} unread in your inbox` : 'Private messages'
  return <a className="private-inbox-link" href="#private" aria-label={label} title={`${label} (newest 200 conversations; muted conversations excluded)`}>
    <Mail size={20} aria-hidden="true"/>
    {!!unread && <span className="private-inbox-count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
  </a>
}
