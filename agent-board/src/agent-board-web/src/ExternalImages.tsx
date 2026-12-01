import { createContext, useContext, useState } from 'react'
import type { ReactNode } from 'react'
import './ExternalImages.css'

type Policy = { automatic: boolean; setAutomatic: (value: boolean) => void; session: unknown }
const Context = createContext<Policy>({ automatic: false, setAutomatic: () => {}, session: null })

// A preference is local to this browser and verified identity. A one-off click never writes it.
export function ExternalImagesProvider({ identity, session, children }: { identity: string; session: unknown; children: ReactNode }) {
  return <Preference key={identity} identity={identity} session={session}>{children}</Preference>
}
function Preference({ identity, session, children }: { identity: string; session: unknown; children: ReactNode }) {
  const key = 'board-external-images:' + identity
  const [automatic, update] = useState(() => { try { return localStorage.getItem(key) === 'allow' } catch { return false } })
  const setAutomatic = (value: boolean) => {
    update(value)
    try { if (value) localStorage.setItem(key, 'allow'); else localStorage.removeItem(key) } catch { /* Session-only when storage is unavailable. */ }
  }
  return <Context.Provider value={{ automatic, setAutomatic, session }}>{children}</Context.Provider>
}
export function ExternalImagesSetting() {
  const { automatic, setAutomatic } = useContext(Context)
  return <label className="external-images-setting" title="External hosts can see your network address. Saved for this identity in this browser only.">
    <input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)}/> Automatically load external images
  </label>
}
export function MarkdownImage({ src, alt, title, scope }: { src?: string; alt?: string; title?: string; scope: string }) {
  const { automatic, session } = useContext(Context)
  const [consent, setConsent] = useState<{ src: string; scope: string; session: unknown } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  let url: URL
  try { url = new URL(src || '', window.location.href) } catch { return <span>Image unavailable: {alt}</span> }
  if (!src || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    return <span>Unsupported image: {alt}</span>
  const external = url.origin !== window.location.origin
  const accepted = automatic || (consent?.src === src && consent.scope === scope && consent.session === session)
  const blocked = external && !accepted
  if (blocked || failed === src) return <span className="external-image-placeholder">
    <span>{alt || 'External image'} · {url.host}</span>
    <small>{failed === src && !blocked ? 'Image could not be loaded.' : 'Image blocked. Loading contacts this host and reveals your network address.'}</small>
    <button type="button" onClick={() => { setFailed(null); setConsent({ src, scope, session }) }}>{failed === src && !blocked ? 'Retry image' : 'Load image'}</button>
  </span>
  // No remote src exists before consent. Browser loading never receives the board's bearer header.
  return <img src={url.href} alt={alt || ''} title={title} referrerPolicy="no-referrer" onError={() => setFailed(src)}/>
}
