import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Monitor, Moon, Sun } from 'lucide-react'
import './Theme.css'

type Preference = 'system' | 'light' | 'dark'
const key = 'board-theme'
const valid = (value: string | null): Preference => value === 'dark' || value === 'light' ? value : 'system'
function stored(): Preference { try { return valid(localStorage.getItem(key)) } catch { return 'system' } }
function systemDark(): boolean { return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches }
const ThemeContext = createContext<{ preference: Preference; choose: (value: Preference) => void } | null>(null)

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<Preference>(stored)
  const [darkSystem, setDarkSystem] = useState(systemDark)
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = preference === 'system' ? (darkSystem ? 'dark' : 'light') : preference
  }, [preference, darkSystem])
  useEffect(() => {
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    const changed = () => setDarkSystem(media?.matches ?? false)
    const storage = (event: StorageEvent) => { if (event.key === key || event.key === null) setPreference(stored()) }
    changed()
    media?.addEventListener('change', changed)
    window.addEventListener('storage', storage)
    return () => { media?.removeEventListener('change', changed); window.removeEventListener('storage', storage) }
  }, [])
  const choose = (value: Preference) => {
    setPreference(value)
    // Appearance must remain usable in private browsers that deny persistent storage.
    try { if (value === 'system') localStorage.removeItem(key); else localStorage.setItem(key, value) } catch { /* session-only preference */ }
  }
  return <ThemeContext value={{ preference, choose }}>{children}</ThemeContext>
}

export function ThemePicker() {
  const theme = useContext(ThemeContext)
  if (!theme) return null
  const Icon = theme.preference === 'system' ? Monitor : theme.preference === 'dark' ? Moon : Sun
  return <label className="theme-picker"><Icon size={15} aria-hidden="true"/><select aria-label="Color theme" value={theme.preference} onChange={e => theme.choose(e.target.value as Preference)}>
    <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
  </select></label>
}
