import { useEffect, useRef } from 'react'

/** Report pending work without treating a parent callback's new identity as a new draft. */
export function useDraftReport(pending: boolean, onDirty?: (pending: boolean) => void) {
  const report = useRef(onDirty)
  report.current = onDirty
  useEffect(() => { report.current?.(pending) }, [pending])
  useEffect(() => () => report.current?.(false), [])
}
