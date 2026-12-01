import { useEffect, useRef } from 'react'

/** Keep native details/summary activation and tab order; only add dismissal. */
export function useDismissDetails() {
  const ref = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    const menu = ref.current
    if (!menu) return
    const doc = menu.ownerDocument
    const outside = (event: PointerEvent) => {
      if (menu.open && !event.composedPath().includes(menu)) menu.open = false
    }
    const escape = (event: KeyboardEvent) => {
      // An unrelated control (or a nested widget that consumed Escape) keeps its focus.
      if (!menu.open || event.key !== 'Escape' || event.defaultPrevented || !event.composedPath().includes(menu)) return
      menu.open = false
      menu.querySelector('summary')?.focus()
      event.preventDefault()
    }
    doc.addEventListener('pointerdown', outside, true)
    doc.addEventListener('keydown', escape)
    return () => {
      doc.removeEventListener('pointerdown', outside, true)
      doc.removeEventListener('keydown', escape)
    }
  })
  return ref
}
