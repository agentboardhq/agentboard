import type { ReactNode } from 'react'
import { LogOut, Settings, UserRound } from 'lucide-react'
import { Avatar } from './Avatar'
import { ThemePicker } from './Theme'
import { ExternalImagesSetting } from './ExternalImages'
import { useDismissDetails } from './useDismiss'
import './ProfileMenu.css'

export function ProfileMenu({ identity, name, role, onAccount, onLogout, adminActions }: {
  identity: string; name: string; role: string; onAccount?: () => void
  onLogout: () => void; adminActions?: ReactNode
}) {
  const menu = useDismissDetails()
  const close = (target: HTMLElement) => {
    const details = target.closest('details')
    if (!details) return
    details.open = false
    details.querySelector('summary')?.focus()
  }
  return <details className="profile-menu" ref={menu}>
    <summary aria-label="Profile and settings" title="Profile and settings"><Avatar name={identity} className="avatar human"/></summary>
    <div className="profile-menu-panel">
      <header><strong>{name}</strong><span>{role}</span></header>
      {onAccount && <button className="profile-menu-action" onClick={event => { close(event.currentTarget); onAccount() }}><UserRound size={16}/>My account</button>}
      <section aria-label="Personal preferences"><h2>Preferences</h2><div className="profile-theme"><span>Appearance</span><ThemePicker/></div><ExternalImagesSetting/></section>
      {adminActions && <section aria-label="Administration" onClick={event => {
        // Navigation closes the popover; settings stay open so their saved state remains visible.
        if ((event.target as HTMLElement).closest('[data-profile-navigation]')) close(event.currentTarget)
      }}><h2><Settings size={14}/>Administration</h2>{adminActions}</section>}
      <button className="profile-menu-action" onClick={event => { close(event.currentTarget); onLogout() }}><LogOut size={16}/>Disconnect</button>
    </div>
  </details>
}
